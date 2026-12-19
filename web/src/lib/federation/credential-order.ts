/**
 * What this node reports about the game logins it holds, and where the
 * count of logins kept back at the last sync is remembered between the sync
 * and the next heartbeat. The rules are in sync-accounts.ts
 * (parseCredentialReport, recoveryFloor, passwordOrderOf).
 */
import { pool } from "@/lib/db";
import { OWN_ID_START } from "@/lib/game-login";

/**
 * What the last full apply of the master's game logins found, kept in this
 * website process only. A count written somewhere that can outlive the
 * process (or come back after an outage, as Redis can) could be an older
 * comparison's; this one is always the comparison this process made. After
 * a restart nothing is known until the first sync, which applies the
 * master's data in full (syncHashesClearedAtStartup).
 *   undefined: nothing yet, or forgotten: unknown, the next sync applies in full.
 *   "unresolved": gone through, some logins could not be compared: unknown,
 *     without forcing a full apply every minute.
 *   a number: logins kept back because this node holds a newer password.
 */
type HeldBackState = number | "unresolved" | undefined;
const g = globalThis as unknown as { __eqemuHeldBack?: HeldBackState };

/** Called by the sync after it has gone through the master's game logins. */
export async function noteHeldBack(count: number): Promise<void> {
  g.__eqemuHeldBack = Math.max(0, Math.floor(count));
}

/**
 * Called by the sync when it could not go through the master's game logins
 * in full (the master did not send them all, or a row failed): the count is
 * forgotten, so the node reports it as unknown and the next sync applies the
 * master's data in full.
 */
export async function forgetHeldBack(): Promise<void> {
  g.__eqemuHeldBack = undefined;
}

/**
 * Called by the sync when it went through the master's game logins but some
 * could not be compared with the ones here (refused, id held by another
 * login, a claim). The count stays unknown in the report, but the sync is
 * not made to apply the master's data in full every minute for it: the
 * next full apply (the master's data changed, Sync Now, or a restart) looks
 * again.
 */
export async function noteHeldBackUnresolved(): Promise<void> {
  g.__eqemuHeldBack = "unresolved";
}

/** True when nothing is known: the next sync from the master must apply in full. */
export async function heldBackMissing(): Promise<boolean> {
  return g.__eqemuHeldBack === undefined;
}

async function readHeldBack(): Promise<number | null> {
  const v = g.__eqemuHeldBack;
  return typeof v === "number" ? v : null;
}

/** The highest credential_rev and the highest website-made login id in this node's table. */
export async function localCredentialMarks(): Promise<{ maxRev: number; ownIdMax: number }> {
  const [rows] = await pool.execute(
    `SELECT COALESCE(MAX(credential_rev), 0) AS max_rev,
            COALESCE(MAX(IF(id >= ?, id, NULL)), 0) AS own_id_max
       FROM login_accounts`,
    [OWN_ID_START]
  ) as unknown as [Array<{ max_rev: number | string; own_id_max: number | string }>];
  return { maxRev: Number(rows[0]?.max_rev ?? 0) || 0, ownIdMax: Number(rows[0]?.own_id_max ?? 0) || 0 };
}

/** The block this node puts in its status. Null when the table cannot be read (migration 017 not applied). */
export async function localCredentialReport(): Promise<{ max_rev: number; held_back: number | null; own_id_max: number } | null> {
  try {
    const marks = await localCredentialMarks();
    return { max_rev: marks.maxRev, held_back: await readHeldBack(), own_id_max: marks.ownIdMax };
  } catch {
    return null;
  }
}
