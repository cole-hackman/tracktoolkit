import { jest } from '@jest/globals';

/**
 * One token row per user, for suites that mock prisma with jest.fn delegates
 * and are about something other than the row.
 *
 * A save reads the row and writes only over a refresh token it spent
 * (`_persistRefreshedTokens`), so a suite that wants a refresh to be able to
 * save has to say which token the row holds: `rows.hold(userId, refresh)`.
 * `onWrite` sees each write that landed as `{ where: { userId }, data }`,
 * which is the shape these suites asserted on when the save was one update.
 */
export function tokenRows({ encrypt, key, onWrite = async () => ({}) }) {
  const rows = new Map();
  const put = (userId, data) => rows.set(userId, {
    userId, encrypted: data.encrypted, refresh: data.refresh, expiresAt: data.expiresAt,
  });
  return {
    hold(userId, refresh, { access = 'stored-access', expiresAt = new Date(0) } = {}) {
      put(userId, { encrypted: encrypt(access, key), refresh: encrypt(refresh, key), expiresAt });
    },
    drop: (userId) => rows.delete(userId),
    clear: () => rows.clear(),
    row: (userId) => rows.get(userId) ?? null,
    token: {
      findUnique: jest.fn(async ({ where }) => {
        const row = rows.get(where.userId);
        return row ? { ...row } : null;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        const row = rows.get(where.userId);
        if (!row || (where.refresh !== undefined && where.refresh !== row.refresh)) return { count: 0 };
        await onWrite({ where: { userId: where.userId }, data });
        put(where.userId, data);
        return { count: 1 };
      }),
    },
  };
}
