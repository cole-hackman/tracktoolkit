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
import { invalidateCachedAuth } from './auth-cache.js';
import { requestCache } from './request-cache.js';
import { dropSnapshots } from './snapshot-cache.js';
import { dropInvalidationMarks } from './social-cache.js';
import { cancelEngagementJob } from './growth-engine.js';

/**
 * "Has a token row" and "is stamped disconnected" must never both be true.
 * Retention deletes a stamped user after six days, tokens or not, so a token
 * row under a stamp is a live account scheduled for deletion.
 *
 * Both are therefore changed only here, in two transactions:
 *   - `completeLogin`: upsert the user (which clears the stamp), replace the
 *     token row;
 *   - `stampAndDeleteTokens`: set the stamp, delete the token row.
 *
 * What makes them hold, each learned the hard way:
 *   - **Interactive transactions, retried whole** (`$retryingTransaction` in
 *     prisma.js). The array form went through the client's retry extension,
 *     which re-ran each statement of a transaction whose connection was lost
 *     as a statement of its own: the stamp of a disconnect that had answered
 *     500 landed by itself after the user had signed in again.
 *   - **The user row is written first in both**, so Postgres queues them on
 *     that row's lock and the second sees everything the first did. Token row
 *     first does not: a login's insert is invisible to a concurrent delete.
 *   - **Safe to run again, even after a run that committed**, because a
 *     connection lost during COMMIT looks the same as one lost before it. The
 *     login is "make the rows right". The teardown names the row it is for
 *     and does nothing to any other.
 *   - **A login always makes a NEW token row** (delete, then create), so the
 *     row's `id` identifies the login it belongs to and survives every token
 *     rotation in between.
 *
 * tests/routes/token-lifecycle.integration.test.js runs both against a real
 * Postgres with the connection failing; nothing less can show any of this.
 */

/**
 * Finish a login: upsert the user from their SoundCloud profile and store
 * the pair the login obtained, as one transaction. Returns the user row.
 *
 * The upsert clears `disconnectedAt`, so a returning user is un-stamped in
 * the same commit that gives them a token row: never before it (a teardown
 * could stamp again in between, under the new row) and never after (a
 * retention sweep could delete a user stamped more than six days ago before
 * the pair was stored).
 *
 * @param {{ id: number, username: string, display_name?: string, avatar_url?: string }} profile  from /me
 * @param {{ encrypted: string, refresh: string, expiresAt: Date }} pair  already encrypted
 */
export async function completeLogin(profile, { encrypted, refresh, expiresAt }) {
  if (!profile?.id) throw new Error('completeLogin requires a SoundCloud profile');
  const user = await prisma.$retryingTransaction(async (tx) => {
    const now = new Date();
    const fields = {
      username: profile.username,
      displayName: profile.display_name,
      avatarUrl: profile.avatar_url,
      // A successful login is what the inactive-account purge measures, and it
      // un-disconnects an account the user (or SoundCloud) had cut loose.
      lastLoginAt: now,
      disconnectedAt: null,
    };
    const row = await tx.user.upsert({
      where: { soundcloudId: profile.id },
      update: { ...fields, updatedAt: now },
      create: { soundcloudId: profile.id, ...fields },
    });
    await tx.token.deleteMany({ where: { userId: row.id } });
    await tx.token.create({ data: { userId: row.id, encrypted, refresh, expiresAt } });
    return row;
  });
  // The 30 s auth memo would go on handing out the pair this login replaced,
  // and a rotated pair still held in memory for the old row must never be
  // served or saved again. Only once the login is stored: one that failed
  // must not cost the user a pair this process is still holding.
  invalidateCachedAuth(user.id);
  forgetRecentRotation(user.id);
  return user;
}

/**
 * Hand back the SoundCloud grant and destroy everything this process or the
 * database holds on that user's behalf, short of the account itself.
 *
 * The teardown is for one token row and no other, so that it can never land
 * on a login that completed after it was asked for (a slow statement, a
 * retry after a lost connection, a revocation judged a moment too early):
 *   - `onlyIfTokenRowId`: the row the request was authenticated with. The
 *     row's id belongs to one login and survives rotations.
 *   - `onlyIfStoredRefresh`: the `refresh` ciphertext a revocation was judged
 *     on. Any rotation changes it, which is right: the judgement is stale.
 *   - neither: the row found on the first attempt.
 * No token row at all is not a mismatch: the user is stamped all the same.
 *
 * @param {string} userId                internal User.id
 * @param {object} [options]
 * @param {string} [options.accessToken] present only when the token is still
 *   believed live; omitted on the revocation path
 * @param {string} [options.reason]      'user' | 'revoked' — logged, not stored
 * @param {string|null} [options.onlyIfTokenRowId]
 * @param {string} [options.onlyIfStoredRefresh]
 * @returns {Promise<boolean>} false when another token row was found and
 *   nothing was torn down
 */
export async function disconnectUser(userId, { accessToken, reason, onlyIfTokenRowId, onlyIfStoredRefresh } = {}) {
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

  let tornDown = true;
  try {
    tornDown = await stampAndDeleteTokens(userId, { onlyIfTokenRowId, onlyIfStoredRefresh });
  } finally {
    // The auth memo holds DECRYPTED tokens for 30s — the landmine documented
    // in STATE.md — and the rotation memo and a held pair hold plaintext
    // tokens too. Dropped right after the delete, and also when the
    // transaction failed: it may have committed all the same. Not when it
    // found another login's row: then nothing changed, and forgetting would
    // tell a save in flight for that login that its pair is not wanted.
    if (tornDown) {
      invalidateCachedAuth(userId);
      forgetRecentRotation(userId);
    }
  }

  if (!tornDown) {
    logger.info('[account] disconnect skipped: another login holds the token row', { reason });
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

/** Thrown inside the teardown transaction to undo its stamp. Never leaves this module. */
class TeardownSuperseded extends Error {}

/**
 * Stamp `disconnectedAt` and delete the token row the teardown is for, as
 * one transaction (see the top of this file). If the user has a token row
 * that is NOT that row, the stamp is undone and nothing changes.
 *
 * @returns {Promise<boolean>} false when it was undone
 */
async function stampAndDeleteTokens(userId, { onlyIfTokenRowId, onlyIfStoredRefresh }) {
  // Chosen once, so a second run after a lost connection writes the same
  // stamp and looks for the same row as the first.
  const disconnectedAt = new Date();
  let rowId = onlyIfTokenRowId;
  try {
    await prisma.$retryingTransaction(async (tx) => {
      // `update` throws when the user is gone, which undoes nothing: there
      // is nothing left to tear down.
      await tx.user.update({ where: { id: userId }, data: { disconnectedAt } });
      const row = await tx.token.findUnique({ where: { userId }, select: { id: true, refresh: true } });
      if (rowId === undefined && onlyIfStoredRefresh === undefined) rowId = row ? row.id : null;
      if (!row) return;
      const mine = onlyIfStoredRefresh !== undefined ? row.refresh === onlyIfStoredRefresh : row.id === rowId;
      if (!mine) throw new TeardownSuperseded();
      await tx.token.deleteMany({ where: { id: row.id } });
    });
    return true;
  } catch (error) {
    if (error instanceof TeardownSuperseded) return false;
    throw error;
  }
}
