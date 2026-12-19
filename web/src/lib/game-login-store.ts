/**
 * Database side of game logins created on this site. The rules themselves
 * (names, passwords, who may create) are in game-login.ts.
 */
import type { PoolConnection } from "mysql2/promise";
import { pool } from "@/lib/db";
import { getCurrentAdminRole } from "@/lib/admin-auth";
import {
  OWN_ID_START,
  OWN_SOURCE,
  CreateBlock,
  SignupMode,
  createBlock,
  inviteError,
  nextOwnId,
  parseLoginLimit,
  parseSignupMode,
} from "@/lib/game-login";

export const SETTING_SIGNUP = "game_login_signup";
export const SETTING_LIMIT = "game_login_limit";
export const SETTING_PREFIX_HINT = "game_login_prefix_hint";

export interface GameLoginSettings {
  signupMode: SignupMode;
  limit: number;
  /** Tell players to type "eqdev:Name" (loginserver without plain-name lookup). */
  prefixHint: boolean;
}

type Row = Record<string, unknown>;

async function query<T extends Row>(sql: string, params: unknown[] = [], conn?: PoolConnection): Promise<T[]> {
  const [rows] = await (conn ?? pool).execute(sql, params as never[]);
  return rows as unknown as T[];
}

export async function getGameLoginSettings(): Promise<GameLoginSettings> {
  const rows = await query<{ config_key: string; config_value: string }>(
    `SELECT config_key, config_value FROM platform_config WHERE config_key IN (?, ?, ?)`,
    [SETTING_SIGNUP, SETTING_LIMIT, SETTING_PREFIX_HINT]
  );
  const map = new Map(rows.map((r) => [r.config_key, r.config_value]));
  return {
    signupMode: parseSignupMode(map.get(SETTING_SIGNUP)),
    limit: parseLoginLimit(map.get(SETTING_LIMIT)),
    prefixHint: map.get(SETTING_PREFIX_HINT) === "true",
  };
}

export async function saveGameLoginSetting(key: string, value: string): Promise<void> {
  await query(
    `INSERT INTO platform_config (config_key, config_value, updated_at) VALUES (?, ?, NOW())
     ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_at = NOW()`,
    [key, value]
  );
}

/**
 * True on the federation master and on a node that is not federated. Only
 * that node creates game logins and changes their passwords: one node hands
 * out ids, and the others receive the rows through the account sync.
 */
export async function isPrimaryNode(): Promise<boolean> {
  try {
    const rows = await query<{ is_master: number }>(
      `SELECT is_master FROM federation_nodes WHERE is_self = 1 LIMIT 1`
    );
    return rows.length === 0 || Number(rows[0].is_master) === 1;
  } catch (err) {
    console.error("[game-login] could not read this node's federation role:", err);
    return false;
  }
}

export async function hasInviteAccess(platformAccountId: number): Promise<boolean> {
  const rows = await query(
    `SELECT platform_account_id FROM game_login_access WHERE platform_account_id = ? LIMIT 1`,
    [platformAccountId]
  );
  return rows.length > 0;
}

async function countLinkedLogins(platformAccountId: number, conn?: PoolConnection): Promise<number> {
  const rows = await query<{ c: number }>(
    `SELECT COUNT(*) AS c FROM account_login_links WHERE platform_account_id = ?`,
    [platformAccountId],
    conn
  );
  return Number(rows[0]?.c ?? 0);
}

export interface CreateStatus {
  settings: GameLoginSettings;
  isPrimaryNode: boolean;
  isAdmin: boolean;
  hasInviteAccess: boolean;
  loginCount: number;
  block: CreateBlock | null;
}

/** Everything that decides whether this website account may create a game login. */
export async function getCreateStatus(platformAccountId: number): Promise<CreateStatus> {
  const [settings, primary, role, access, loginCount] = await Promise.all([
    getGameLoginSettings(),
    isPrimaryNode(),
    getCurrentAdminRole(platformAccountId),
    hasInviteAccess(platformAccountId),
    countLinkedLogins(platformAccountId),
  ]);
  const isAdmin = role !== null;
  return {
    settings,
    isPrimaryNode: primary,
    isAdmin,
    hasInviteAccess: access,
    loginCount,
    block: createBlock({
      signupMode: settings.signupMode,
      isPrimaryNode: primary,
      isAdmin,
      hasInviteAccess: access,
      loginCount,
      limit: settings.limit,
    }),
  };
}

function isDuplicate(err: unknown): err is { code: string; message: string } {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ER_DUP_ENTRY";
}

// One creation at a time on this server: the id comes from the highest id in
// our range, and the limit is a count taken just before the insert.
const CREATE_LOCK = "eqemu_game_login_create";

export type CreateResult =
  | { ok: true; id: number }
  | { ok: false; error: "name_taken" | "limit_reached" | "busy" };

/**
 * Creates a game login under our own source name with the next id of our
 * range, and links it to the website account. `passwordHash` is a $7$ scrypt
 * hash (scrypt-verify.ts), which is what the loginserver verifies.
 */
export async function createGameLogin(input: {
  platformAccountId: number;
  name: string;
  passwordHash: string;
  limit: number;
}): Promise<CreateResult> {
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const lock = await query<{ got: number | null }>(`SELECT GET_LOCK(?, 10) AS got`, [CREATE_LOCK], conn);
    if (Number(lock[0]?.got) !== 1) return { ok: false, error: "busy" };
    locked = true;

    if ((await countLinkedLogins(input.platformAccountId, conn)) >= input.limit) {
      return { ok: false, error: "limit_reached" };
    }

    // A name is refused when any login already uses it, whatever its source,
    // so a typed name never has two owners we know of. The column collation
    // makes this comparison case-insensitive.
    const taken = await query(`SELECT id FROM login_accounts WHERE account_name = ? LIMIT 1`, [input.name], conn);
    if (taken.length > 0) return { ok: false, error: "name_taken" };

    for (let attempt = 0; attempt < 5; attempt++) {
      const top = await query<{ top: number | null }>(
        `SELECT MAX(id) AS top FROM login_accounts WHERE id >= ?`,
        [OWN_ID_START],
        conn
      );
      const id = nextOwnId(top[0]?.top);
      await conn.beginTransaction();
      try {
        await conn.execute(
          `INSERT INTO login_accounts
             (id, account_name, account_password, account_email, source_loginserver, password_managed,
              last_ip_address, last_login_date, created_at, updated_at)
           VALUES (?, ?, ?, '', ?, 1, '', NOW(), NOW(), NOW())`,
          [id, input.name, input.passwordHash, OWN_SOURCE]
        );
        await conn.execute(
          `INSERT INTO account_login_links (platform_account_id, login_account_id, linked_at) VALUES (?, ?, NOW())`,
          [input.platformAccountId, id]
        );
        await conn.commit();
        return { ok: true, id };
      } catch (err) {
        await conn.rollback();
        if (!isDuplicate(err)) throw err;
        // The id was taken behind our back (a synced or relocated row): read
        // the top of the range again. A duplicate name ends it.
        if (!/PRIMARY/i.test(err.message)) return { ok: false, error: "name_taken" };
      }
    }
    return { ok: false, error: "busy" };
  } finally {
    if (locked) {
      try { await conn.execute(`SELECT RELEASE_LOCK(?)`, [CREATE_LOCK]); } catch {}
    }
    conn.release();
  }
}

export interface OwnedLogin {
  id: number;
  accountName: string;
  sourceLoginserver: string | null;
}

/** The game login, when it is linked to this website account. */
export async function getOwnedLogin(platformAccountId: number, loginAccountId: number): Promise<OwnedLogin | null> {
  const rows = await query<{ id: number; account_name: string; source_loginserver: string | null }>(
    `SELECT la.id, la.account_name, la.source_loginserver
       FROM account_login_links l
       JOIN login_accounts la ON la.id = l.login_account_id
      WHERE l.platform_account_id = ? AND l.login_account_id = ?
      LIMIT 1`,
    [platformAccountId, loginAccountId]
  );
  if (rows.length === 0) return null;
  return { id: rows[0].id, accountName: rows[0].account_name, sourceLoginserver: rows[0].source_loginserver };
}

/** Stores a new password hash and marks the password as managed on this site. */
export async function setGameLoginPassword(loginAccountId: number, passwordHash: string): Promise<boolean> {
  const [result] = await pool.execute(
    `UPDATE login_accounts SET account_password = ?, password_managed = 1, updated_at = NOW() WHERE id = ?`,
    [passwordHash, loginAccountId]
  ) as unknown as [{ affectedRows: number }];
  return result.affectedRows > 0;
}

export type RedeemResult = { ok: true; alreadyHadAccess: boolean } | { ok: false; error: string };

/** Uses one seat of an invite code to let this website account create game logins. */
export async function redeemInvite(platformAccountId: number, code: string): Promise<RedeemResult> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const access = await query(
      `SELECT platform_account_id FROM game_login_access WHERE platform_account_id = ? LIMIT 1`,
      [platformAccountId],
      conn
    );
    if (access.length > 0) {
      await conn.rollback();
      return { ok: true, alreadyHadAccess: true };
    }
    const invites = await query<{
      id: number; max_uses: number; used_count: number; expires_at: Date | null; revoked_at: Date | null;
    }>(
      `SELECT id, max_uses, used_count, expires_at, revoked_at FROM game_login_invites WHERE code = ? FOR UPDATE`,
      [code],
      conn
    );
    const invite = invites[0];
    const problem = inviteError(invite ? {
      maxUses: Number(invite.max_uses),
      usedCount: Number(invite.used_count),
      expiresAt: invite.expires_at ? new Date(invite.expires_at) : null,
      revokedAt: invite.revoked_at ? new Date(invite.revoked_at) : null,
    } : null);
    if (problem) {
      await conn.rollback();
      return { ok: false, error: problem };
    }
    await conn.execute(`UPDATE game_login_invites SET used_count = used_count + 1 WHERE id = ?`, [invite.id]);
    await conn.execute(
      `INSERT INTO game_login_access (platform_account_id, invite_id, granted_at) VALUES (?, ?, NOW())`,
      [platformAccountId, invite.id]
    );
    await conn.commit();
    return { ok: true, alreadyHadAccess: false };
  } catch (err) {
    try { await conn.rollback(); } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

/** Records an account action in the audit log. Never throws. */
export async function auditGameLogin(action: string, detail: Record<string, unknown>): Promise<void> {
  try {
    const rows = await query<{ id: number }>(`SELECT id FROM federation_nodes WHERE is_self = 1 LIMIT 1`);
    await query(
      `INSERT INTO federation_audit_log (node_id, action, detail, created_at) VALUES (?, ?, ?, NOW())`,
      [rows[0]?.id ?? null, action, JSON.stringify(detail)]
    );
  } catch (err) {
    console.error(`[game-login] audit log for ${action} failed:`, err);
  }
}
