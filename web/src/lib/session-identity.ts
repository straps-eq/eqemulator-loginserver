/**
 * Session identity check. Sessions are stateless cookies that carry accountId
 * and accountName. Federation sync can move a local platform account to a new
 * id when the master owns its old one, after which an old cookie's accountId
 * would name a different person. The cookie stays valid only while
 * platform_accounts(id).username still equals the name it was issued for.
 */

/** Returns the username for an id, null if there is no such row; may throw. */
export type UsernameLookup = (accountId: number) => Promise<string | null>;

/**
 * The row is read on every check (one primary key lookup). A cached answer
 * would let an old cookie keep the id it carries for a while after the
 * account behind that id was moved or deleted. `ttlMs` above 0 turns a
 * cache back on; it exists for tests.
 */
export function createIdentityChecker(lookup: UsernameLookup, ttlMs = 0, now: () => number = Date.now, maxEntries = 5000) {
  const cache = new Map<number, { username: string | null; expires: number }>();

  /**
   * true when the row exists and its username equals `accountName`.
   * false when the row is gone or names someone else: a deleted account's
   * cookie is a logged-out visitor. A database error keeps the session, as
   * every page that needs the account then fails on its own.
   */
  return async function identityMatches(accountId: number, accountName: string): Promise<boolean> {
    const t = now();
    let entry = ttlMs > 0 ? cache.get(accountId) : undefined;
    if (!entry || entry.expires <= t) {
      let username: string | null;
      try {
        username = await lookup(accountId);
      } catch {
        return true;
      }
      entry = { username, expires: t + ttlMs };
      if (ttlMs > 0) {
        if (cache.size >= maxEntries) cache.clear();
        cache.set(accountId, entry);
      }
    }
    if (entry.username === null) return false;
    return entry.username === accountName;
  };
}
