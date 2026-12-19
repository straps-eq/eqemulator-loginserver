/**
 * What this node reports about the game logins it holds, and where the
 * count of logins kept back at the last sync is remembered between the sync
 * and the next heartbeat. The rules are in sync-accounts.ts
 * (parseCredentialReport, recoveryFloor, passwordOrderOf).
 */
import { pool } from "@/lib/db";
import { cacheDel, cacheGet, cacheSet } from "@/lib/redis";
import { OWN_ID_START } from "@/lib/game-login";

const HELD_BACK_KEY = "fed:credentials_held_back";
// A little longer than the sync remembers that it has applied the master's
// data (SYNC_HASH_TTL_SECONDS, 7 days): when that runs out the next sync
// applies everything again and writes this anew, so it is never missing while
// the node syncs.
const HELD_BACK_TTL_SECONDS = 7 * 24 * 3600 + 3600;

/** Called by the sync after it has gone through the master's game logins. */
export async function noteHeldBack(count: number): Promise<void> {
  await cacheSet(HELD_BACK_KEY, String(Math.max(0, Math.floor(count))), HELD_BACK_TTL_SECONDS);
}

/**
 * Called by the sync when it could not go through the master's game logins
 * in full (the master did not send them all, or a row failed): the count is
 * forgotten, so the node reports it as unknown and the next sync applies the
 * master's data in full.
 */
export async function forgetHeldBack(): Promise<void> {
  await cacheDel(HELD_BACK_KEY);
}

const UNRESOLVED = "unresolved";

/**
 * Called by the sync when it went through the master's game logins but some
 * could not be compared with the ones here (refused, id held by another
 * login, a claim). The count stays unknown in the report, but the sync is
 * not made to apply the master's data in full every minute for it: the
 * next full apply (the master's data changed, or the remembered state ran
 * out) looks again.
 */
export async function noteHeldBackUnresolved(): Promise<void> {
  await cacheSet(HELD_BACK_KEY, UNRESOLVED, HELD_BACK_TTL_SECONDS);
}

/** True when nothing is remembered at all: the next sync from the master must apply in full. */
export async function heldBackMissing(): Promise<boolean> {
  const raw = await cacheGet(HELD_BACK_KEY);
  if (raw === UNRESOLVED) return false;
  return (await readHeldBack()) === null;
}

async function readHeldBack(): Promise<number | null> {
  const raw = await cacheGet(HELD_BACK_KEY);
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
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
