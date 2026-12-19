/**
 * Which node's copy of a game login wins when account rows are synced. Pure
 * rules, unit tested; applyFullDataSync and the password_sync endpoint use them.
 *
 * Every official node pulls the account table from every other one, and the
 * upsert copies the sender's password hash. That is fine for a login whose
 * password belongs to the upstream loginserver: every node learns the same
 * hash from the same place. It is wrong for a login whose password was set
 * on this site, because a node holding the old hash would put it back. Those
 * logins have one owner, the master: it never takes them from a peer, and a
 * peer takes them only from the master.
 */
import { OWN_SOURCE } from "../game-login";

/**
 * - "full": write the row with its password and the password_managed flag.
 * - "legacy": what versions before the flag did (password, flag left alone).
 * - "skip": leave the local row as it is.
 */
export type AccountApplyMode = "full" | "legacy" | "skip";

export function accountApplyMode(input: {
  /** The row comes from the federation master. */
  senderIsMaster: boolean;
  /** source_loginserver of the incoming row. */
  source: string | null | undefined;
  /** password_managed of the incoming row, null from a sender too old to send it. */
  incomingManaged: boolean | null;
  /** The local row is ours or has its password managed here, false when there is none. */
  localManaged: boolean;
}): AccountApplyMode {
  if (input.senderIsMaster) return input.incomingManaged === null ? "legacy" : "full";
  const managed = input.source === OWN_SOURCE || input.incomingManaged === true || input.localManaged;
  return managed ? "skip" : "legacy";
}

/** Reads the flag as sent in a sync payload (0/1, boolean, or missing). */
export function managedFlag(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  return value === true || value === 1 || value === "1";
}

/** Key for looking a login up by its identity rather than its id. */
export function accountKey(source: string | null | undefined, name: string): string {
  return `${source || "local"}\n${name.toLowerCase()}`;
}

/**
 * How an incoming login is written, given what the receiver already holds.
 *
 * A world knows a player by (source name, account id), so an id is never
 * changed lightly. Only a standby taking the master's copy moves rows: it
 * takes the master's id for a login it has under another id, and moves a
 * different login out of the way when that one sits on the master's id. In
 * every other direction a mismatch is a conflict and both rows stay as they
 * are; the old code overwrote the row that held the id.
 */
export type AccountPlan =
  | { action: "update"; relocateOccupant: false }
  | { action: "insert"; relocateOccupant: boolean }
  | { action: "remap"; relocateOccupant: boolean }
  | { action: "conflict"; relocateOccupant: false };

export function planAccountWrite(input: {
  senderIsMaster: boolean;
  receiverIsMaster: boolean;
  incomingId: number;
  /** Id of the local login with the same (source, name), null when there is none. */
  localIdForIdentity: number | null;
  /** The local row at the incoming id is a different (source, name). */
  idHeldByOther: boolean;
}): AccountPlan {
  const takesMasterCopy = input.senderIsMaster && !input.receiverIsMaster;
  if (input.localIdForIdentity === input.incomingId) return { action: "update", relocateOccupant: false };
  if (input.localIdForIdentity === null) {
    if (!input.idHeldByOther) return { action: "insert", relocateOccupant: false };
    return takesMasterCopy ? { action: "insert", relocateOccupant: true } : { action: "conflict", relocateOccupant: false };
  }
  return takesMasterCopy
    ? { action: "remap", relocateOccupant: input.idHeldByOther }
    : { action: "conflict", relocateOccupant: false };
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
