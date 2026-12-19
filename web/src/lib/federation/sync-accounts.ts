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
