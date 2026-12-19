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

/** The collections that are game logins: their rows, password hashes and the links to website accounts. */
export const GAME_LOGIN_COLLECTIONS: ReadonlySet<string> = new Set(["accounts", "login_links"]);

/** What this node knows about a node it would send game logins to. */
export interface GameLoginRecipient {
  nodeTier?: string | null;
  /** The federation protocol the node last reported, null when it never has. */
  federationProtocol?: number | null;
  /** How long ago it reported, in seconds; null when it never has. */
  reportedSecondsAgo?: number | null;
}

/**
 * May this node give game logins and their password hashes to that node?
 * Three things have to hold, for the sync and for the password push alike:
 *
 * - This node is the master. Game logins are the master's; a standby has
 *   none of its own to give, and a node on an older version would take them
 *   from it by its old rules.
 * - The other node is official.
 * - The other node runs a version that keeps the rules they come with: it
 *   matches a login by id, name and source, compares credential_rev, and
 *   its loginserver keeps a password set on the website. That is federation
 *   protocol `neededProtocol`, reported within the last few minutes. An
 *   older node updates a password by id alone and knows no numbers, so it is
 *   left out until it is upgraded. It keeps the logins it has.
 */
export function mayReceiveGameLogins(
  selfIsMaster: boolean | null | undefined,
  recipient: GameLoginRecipient,
  neededProtocol = 3,
  maxAgeSeconds = 180
): boolean {
  if (selfIsMaster !== true) return false;
  if (!mayReceiveFullSync(recipient.nodeTier)) return false;
  const protocol = recipient.federationProtocol;
  if (typeof protocol !== "number" || !(protocol >= neededProtocol)) return false;
  const age = recipient.reportedSecondsAgo;
  return typeof age === "number" && Number.isFinite(age) && age >= -60 && age <= maxAgeSeconds;
}

/**
 * The peers a password hash may be pushed to: the same nodes that get game
 * logins in `sync_data`, so the two never differ.
 */
export function passwordSyncRecipients<T extends GameLoginRecipient>(selfIsMaster: boolean | null | undefined, peers: T[]): T[] {
  return peers.filter((p) => mayReceiveGameLogins(selfIsMaster, p));
}

/**
 * Returns the collections to export to a node of `tier`. Full-sync tiers get
 * the input unchanged, except that game logins go only to a node that may
 * have them (`givesGameLogins`, see mayReceiveGameLogins); every other tier
 * gets the public collections. What is held back is sent as an empty array.
 */
export function collectionsForTier<T extends Record<string, Array<Record<string, unknown>>>>(
  tier: string | null | undefined,
  collections: T,
  givesGameLogins = true
): T {
  const full = mayReceiveFullSync(tier);
  if (full && givesGameLogins) return collections;
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const [name, rows] of Object.entries(collections)) {
    if (full) out[name] = GAME_LOGIN_COLLECTIONS.has(name) ? [] : rows;
    else out[name] = PUBLIC_SYNC_COLLECTIONS.has(name) ? rows : [];
  }
  return out as T;
}

/**
 * Whether a node of `tier` is sent the collection `name` at all, so the
 * exporter can leave a table it would send as an empty array unread.
 * The same rule as collectionsForTier.
 */
export function collectionWanted(tier: string | null | undefined, name: string, givesGameLogins = true): boolean {
  if (!mayReceiveFullSync(tier)) return PUBLIC_SYNC_COLLECTIONS.has(name);
  return GAME_LOGIN_COLLECTIONS.has(name) ? givesGameLogins : true;
}
