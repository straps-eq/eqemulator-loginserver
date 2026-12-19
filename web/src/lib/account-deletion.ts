/**
 * Deleting accounts without cutting a world off from its operator.
 *
 * A world keeps the world server account it registered with (loginserver
 * patch world_owner.py), and a world that has an owner is refused to any
 * other world server account. So:
 *
 * - a world server account that any world row still names as its owner is
 *   never deleted, whichever node the world was registered on: the world
 *   would be refused to every account after that;
 * - nor one that a world's profile names as its operator (a profile with a
 *   world, or one parked by migration 019 with its old world number): the
 *   profile would go with it. A world given to another account by hand
 *   keeps its profile under the old one until the profile is moved too
 *   (docs/game-logins.md, "Deleting accounts"). A profile still waiting
 *   for its first world is the account's own and goes with it;
 * - a website account that still manages a world server account (a row in
 *   world_server_admin_links) is not deleted either: that link is how the
 *   operator reaches the account and its worlds on the site, and only one
 *   website account can hold it.
 *
 * Each check is made in the same transaction as the deletes, with the
 * account's row locked, and the final DELETE repeats it.
 */
import type { PoolConnection } from "mysql2/promise";
import { pool } from "@/lib/db";

export type WorldAccountDeletion =
  | { ok: true; profileIds: number[] }
  | { ok: false; reason: "owns_worlds"; worlds: string[]; count: number }
  | { ok: false; reason: "holds_profiles"; profiles: string[]; count: number };

/** Deletes a world server account, its profiles and its website link, unless a world names it. */
export async function deleteWorldServerAccount(adminId: number): Promise<WorldAccountDeletion> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute(`SELECT id FROM login_server_admins WHERE id = ? FOR UPDATE`, [adminId]);
    const refused = (await worldsNaming(conn, adminId)) ?? (await worldProfilesNaming(conn, adminId));
    if (refused) {
      await conn.rollback();
      return refused;
    }
    const [profiles] = await conn.execute(
      `SELECT id FROM server_profiles WHERE login_server_admin_id = ?`, [adminId]
    ) as unknown as [Array<{ id: number }>];
    const [gone] = await conn.execute(
      `DELETE a FROM login_server_admins a
        WHERE a.id = ?
          AND NOT EXISTS (SELECT 1 FROM login_world_servers w WHERE w.login_server_admin_id = a.id)
          AND NOT EXISTS (SELECT 1 FROM server_profiles p
                           WHERE p.login_server_admin_id = a.id
                             AND (p.world_server_id > 0 OR p.orphaned_world_server_id IS NOT NULL))`,
      [adminId]
    ) as unknown as [{ affectedRows: number }];
    if (gone.affectedRows === 0) {
      // A world took this account as its owner a moment ago, or a profile
      // was attached.
      const now = (await worldsNaming(conn, adminId)) ?? (await worldProfilesNaming(conn, adminId));
      await conn.rollback();
      if (now) return now;
      return { ok: true, profileIds: [] };
    }
    // Only waiting profiles are left under it by now.
    await conn.execute(
      `DELETE FROM server_profiles
        WHERE login_server_admin_id = ?
          AND (world_server_id IS NULL OR world_server_id = 0) AND orphaned_world_server_id IS NULL`,
      [adminId]
    );
    await conn.execute(`DELETE FROM world_server_admin_links WHERE login_server_admin_id = ?`, [adminId]);
    await conn.commit();
    return { ok: true, profileIds: profiles.map((p) => Number(p.id)) };
  } catch (err) {
    try { await conn.rollback(); } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

async function worldsNaming(conn: PoolConnection, adminId: number): Promise<{ ok: false; reason: "owns_worlds"; worlds: string[]; count: number } | null> {
  // Every world row, whatever its origin or routing: a copy of a world
  // registered on another node names this account too once the sync has
  // translated its owner.
  const [rows] = await conn.execute(
    `SELECT short_name FROM login_world_servers WHERE login_server_admin_id = ? ORDER BY short_name`, [adminId]
  ) as unknown as [Array<{ short_name: string }>];
  if (rows.length === 0) return null;
  return { ok: false, reason: "owns_worlds", worlds: rows.slice(0, 5).map((r) => r.short_name), count: rows.length };
}

async function worldProfilesNaming(conn: PoolConnection, adminId: number): Promise<{ ok: false; reason: "holds_profiles"; profiles: string[]; count: number } | null> {
  const [rows] = await conn.execute(
    `SELECT p.id, COALESCE(w.short_name, CONCAT('world #', COALESCE(p.world_server_id, p.orphaned_world_server_id))) AS label
       FROM server_profiles p
       LEFT JOIN login_world_servers w ON w.id = p.world_server_id
      WHERE p.login_server_admin_id = ?
        AND (p.world_server_id > 0 OR p.orphaned_world_server_id IS NOT NULL)
      ORDER BY p.id`,
    [adminId]
  ) as unknown as [Array<{ id: number; label: string }>];
  if (rows.length === 0) return null;
  return { ok: false, reason: "holds_profiles", profiles: rows.slice(0, 5).map((r) => String(r.label)), count: rows.length };
}

export type WebsiteAccountDeletion =
  | { ok: true }
  | { ok: false; reason: "manages_world_accounts"; accounts: string[]; count: number };

/**
 * Deletes a website account with its admin role and its game login links,
 * unless it still manages a world server account. Its world server
 * accounts themselves are never deleted here.
 */
export async function deleteWebsiteAccount(accountId: number): Promise<WebsiteAccountDeletion> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute(`SELECT id FROM platform_accounts WHERE id = ? FOR UPDATE`, [accountId]);
    const [links] = await conn.execute(
      `SELECT COALESCE(a.account_name, CONCAT('#', l.login_server_admin_id)) AS name
         FROM world_server_admin_links l
         LEFT JOIN login_server_admins a ON a.id = l.login_server_admin_id
        WHERE l.platform_account_id = ?
        ORDER BY name
        FOR UPDATE`,
      [accountId]
    ) as unknown as [Array<{ name: string }>];
    if (links.length > 0) {
      await conn.rollback();
      return { ok: false, reason: "manages_world_accounts", accounts: links.slice(0, 5).map((l) => String(l.name)), count: links.length };
    }
    await conn.execute(`DELETE FROM platform_admins WHERE login_account_id = ?`, [accountId]);
    await conn.execute(`DELETE FROM account_login_links WHERE platform_account_id = ?`, [accountId]);
    const [gone] = await conn.execute(
      `DELETE p FROM platform_accounts p
        WHERE p.id = ? AND NOT EXISTS (SELECT 1 FROM world_server_admin_links l WHERE l.platform_account_id = p.id)`,
      [accountId]
    ) as unknown as [{ affectedRows: number }];
    if (gone.affectedRows === 0) {
      // A link was made a moment ago (or the account is already gone):
      // nothing of this call stays.
      const [now] = await conn.execute(
        `SELECT COUNT(*) AS n FROM world_server_admin_links WHERE platform_account_id = ?`, [accountId]
      ) as unknown as [Array<{ n: number }>];
      await conn.rollback();
      const n = Number(now[0]?.n ?? 0);
      if (n > 0) return { ok: false, reason: "manages_world_accounts", accounts: [], count: n };
      return { ok: true };
    }
    await conn.commit();
    return { ok: true };
  } catch (err) {
    try { await conn.rollback(); } catch {}
    throw err;
  } finally {
    conn.release();
  }
}
