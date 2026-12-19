/**
 * Where an operator's server profile lives.
 *
 * A profile belongs to a world server row. An operator can write one before
 * their world has connected for the first time, when there is no such row
 * yet: the profile then waits with no world (world_server_id NULL, or 0 in
 * rows from older versions) under the operator's world server account, and
 * is attached when the world appears.
 *
 * Nothing here deletes a profile, and nothing here guesses. A waiting profile
 * is attached only to a world that was registered on this node, belongs to
 * the same world server account, and is the only such world without a
 * profile. Anything less certain is left waiting and reported.
 */
import type { PoolConnection } from "mysql2/promise";
import { pool } from "@/lib/db";
import { profileKeptElsewhere } from "@/lib/world-origin";

type Exec = Pick<PoolConnection, "execute">;

function isDuplicate(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ER_DUP_ENTRY";
}

/**
 * The worlds registered on this node that belong to a world server account.
 * A copy of another node's world is never one of them, whatever number its
 * owner column holds: on that row the number is the other node's.
 */
export async function ownWorldIdsForAdmin(adminId: number, exec: Exec = pool): Promise<number[]> {
  const [rows] = await exec.execute(
    // A row that is connected here (or nowhere) and has no origin on record
    // yet was registered here a moment ago: the sync records it within a
    // minute. A row routed through another node with no origin on record is
    // nobody's as far as this goes (world-origin.ts).
    `SELECT lws.id
       FROM login_world_servers lws
       LEFT JOIN world_server_origins o ON o.world_server_id = lws.id
      WHERE lws.login_server_admin_id = ?
        AND (o.origin_node_id = 0
             OR (o.world_server_id IS NULL
                 AND (lws.federation_source_node_id IS NULL OR lws.federation_source_node_id = 0)))
      ORDER BY lws.id`,
    [adminId]
  ) as unknown as [Array<{ id: number }>];
  return rows.map((r) => Number(r.id));
}

export interface ProfileRow {
  id: number;
  worldServerId: number | null;
  /** The row was made by this call. */
  created: boolean;
}

/** The profile a save would go to is not the one the page showed; nothing was changed. */
export class ProfileNotAsShown extends Error {
  constructor() {
    super("the profile a save would go to is not the one the page showed");
  }
}

/** A world's profile is held by another world server account; nothing was changed. */
export class ProfileHeldByOther extends Error {
  constructor(public worldServerId: number, public heldByAdminId: number) {
    super(`profile of world ${worldServerId} is held by world server account ${heldByAdminId}`);
  }
}

/**
 * The profile row an operator's edit goes to, made when there is none:
 * the one under their world server account, else the one an admin already
 * made for their one world (a tier override, which has no operator on it),
 * else a new one.
 *
 * A profile that names a different world server account is never taken
 * over: that throws ProfileHeldByOther and the caller says so.
 */
/** The profile's world was registered on another node; its profile is edited there. Nothing was changed. */
export class ProfileKeptElsewhere extends Error {
  constructor(public world: { shortName: string; originNodeId: number; endpoint: string | null }) {
    super(`profile of "${world.shortName}" is kept on node ${world.originNodeId}`);
  }
}

/** Columns an operator's own edit may set on their profile row. */
export type OperatorProfileFields = Partial<{
  description: string | null;
  website_url: string | null;
  discord_url: string | null;
  expansion_era: string | null;
  banner_image_url: string | null;
}>;
const OPERATOR_PROFILE_COLUMNS = ["description", "website_url", "discord_url", "expansion_era", "banner_image_url"] as const;

/**
 * An operator's edit of their profile, in one transaction: the row is found
 * (or made) as profileRowForAdmin does, then locked and read again, and
 * written only while it still belongs to this world server account and
 * this world, and that world's profile is kept on this node. A sync that
 * moved the row in between makes this throw ProfileNotAsShown, and nothing
 * is written; a sync that comes after waits for the lock.
 */
export async function writeProfileForAdmin(
  adminId: number,
  expected: number | null,
  fields: OperatorProfileFields
): Promise<ProfileRow> {
  return profileRowForAdmin(adminId, expected, async (conn, row) => {
    const [locked] = await conn.execute(
      `SELECT login_server_admin_id, world_server_id FROM server_profiles WHERE id = ? FOR UPDATE`,
      [row.id]
    ) as unknown as [Array<{ login_server_admin_id: number | null; world_server_id: number | null }>];
    if (locked.length === 0) throw new ProfileNotAsShown();
    const holder = Number(locked[0].login_server_admin_id || 0);
    const world = Number(locked[0].world_server_id || 0) || null;
    // A row an admin made for the operator's one world has no operator on
    // it yet; profileRowLocked has just written this account onto it.
    if (holder !== adminId || world !== row.worldServerId) throw new ProfileNotAsShown();
    const elsewhere = await profileKeptElsewhere(world, conn);
    if (elsewhere) throw new ProfileKeptElsewhere(elsewhere);
    const sets: string[] = [];
    const values: Array<string | null> = [];
    for (const col of OPERATOR_PROFILE_COLUMNS) {
      if (!(col in fields)) continue;
      sets.push(`${col} = ?`);
      values.push(fields[col] ?? null);
    }
    sets.push("updated_at = NOW()");
    await conn.execute(
      `UPDATE server_profiles SET ${sets.join(", ")} WHERE id = ?`,
      [...values, row.id]
    );
  });
}

export async function profileRowForAdmin(
  adminId: number,
  expected?: number | null,
  /** Run on the same transaction, before it is committed; a throw undoes everything. */
  write?: (conn: PoolConnection, row: ProfileRow) => Promise<void>
): Promise<ProfileRow> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // One at a time per world server account. Two saves arriving together
    // would each find no profile and each make one, and an account with two
    // waiting profiles is one the sync can no longer attach by itself.
    await conn.execute(`SELECT id FROM login_server_admins WHERE id = ? FOR UPDATE`, [adminId]);
    // The page's profile is checked under the lock, before anything is made,
    // adopted or attached; a mismatch changes nothing.
    if (expected !== undefined && (await profileTargetForAdmin(adminId, conn)).profileId !== expected) {
      throw new ProfileNotAsShown();
    }
    const row = await profileRowLocked(conn, adminId);
    if (expected !== undefined && rowNotAsShown(row, expected)) throw new ProfileNotAsShown();
    if (write) await write(conn, row);
    await conn.commit();
    return row;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * The operator's profile rows by kind: the row of a world registered here
 * (0), a waiting row or one whose world row is gone (1), the row of another
 * node's world (2). Among rows of one kind the lowest id. A second row left
 * waiting must not catch the edits of an attached one, and a copy of
 * another node's world must not hide the operator's own profile here.
 */
async function rankedProfile(
  exec: Exec,
  adminId: number
): Promise<{ id: number; worldServerId: number | null; rank: number } | null> {
  const [rows] = await exec.execute(
    `SELECT sp.id, sp.world_server_id,
            CASE
              WHEN sp.world_server_id IS NULL OR sp.world_server_id = 0 OR lws.id IS NULL THEN 1
              WHEN o.origin_node_id = 0 THEN 0
              WHEN o.world_server_id IS NULL
                   AND (lws.federation_source_node_id IS NULL OR lws.federation_source_node_id = 0) THEN 0
              ELSE 2
            END AS rnk
       FROM server_profiles sp
       LEFT JOIN login_world_servers lws ON lws.id = sp.world_server_id
       LEFT JOIN world_server_origins o ON o.world_server_id = lws.id
      WHERE sp.login_server_admin_id = ?
      ORDER BY rnk, sp.id
      LIMIT 1`,
    [adminId]
  ) as unknown as [Array<{ id: number; world_server_id: number | null; rnk: number }>];
  if (rows.length === 0) return null;
  return { id: Number(rows[0].id), worldServerId: rows[0].world_server_id || null, rank: Number(rows[0].rnk) };
}

export interface ProfileTarget {
  /** The profile row an edit goes to, or null when the edit would make one. */
  profileId: number | null;
  /** Its world, when it has one (or the world a new row would be made for). */
  worldServerId: number | null;
  /** The world's profile is held by another world server account: an edit is refused. */
  heldByOther: boolean;
}

/**
 * Which profile an operator's edit goes to, read only. The account page
 * shows this one, and an edit is refused when it no longer is the one the
 * page showed. profileRowLocked follows the same steps when it writes.
 */
export async function profileTargetForAdmin(adminId: number, exec: Exec = pool): Promise<ProfileTarget> {
  const best = await rankedProfile(exec, adminId);
  if (best && best.rank < 2) return { profileId: best.id, worldServerId: best.worldServerId, heldByOther: false };
  const worlds = await ownWorldIdsForAdmin(adminId, exec);
  if (worlds.length === 1) {
    const [existing] = await exec.execute(
      `SELECT id, login_server_admin_id FROM server_profiles WHERE world_server_id = ? LIMIT 1`,
      [worlds[0]]
    ) as unknown as [Array<{ id: number; login_server_admin_id: number | null }>];
    if (existing.length === 0) return { profileId: null, worldServerId: worlds[0], heldByOther: false };
    const holder = Number(existing[0].login_server_admin_id || 0);
    if (holder > 0 && holder !== adminId) return { profileId: null, worldServerId: worlds[0], heldByOther: true };
    return { profileId: Number(existing[0].id), worldServerId: worlds[0], heldByOther: false };
  }
  if (best) return { profileId: best.id, worldServerId: best.worldServerId, heldByOther: false };
  return { profileId: null, worldServerId: null, heldByOther: false };
}

/** The work of profileRowForAdmin, on the connection that holds the account's lock. */
async function profileRowLocked(conn: PoolConnection, adminId: number): Promise<ProfileRow> {
  const find = async (): Promise<(ProfileRow & { rank: number }) | null> => {
    const best = await rankedProfile(conn, adminId);
    return best ? { id: best.id, worldServerId: best.worldServerId, created: false, rank: best.rank } : null;
  };

  const own = await find();
  if (own && own.rank === 0) return own;
  if (own && own.rank === 1) {
    if (own.worldServerId !== null) return own;
    // Their profile is still waiting. If their world has connected since,
    // and it is certain which one it is for, it is attached now.
    const { attached } = await attachWaitingProfiles(conn, adminId);
    return attached > 0 ? (await find()) ?? own : own;
  }

  // No profile of a world here (none at all, or only another node's). One
  // world of their own, and only one, gets one: with two there is no
  // telling which of them the profile is for.
  const worlds = await ownWorldIdsForAdmin(adminId, conn);
  const worldServerId = worlds.length === 1 ? worlds[0] : null;
  // Otherwise another node's world's profile is what they have; the caller
  // says where it is edited.
  if (worldServerId === null && own) return own;
  if (worldServerId !== null) {
    const [existing] = await conn.execute(
      `SELECT id, login_server_admin_id FROM server_profiles WHERE world_server_id = ? LIMIT 1`,
      [worldServerId]
    ) as unknown as [Array<{ id: number; login_server_admin_id: number | null }>];
    if (existing.length > 0) {
      const holder = Number(existing[0].login_server_admin_id || 0);
      if (holder > 0 && holder !== adminId) throw new ProfileHeldByOther(worldServerId, holder);
      // Nobody is named on it. The statement repeats that, so a profile that
      // got an operator a moment ago is not taken from them.
      await conn.execute(
        `UPDATE server_profiles SET login_server_admin_id = ?, updated_at = NOW()
          WHERE id = ? AND world_server_id = ? AND (login_server_admin_id IS NULL OR login_server_admin_id = 0)`,
        [adminId, existing[0].id, worldServerId]
      );
      const row = await find();
      if (row && row.rank === 0) return row;
      throw new ProfileHeldByOther(worldServerId, holder);
    }
  }

  try {
    const [res] = await conn.execute(
      `INSERT INTO server_profiles (world_server_id, login_server_admin_id, created_at, updated_at) VALUES (?, ?, NOW(), NOW())`,
      [worldServerId, adminId]
    ) as unknown as [{ insertId: number }];
    return { id: Number(res.insertId), worldServerId, created: true };
  } catch (err) {
    // Two saves at once: the other one made the row.
    if (!isDuplicate(err)) throw err;
    const row = await find();
    if (row) return row;
    throw err;
  }
}

/**
 * Parks every profile whose world number names no world row (migration
 * 019): the number moves to orphaned_world_server_id and the profile waits
 * for its world. Without this, the next world row that gets that number
 * would show the profile as its own. Nothing is deleted and no text
 * changes. Returns the profile ids parked, with their old numbers.
 */
export async function parkOrphanedProfiles(exec: Exec = pool): Promise<Array<{ id: number; worldServerId: number }>> {
  const [rows] = await exec.execute(
    `SELECT sp.id, sp.world_server_id
       FROM server_profiles sp
       LEFT JOIN login_world_servers w ON w.id = sp.world_server_id
      WHERE sp.world_server_id > 0 AND w.id IS NULL`
  ) as unknown as [Array<{ id: number; world_server_id: number }>];
  const parked: Array<{ id: number; worldServerId: number }> = [];
  for (const r of rows) {
    const [res] = await exec.execute(
      `UPDATE server_profiles sp
         LEFT JOIN login_world_servers w ON w.id = sp.world_server_id
          SET sp.orphaned_world_server_id = sp.world_server_id, sp.world_server_id = NULL
        WHERE sp.id = ? AND sp.world_server_id = ? AND w.id IS NULL`,
      [r.id, r.world_server_id]
    ) as unknown as [{ affectedRows: number }];
    if (res.affectedRows > 0) parked.push({ id: Number(r.id), worldServerId: Number(r.world_server_id) });
  }
  if (parked.length > 0) {
    console.warn(`[profiles] ${parked.length} profile(s) named a world that is not here and now wait for their world (old number kept in orphaned_world_server_id): `
      + parked.slice(0, 20).map((p) => `profile ${p.id} (world ${p.worldServerId})`).join(", "));
  }
  return parked;
}

export interface AttachResult {
  attached: number;
  /** Waiting profiles left as they are because the match is not certain. */
  unclear: Array<{ profileId: number; adminId: number; reason: string }>;
}

/**
 * Attaches a waiting profile to its world when that is certain, and deletes
 * nothing.
 *
 * A profile is waiting when it has no world: it was written before the world
 * first connected, or the row it pointed at is gone. It is attached when all
 * of this holds:
 * - it names a world server account, and that account was made on this node;
 * - exactly one world registered on this node belongs to that account;
 * - that world has no profile yet.
 * A profile nobody can match stays in the table. Until this version one was
 * deleted as soon as it had no world.
 *
 * Runs with the sync housekeeping for every account, and for one account
 * (`onlyAdminId`) when its operator saves their profile, which is what a node
 * that is not part of a federation relies on.
 */
export async function attachWaitingProfiles(exec: Exec = pool, onlyAdminId: number | null = null): Promise<AttachResult> {
  const result: AttachResult = { attached: 0, unclear: [] };
  const [waiting] = await exec.execute(
    `SELECT sp.id, sp.login_server_admin_id AS admin_id
       FROM server_profiles sp
       LEFT JOIN login_world_servers lws ON lws.id = sp.world_server_id
      WHERE lws.id IS NULL AND sp.login_server_admin_id > 0
        AND (? IS NULL OR sp.login_server_admin_id = ?)
      ORDER BY sp.id`,
    [onlyAdminId, onlyAdminId]
  ) as unknown as [Array<{ id: number; admin_id: number }>];
  // Two waiting profiles of one account: neither is attached by guessing.
  const perAdmin = new Map<number, number>();
  for (const w of waiting) perAdmin.set(Number(w.admin_id), (perAdmin.get(Number(w.admin_id)) || 0) + 1);

  for (const w of waiting) {
    const adminId = Number(w.admin_id);
    const profileId = Number(w.id);
    if ((perAdmin.get(adminId) || 0) > 1) {
      result.unclear.push({ profileId, adminId, reason: "the account has more than one waiting profile" });
      continue;
    }
    const [admins] = await exec.execute(
      `SELECT id FROM login_server_admins
        WHERE id = ? AND (federation_source_node_id IS NULL OR federation_source_node_id = 0) LIMIT 1`,
      [adminId]
    ) as unknown as [Array<{ id: number }>];
    if (admins.length === 0) continue; // another node's account, or none: its world is not registered here
    const worlds = await ownWorldIdsForAdmin(adminId, exec);
    if (worlds.length === 0) continue; // the world has not connected yet
    if (worlds.length > 1) {
      result.unclear.push({ profileId, adminId, reason: `the account has ${worlds.length} worlds here` });
      continue;
    }
    const [taken] = await exec.execute(
      `SELECT id FROM server_profiles WHERE world_server_id = ? LIMIT 1`, [worlds[0]]
    ) as unknown as [Array<{ id: number }>];
    if (taken.length > 0) {
      result.unclear.push({ profileId, adminId, reason: `world ${worlds[0]} already has profile ${taken[0].id}` });
      continue;
    }
    try {
      await exec.execute(
        `UPDATE server_profiles SET world_server_id = ? WHERE id = ? AND login_server_admin_id = ?`,
        [worlds[0], profileId, adminId]
      );
      result.attached++;
    } catch (err) {
      if (!isDuplicate(err)) throw err;
    }
  }
  return result;
}

export const PROFILE_CHANGED_MESSAGE = "The profile this page shows is no longer the one a save would change. Reload the page and try again.";

/**
 * The profile id the account page showed, sent back with a save: null when
 * the page showed none. Undefined when it is missing or not an id, which a
 * save refuses (an older page that sends none is asked to reload).
 */
export function readExpectedProfileId(value: unknown): number | null | undefined {
  if (value === null || value === "null") return null;
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (typeof value === "string" && !/^[1-9][0-9]{0,9}$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** After the row was found or made: the same check, for a change in between. */
export function rowNotAsShown(row: ProfileRow, expected: number | null | undefined): boolean {
  if (expected === undefined) return false;
  if (expected === null) return !row.created;
  return row.id !== expected;
}
