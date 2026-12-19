/**
 * Which node's copy of a game login wins when account rows are synced. Pure
 * rules, unit tested; applyFullDataSync and the password_sync endpoint use them.
 *
 * Game logins have one owner, the master: their passwords and their ids. The
 * master takes no login from another node, by sync or by push, and a standby
 * takes them only from the master. Before this, every official node took the
 * others' rows and hashes, so a node holding an old hash put it back, and a
 * node that was wrong (or had been broken into) could give the master a
 * password or a login of its choosing.
 *
 * A login a standby learns on its own during a failover (a first login,
 * checked with the upstream loginserver) stays on that standby. The master
 * learns the same login from the same place when the player next logs in
 * there, under the same id, because the id is the upstream one.
 */

/**
 * - "full": write the row with its password and the password_managed flag.
 * - "legacy": the master is too old to send the flag (password, flag left alone).
 * - "skip": leave the local row as it is.
 */
export type AccountApplyMode = "full" | "legacy" | "skip";

export function accountApplyMode(input: {
  /** The row comes from the federation master. */
  senderIsMaster: boolean;
  /** This node is the federation master. */
  receiverIsMaster: boolean;
  /** password_managed of the incoming row, null from a sender too old to send it. */
  incomingManaged: boolean | null;
}): AccountApplyMode {
  if (!input.senderIsMaster || input.receiverIsMaster) return "skip";
  return input.incomingManaged === null ? "legacy" : "full";
}

/** Reads the flag as sent in a sync payload (0/1, boolean, or missing). */
export function managedFlag(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  return value === true || value === 1 || value === "1";
}

/**
 * A source name as the database compares it: the column collation ignores
 * case and trailing spaces, so "EQDEV " and "eqdev" are one source there and
 * have to be one here.
 */
export function normalizeSource(source: unknown): string {
  return (typeof source === "string" ? source.trim().toLowerCase() : "") || "local";
}

/** Key for looking a login up by its identity rather than its id. */
export function accountKey(source: string | null | undefined, name: string): string {
  return `${normalizeSource(source)}\n${name.trim().toLowerCase()}`;
}

/** The fields of an incoming login row, when they are what the table can hold. */
export function parseSyncedAccount(raw: Record<string, unknown>): { id: number; name: string; source: string } | null {
  const id = Number(raw.id);
  // Every sender gives its ids. A row without one would be numbered by
  // AUTO_INCREMENT, which may sit inside the range kept for the logins made
  // on this site.
  if (!Number.isInteger(id) || id <= 0 || id > 4294967295) return null;
  if (typeof raw.account_name !== "string" || raw.account_name.length === 0 || raw.account_name.length > 50) return null;
  const rawSource = raw.source_loginserver;
  if (rawSource !== undefined && rawSource !== null && typeof rawSource !== "string") return null;
  const source = typeof rawSource === "string" && rawSource.length > 0 ? rawSource : "local";
  if (source.length > 64) return null;
  if (typeof raw.account_password !== "string") return null;
  return { id, name: raw.account_name, source };
}

/**
 * How a standby writes a login it is sent by the master, given what it holds.
 *
 * A world knows a player by (source name, account id), so the master's id is
 * the one every node hands out.
 * - "update": the standby has that login under that id.
 * - "insert": it has neither the login nor the id.
 * - "remap": it has the login under another id, and the master's id is free:
 *   the row takes the master's id.
 * - "conflict": the master's id is held here by a different login. Nothing
 *   is moved and nothing is overwritten: no id is ever made up for the row
 *   in the way, because that id would be handed to worlds and could never be
 *   taken back. The conflict is logged and recorded until someone resolves it.
 */
export type AccountPlan = "update" | "insert" | "remap" | "conflict";

export function planAccountWrite(input: {
  incomingId: number;
  /** Id of the local login with the same (source, name), null when there is none. */
  localIdForIdentity: number | null;
  /** The local row at the incoming id is a different (source, name). */
  idHeldByOther: boolean;
}): AccountPlan {
  if (input.localIdForIdentity === input.incomingId) return "update";
  if (input.idHeldByOther) return "conflict";
  return input.localIdForIdentity === null ? "insert" : "remap";
}

/**
 * Which local link ids a standby removes because the master no longer has
 * them. Only ids up to the master's highest are candidates: a standby
 * numbers the rows it makes itself far above the master's. When more than a
 * quarter of the master's list (and more than 25 links) would go, nothing
 * does.
 */
export function staleLinkIds(masterIds: number[], localIds: number[]): { ids: number[]; refused: boolean } {
  const master = new Set(masterIds.filter((id) => Number.isInteger(id) && id > 0));
  if (master.size === 0) return { ids: [], refused: false };
  let highest = 0;
  master.forEach((id) => { if (id > highest) highest = id; });
  const ids = localIds.filter((id) => Number.isInteger(id) && id > 0 && id <= highest && !master.has(id));
  const refused = ids.length > Math.max(25, Math.floor(master.size / 4));
  return { ids, refused };
}

/** One entry of a password_sync request, after its shape has been checked. */
export interface PasswordUpdate {
  rowId: number;
  accountName: string;
  source: string;
  passwordHash: string;
  managed: boolean;
}

/**
 * Checks one password_sync entry at runtime. Only game logins travel this
 * way, and every field must be exactly the type the SQL expects: a value
 * that merely prints as "login_accounts" (an array, say) is refused.
 */
export function parsePasswordUpdate(raw: unknown): PasswordUpdate | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  if (u.table !== "login_accounts") return null;
  if (typeof u.row_id !== "number" || !Number.isInteger(u.row_id) || u.row_id <= 0) return null;
  if (typeof u.account_name !== "string" || u.account_name.length === 0 || u.account_name.length > 50) return null;
  if (typeof u.source_loginserver !== "string" || u.source_loginserver.length === 0 || u.source_loginserver.length > 64) return null;
  if (typeof u.password_hash !== "string" || u.password_hash.length === 0 || u.password_hash.length > 512) return null;
  if (u.managed !== undefined && typeof u.managed !== "boolean") return null;
  return {
    rowId: u.row_id,
    accountName: u.account_name,
    source: u.source_loginserver,
    passwordHash: u.password_hash,
    managed: u.managed === true,
  };
}
