/**
 * Where an operator's server profile lives, and the one place that tidies
 * the table.
 *
 * A profile belongs to a world server row. An operator can write one before
 * their world has connected for the first time, when there is no such row
 * yet: the profile then waits with no world (world_server_id NULL, or 0 in
 * rows from older versions) under the operator's world server account, and
 * is attached when the world appears. Nothing here deletes a profile that
 * still has its operator.
 */
import type { PoolConnection } from "mysql2/promise";
import { pool } from "@/lib/db";

type Exec = Pick<PoolConnection, "execute">;

function isDuplicate(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ER_DUP_ENTRY";
}

/** The world server of a world server account: its own row on this node first, lowest id. */
export async function worldServerIdForAdmin(adminId: number, exec: Exec = pool): Promise<number | null> {
  const [rows] = await exec.execute(
    `SELECT id FROM login_world_servers
      WHERE login_server_admin_id = ?
      ORDER BY (federation_source_node_id IS NULL OR federation_source_node_id = 0) DESC, id
      LIMIT 1`,
    [adminId]
  ) as unknown as [Array<{ id: number }>];
  return rows.length > 0 ? Number(rows[0].id) : null;
}

export interface ProfileRow {
  id: number;
  worldServerId: number | null;
  /** The row was made by this call. */
  created: boolean;
}

/**
 * The profile row an operator's edit goes to, made when there is none:
 * the one under their world server account, else the one an admin already
 * made for their world (a tier override), else a new one.
 */
export async function profileRowForAdmin(adminId: number): Promise<ProfileRow> {
  const find = async (): Promise<ProfileRow | null> => {
    const [rows] = await pool.execute(
      `SELECT id, world_server_id FROM server_profiles WHERE login_server_admin_id = ? ORDER BY id LIMIT 1`,
      [adminId]
    ) as unknown as [Array<{ id: number; world_server_id: number | null }>];
    if (rows.length === 0) return null;
    return { id: Number(rows[0].id), worldServerId: rows[0].world_server_id || null, created: false };
  };

  const own = await find();
  if (own) return own;

  const worldServerId = await worldServerIdForAdmin(adminId);
  if (worldServerId !== null) {
    // The world is this account's (login_world_servers says so), so a
    // profile already made for it is this operator's profile.
    const [adopted] = await pool.execute(
      `UPDATE server_profiles SET login_server_admin_id = ?, updated_at = NOW() WHERE world_server_id = ?`,
      [adminId, worldServerId]
    ) as unknown as [{ affectedRows: number }];
    if (adopted.affectedRows > 0) {
      const row = await find();
      if (row) return row;
    }
  }

  try {
    const [res] = await pool.execute(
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
 * Attaches waiting profiles to their world and removes only what nobody can
 * reach any more.
 *
 * 1. A profile with no world (never connected, or its world row is gone)
 *    whose operator now has a world without a profile is attached to it.
 * 2. A profile is deleted only when it has neither a world nor an operator:
 *    no world server row and no world server account. Until this version a
 *    profile was deleted as soon as it had no world, which took an
 *    operator's text with it if they wrote it before connecting.
 */
export async function tidyServerProfiles(exec: Exec = pool): Promise<{ attached: number; removed: number }> {
  let attached = 0;
  const [waiting] = await exec.execute(
    `SELECT sp.id, sp.login_server_admin_id AS admin_id
       FROM server_profiles sp
       LEFT JOIN login_world_servers lws ON lws.id = sp.world_server_id
      WHERE lws.id IS NULL AND sp.login_server_admin_id > 0
      ORDER BY sp.id`
  ) as unknown as [Array<{ id: number; admin_id: number }>];
  for (const w of waiting) {
    const [free] = await exec.execute(
      `SELECT lws.id FROM login_world_servers lws
         LEFT JOIN server_profiles p ON p.world_server_id = lws.id
        WHERE lws.login_server_admin_id = ? AND p.id IS NULL
        ORDER BY (lws.federation_source_node_id IS NULL OR lws.federation_source_node_id = 0) DESC, lws.id
        LIMIT 1`,
      [w.admin_id]
    ) as unknown as [Array<{ id: number }>];
    if (free.length === 0) continue;
    try {
      await exec.execute(`UPDATE server_profiles SET world_server_id = ? WHERE id = ?`, [free[0].id, w.id]);
      attached++;
    } catch (err) {
      if (!isDuplicate(err)) throw err;
    }
  }

  const [gone] = await exec.execute(
    `DELETE sp FROM server_profiles sp
       LEFT JOIN login_world_servers lws ON lws.id = sp.world_server_id
       LEFT JOIN login_server_admins a ON a.id = sp.login_server_admin_id
      WHERE lws.id IS NULL AND a.id IS NULL`
  ) as unknown as [{ affectedRows: number }];

  return { attached, removed: gone.affectedRows };
}
