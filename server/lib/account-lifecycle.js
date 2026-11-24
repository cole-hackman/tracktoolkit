/**
 * Disconnecting an account — the step between logging out and deleting.
 *
 * Logout forgets the session cookie and nothing else: the encrypted token pair
 * stays in the database and the next login picks it straight back up. Deletion
 * is the other extreme and is irreversible. Disconnect is the middle: the
 * SoundCloud grant is handed back, the stored tokens are destroyed, and the
 * user row is stamped so the retention job removes it six days later unless the
 * person comes back (a successful login clears the stamp).
 *
 * Two callers:
 *   - POST /api/auth/disconnect, with the user's access token, so SoundCloud
 *     is told as well;
 *   - the refresh choke point in soundcloud-client.js, when SoundCloud reports
 *     the authorization already revoked — no access token, nothing to sign out
 *     of, but exactly the same local teardown.
 */
import prisma from './prisma.js';
import logger from './logger.js';
import { signOut, forgetRecentRotation } from './soundcloud-client.js';
import { runInTokenLane, tokenLaneMaxWaitMs } from './token-lane.js';
import { invalidateCachedAuth } from './auth-cache.js';
import { requestCache } from './request-cache.js';
import { dropSnapshots } from './snapshot-cache.js';
import { dropInvalidationMarks } from './social-cache.js';
import { cancelEngagementJob } from './growth-engine.js';

/**
 * Hand back the SoundCloud grant and destroy everything this process or the
 * database holds on that user's behalf, short of the account itself.
 *
 * @param {string} userId                internal User.id
 * @param {object} [options]
 * @param {string} [options.accessToken] present only when the token is still
 *   believed live; omitted on the revocation path
 * @param {string} [options.reason]      'user' | 'revoked' — logged, not stored
 * @param {string} [options.onlyIfStoredRefresh] the stored `refresh` ciphertext
 *   the caller judged revoked. The teardown then applies only to that row: a
 *   row that has changed since (a login stored a new pair), or is gone, is
 *   left alone and the user is not stamped. Omitted when the user asked to disconnect, which
 *   applies to whatever is stored.
 * @returns {Promise<boolean>} false when `onlyIfStoredRefresh` no longer
 *   matched and nothing was torn down
 */
export async function disconnectUser(userId, { accessToken, reason, onlyIfStoredRefresh } = {}) {
  if (!userId) throw new Error('disconnectUser requires a userId');

  // A running growth engagement job holds the decrypted pair in its closure
  // and checks only its own cancel flag before each follow or like, so
  // destroying the stored tokens does not stop it. Flag it first, before any
  // await, so no write starts once the teardown has. A write already in
  // flight cannot be recalled. Covers the revocation path too.
  cancelEngagementJob(userId);

  // Best-effort and non-throwing by construction (see signOut). Done first, so
  // the token is still readable from the caller when we use it.
  if (accessToken) await signOut(accessToken);

  // The delete, the stamp and the forgetting that goes with them are one token
  // operation (token-lane.js): a refresh that is saving a rotated pair
  // finishes first, and none starts between the row going and the memos being
  // dropped. When this runs as part of a refresh that found the grant revoked,
  // it is already inside that operation and runs inline.
  const tornDown = await runInTokenLane(userId, async () => {
    try {
      return await stampAndDeleteTokens(userId, onlyIfStoredRefresh);
    } finally {
      // The auth memo holds DECRYPTED tokens for 30s — the landmine documented
      // in STATE.md. This runs immediately after the delete, in a finally, so no
      // later failure in this function can leave the memo serving credentials
      // whose database row is already gone. Invalidating when the delete itself
      // failed is harmless: a miss only costs one lookup.
      invalidateCachedAuth(userId);
      // The rotation memo in soundcloud-client.js holds the last refresh's
      // plaintext pair for a minute, so that a route's second call is not told
      // its spent refresh token means revocation. Those tokens are gone too.
      forgetRecentRotation(userId);
    }
  }, { maxWaitMs: tokenLaneMaxWaitMs() });

  if (!tornDown) {
    // The row judged revoked is not there any more: a login replaced it, or a
    // disconnect already removed it. Nothing was deleted and nobody was
    // stamped here, so nothing else is torn down either.
    logger.info('[account] disconnect skipped: the stored pair changed', { reason });
    return false;
  }

  // Their library payloads are derived from the grant we just gave back, so
  // nothing about them should outlive it in memory or in the durable tier.
  requestCache.invalidateUser(userId);
  dropInvalidationMarks(userId);
  await dropSnapshots(userId);

  // No identifiers: the reason is the only thing worth correlating, and
  // per-account logging is what the account-deletion path deliberately avoids.
  logger.info('[account] disconnected', { reason });
  return true;
}

/** Thrown inside the revocation transaction to undo its stamp. Never leaves this module. */
class TeardownSuperseded extends Error {}

/**
 * Stamp `disconnectedAt` and delete the user's token row, as ONE transaction.
 *
 * "Has a token row" and "is stamped disconnected" must never both be true:
 * retention deletes a stamped user after six days, tokens or not. Written as
 * two separate statements they could be split by a login, or by one of them
 * failing, so they commit together or not at all, and a login does the same
 * in `storeLoginTokens`.
 *
 * **The user row is written first, in every one of these transactions.** That
 * is what makes Postgres queue them, lane or no lane: the second one waits
 * for the first one's lock on the user row and then sees everything it did.
 * Token row first does not work. A login inserting a row is invisible to a
 * concurrent delete (nothing to lock yet), and a "stamp unless a token row
 * exists" subquery is not re-read after a lock wait, so both orders left a
 * row under a stamp on a real Postgres (113 of 1500 concurrent rounds; 0 of
 * 1500 this way).
 *
 * With `onlyIfStoredRefresh` the delete applies to that row only, and a miss
 * undoes the stamp. So a revocation judged on a pair that a login has since
 * replaced deletes nothing and stamps nobody, and one that finds no row at
 * all leaves the stamp whoever deleted the row put there.
 *
 * @returns {Promise<boolean>} false when nothing was torn down
 */
async function stampAndDeleteTokens(userId, onlyIfStoredRefresh) {
  const stamp = { where: { id: userId }, data: { disconnectedAt: new Date() } };
  if (onlyIfStoredRefresh === undefined) {
    // deleteMany, not delete: the token row may already be gone (a second
    // disconnect, or a revocation racing a manual one) and that is not an
    // error. `update` throws when the user is gone, which is.
    await prisma.$transaction([
      prisma.user.update(stamp),
      prisma.token.deleteMany({ where: { userId } }),
    ]);
    return true;
  }
  try {
    await prisma.$transaction(async (tx) => {
      await tx.user.update(stamp);
      const { count } = await tx.token.deleteMany({ where: { userId, refresh: onlyIfStoredRefresh } });
      if (count === 0) throw new TeardownSuperseded();
    });
    return true;
  } catch (error) {
    if (error instanceof TeardownSuperseded) return false;
    throw error;
  }
}

/**
 * Store the pair a login just obtained and clear `disconnectedAt`, as ONE
 * transaction, and forget what this process remembered about the pair before
 * it.
 *
 * One token operation (token-lane.js), like a refresh: a refresh that is
 * still saving the previous grant's rotation finishes first, so its save
 * cannot land over this pair, and nothing can start between the row changing
 * and the memos being dropped. The memos matter because a held, unsaved pair
 * from before the login must never be written over the login's, and the auth
 * memo because it would go on handing out the pair this login replaced.
 *
 * The stamp is cleared here and nowhere else. The callback used to clear it
 * in its `user.upsert`, before waiting for the lane: a refresh the login then
 * waited for could find the old grant revoked, tear down and stamp, and the
 * login stored its pair under that stamp, which retention reads as "delete
 * in six days". See `stampAndDeleteTokens` for why it is a transaction and
 * why the user row comes first.
 *
 * @param {string} userId  internal User.id
 * @param {{ encrypted: string, refresh: string, expiresAt: Date }} pair  already encrypted
 */
export async function storeLoginTokens(userId, { encrypted, refresh, expiresAt }) {
  if (!userId) throw new Error('storeLoginTokens requires a userId');
  await runInTokenLane(userId, async () => {
    try {
      await prisma.$transaction([
        prisma.user.update({ where: { id: userId }, data: { disconnectedAt: null } }),
        prisma.token.upsert({
          where: { userId },
          update: { encrypted, refresh, expiresAt, updatedAt: new Date() },
          create: { userId, encrypted, refresh, expiresAt },
        }),
      ]);
      // Only once the pair is stored. A login that failed must not cost the
      // user a rotated pair this process is still holding for the row as it
      // is; and if the transaction did commit behind a reported failure, a
      // resume of that held pair finds the row moved on and drops it.
      forgetRecentRotation(userId);
    } finally {
      // Harmless either way: a miss costs one lookup.
      invalidateCachedAuth(userId);
    }
  }, { maxWaitMs: tokenLaneMaxWaitMs() });
}
