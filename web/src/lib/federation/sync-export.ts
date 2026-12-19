/**
 * What a `sync_data` export may contain for the requesting node's tier.
 *
 * Only `official` nodes (the master and trusted standby replicas, promoted by
 * the master admin) are full replicas: they take logins for every account, so
 * they need password hashes, emails, the platform identity tables and the
 * admin list. `mesh` nodes are community-operated, read-only listing nodes
 * (they never send play requests or password syncs, see `play_request` and
 * `password_sync`), so they get world servers, server profiles and live status
 * only. Any other or unknown tier is treated like mesh.
 *
 * Restricted collections are sent as empty arrays rather than left out, so
 * older receivers (which iterate `accounts` and `admins` unguarded) keep
 * working. An empty array never deletes rows on the receiver.
 */

/** Tiers that receive credential and identity tables in `sync_data`. */
export const FULL_SYNC_TIERS: ReadonlySet<string> = new Set(["official"]);

/** Collections every approved node may receive. */
export const PUBLIC_SYNC_COLLECTIONS: ReadonlySet<string> = new Set(["servers", "profiles"]);

export function mayReceiveFullSync(tier: string | null | undefined): boolean {
  return typeof tier === "string" && FULL_SYNC_TIERS.has(tier);
}

/**
 * The peers a password hash may be pushed to: the tiers that also get hashes
 * in `sync_data`. Used by the password broadcast, so the two never differ.
 */
export function passwordSyncRecipients<T extends { nodeTier?: string | null }>(peers: T[]): T[] {
  return peers.filter((p) => mayReceiveFullSync(p.nodeTier));
}

/**
 * Returns the collections to export to a node of `tier`. Full-sync tiers get
 * the input unchanged; every other tier gets the public collections and an
 * empty array in place of each other one.
 */
export function collectionsForTier<T extends Record<string, Array<Record<string, unknown>>>>(
  tier: string | null | undefined,
  collections: T
): T {
  if (mayReceiveFullSync(tier)) return collections;
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const [name, rows] of Object.entries(collections)) {
    out[name] = PUBLIC_SYNC_COLLECTIONS.has(name) ? rows : [];
  }
  return out as T;
}
