/**
 * Who has the say over game logins, and how a standby brings its copy in
 * line. Pure rules, unit tested; the sync, the password_sync endpoint and the
 * link reconciliation all use them.
 *
 * Game logins have one owner, the master: their names, ids, passwords and
 * the links that say which website account they belong to. The master takes
 * none of that from another node, by sync, by push or as a timestamp
 * refresh, and a standby takes it only from the master. Before this, every
 * official node took the others' rows and hashes, so a node holding an old
 * hash put it back, and a node that was wrong (or had been broken into)
 * could give the master a password or a login of its choosing.
 *
 * A login a standby learns on its own during a failover (a first login,
 * checked with the upstream loginserver) stays on that standby. The master
 * learns the same login from the same place when the player next logs in
 * there, under the same id, because the id is the upstream one.
 */

/**
 * The one question every path that writes game logins or their links asks
 * first: does this node take them from that sender? Only a standby does, and
 * only from the master. A node that does not know its own role takes nothing.
 */
export function acceptsGameLogins(input: {
  /** This node is the federation master; null when it does not know yet. */
  selfIsMaster: boolean | null;
  /** The sender is the federation master. */
  senderIsMaster: boolean;
  /** The sender's tier as this node has it. A mesh node holds no logins to give. */
  senderTier?: string | null;
}): boolean {
  if (input.selfIsMaster !== false) return false;
  if (!input.senderIsMaster) return false;
  return input.senderTier !== "mesh";
}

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
  if (!acceptsGameLogins({ selfIsMaster: input.receiverIsMaster, senderIsMaster: input.senderIsMaster })) return "skip";
  return input.incomingManaged === null ? "legacy" : "full";
}

/**
 * credential_rev as sent: a whole number from 0 up, or null from a sender too
 * old to count (its passwords are then taken as before, without comparing).
 */
export function parseRev(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 4294967295) return null;
  return value;
}

/**
 * May a password that arrives with this revision replace the one held here?
 * The master counts every password it sets or switches off. A full copy of
 * the master's row is taken unless this node already holds a newer one (a
 * push that overtook the copy on its way). A push is taken only when it is
 * newer, so two pushes that arrive in the wrong order end on the later one.
 */
export function revAllows(kind: "sync" | "push", incoming: number | null, local: number): boolean {
  if (incoming === null) return true;
  return kind === "sync" ? incoming >= local : incoming > local;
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

/** A row of account_login_links as the standby holds it. */
export interface LocalLink {
  id: number;
  platformAccountId: number;
  loginAccountId: number;
  /** The node this row was taken from by the sync, null when it was made here. */
  receivedFrom: number | null;
}

export interface LinkPlan {
  /** Local rows the master's link replaces. */
  remove: number[];
  /** Local rows of other logins that hold the master's link id: they keep existing under a fresh id. */
  move: number[];
  write: "insert" | "update";
  /**
   * Only for "update": the row already says the same account owns the login,
   * so its proof may stay when the master is too old to send one. In every
   * other case the proof is exactly what the master sent, or none: a new
   * owner never inherits the last owner's proof.
   */
  sameOwner: boolean;
}

/**
 * How a standby stores one link the master sent, given the local rows that
 * share its id or its login. The table allows one link per login and one row
 * per id, so both are looked at before anything is written. Called only for a
 * login the standby holds under the master's id and identity.
 */
export function planLinkApply(input: {
  master: { id: number; platformAccountId: number; loginAccountId: number };
  /** The local row with the master's link id. */
  byId: LocalLink | null;
  /** The local link of the same login. */
  byLogin: LocalLink | null;
  masterNodeId: number;
}): LinkPlan {
  const { master, byId, byLogin, masterNodeId } = input;
  const remove: number[] = [];
  const move: number[] = [];

  // The login is linked here under another row than the master's: the
  // master's link for that login is the one that counts.
  if (byLogin && byLogin.id !== master.id) remove.push(byLogin.id);

  const sameRow = byId !== null && byId.loginAccountId === master.loginAccountId;
  if (byId && !sameRow) {
    // The master's link id is held here by the link of another login. One
    // the master sent earlier is no longer what the master has under that
    // id; one made on this node keeps existing under an id of its own.
    if (byId.receivedFrom === masterNodeId) remove.push(byId.id);
    else move.push(byId.id);
  }

  return {
    remove,
    move,
    write: sameRow ? "update" : "insert",
    sameOwner: sameRow && byId !== null && byId.platformAccountId === master.platformAccountId,
  };
}

/**
 * Which links a standby removes because the master no longer has them.
 * Only rows it took from the master are looked at, never one made on this
 * node, and only when the master said its list is complete (the caller's
 * check). Nothing is removed when more than 25 links would go at once and
 * that is also more than a quarter of the links taken from the master: that
 * looks like a list cut short, not like decisions.
 */
export function removableLinkIds(masterIds: number[], receivedIds: number[]): { ids: number[]; refused: boolean } {
  const master = new Set(masterIds.filter((id) => Number.isInteger(id) && id > 0));
  const received = receivedIds.filter((id) => Number.isInteger(id) && id > 0);
  const ids = received.filter((id) => !master.has(id));
  const refused = ids.length > 25 && ids.length > Math.floor(received.length / 4);
  return { ids, refused };
}

/** One entry of a password_sync request, after its shape has been checked. */
export interface PasswordUpdate {
  rowId: number;
  accountName: string;
  source: string;
  passwordHash: string;
  managed: boolean;
  /** The login's credential_rev after this change; null from a master too old to count. */
  rev: number | null;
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
  if (u.rev !== undefined && parseRev(u.rev) === null) return null;
  return {
    rowId: u.row_id,
    accountName: u.account_name,
    source: u.source_loginserver,
    passwordHash: u.password_hash,
    managed: u.managed === true,
    rev: u.rev === undefined ? null : parseRev(u.rev),
  };
}
