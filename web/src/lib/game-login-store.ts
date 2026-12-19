/**
 * Database side of game logins created on this site. The rules themselves
 * (names, passwords, who may create) are in game-login.ts.
 */
import type { PoolConnection } from "mysql2/promise";
import { pool } from "@/lib/db";
import { getCurrentAdminRole } from "@/lib/admin-auth";
import {
  DISABLED_PASSWORD,
  OWN_ID_START,
  OWN_SOURCE,
  CreateBlock,
  SignupMode,
  UpstreamLogin,
  createBlock,
  inviteError,
  nextOwnId,
  parseLoginLimit,
  parseSignupMode,
  parseUpstreamLogin,
} from "@/lib/game-login";

export const SETTING_SIGNUP = "game_login_signup";
export const SETTING_LIMIT = "game_login_limit";
export const SETTING_PREFIX_HINT = "game_login_prefix_hint";
/** Read by the loginserver, at most every 15 seconds (loginserver/patches/own_accounts.py). */
export const SETTING_UPSTREAM_LOGIN = "upstream_login";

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

/** Whether the loginserver on this node may ask login.eqemulator.net. */
export async function getUpstreamLogin(): Promise<UpstreamLogin> {
  const rows = await query<{ config_value: string }>(
    `SELECT config_value FROM platform_config WHERE config_key = ? LIMIT 1`,
    [SETTING_UPSTREAM_LOGIN]
  );
  return parseUpstreamLogin(rows[0]?.config_value);
}

/** Stores the switch. Returns false when it already had that value. */
export async function setUpstreamLogin(value: UpstreamLogin): Promise<boolean> {
  if ((await getUpstreamLogin()) === value) return false;
  await saveGameLoginSetting(SETTING_UPSTREAM_LOGIN, value);
  return true;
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

export async function hasInviteAccess(platformAccountId: number, conn?: PoolConnection): Promise<boolean> {
  const rows = await query(
    `SELECT platform_account_id FROM game_login_access WHERE platform_account_id = ? LIMIT 1`,
    [platformAccountId],
    conn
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

/**
 * The highest id ever given to a login made here. A world keeps characters
 * under (source name, account id), so an id is never handed out twice, not
 * even after its login is gone: the next id is one above both this mark and
 * the highest id still in the table.
 */
const SETTING_LAST_ID = "game_login_last_id";
/**
 * MariaDB names the unique key in the error text. Two keys cover (source,
 * name): the one from the first schema and the one migration 011 added.
 * Either can be the one that reports the clash.
 */
const NAME_KEYS = ["source_loginserver_account_name", "uq_name_source"];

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
    // so a typed name has one owner where we can help it. (The loginserver
    // can still learn the same name from login.eqemulator.net later; the two
    // then sit side by side and each logs in with its own password.) The
    // column collation makes this comparison case-insensitive.
    const taken = await query(`SELECT id FROM login_accounts WHERE account_name = ? LIMIT 1`, [input.name], conn);
    if (taken.length > 0) return { ok: false, error: "name_taken" };

    let floor = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      const top = await query<{ top: number | null; last: string | null }>(
        `SELECT (SELECT MAX(id) FROM login_accounts WHERE id >= ?) AS top,
                (SELECT config_value FROM platform_config WHERE config_key = ?) AS last`,
        [OWN_ID_START, SETTING_LAST_ID],
        conn
      );
      const id = nextOwnId(Math.max(Number(top[0]?.top ?? 0), Number(top[0]?.last ?? 0) || 0, floor));
      await conn.beginTransaction();
      try {
        // The mark is written with the login, so it is never behind it.
        await conn.execute(
          `INSERT INTO platform_config (config_key, config_value, updated_at) VALUES (?, ?, NOW())
           ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_at = NOW()`,
          [SETTING_LAST_ID, String(id)]
        );
        await conn.execute(
          `INSERT INTO login_accounts
             (id, account_name, account_password, account_email, source_loginserver, password_managed,
              credential_rev, last_ip_address, last_login_date, created_at, updated_at)
           VALUES (?, ?, ?, '', ?, 1, UNIX_TIMESTAMP(), '', NOW(), NOW(), NOW())`,
          [id, input.name, input.passwordHash, OWN_SOURCE]
        );
        await conn.execute(
          `INSERT INTO account_login_links (platform_account_id, login_account_id, linked_at, proven_at)
           VALUES (?, ?, NOW(), NOW())`,
          [input.platformAccountId, id]
        );
        await conn.commit();
        return { ok: true, id };
      } catch (err) {
        await conn.rollback();
        if (!isDuplicate(err)) throw err;
        if (NAME_KEYS.some((k) => err.message.includes(k))) return { ok: false, error: "name_taken" };
        // The id is in use (a row we did not count, or a link left behind
        // for it): never reuse it, try the one above.
        floor = id;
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
  /**
   * The owner has proved this login's password on this site, or made the
   * login here. False for a link from before that was recorded: the site
   * then asks for the current password once before it sets a new one.
   */
  proven: boolean;
}

/** The game login, when it is linked to this website account. */
export async function getOwnedLogin(platformAccountId: number, loginAccountId: number): Promise<OwnedLogin | null> {
  const rows = await query<{ id: number; account_name: string; source_loginserver: string | null; proven_at: Date | null }>(
    `SELECT la.id, la.account_name, la.source_loginserver, l.proven_at
       FROM account_login_links l
       JOIN login_accounts la ON la.id = l.login_account_id
      WHERE l.platform_account_id = ? AND l.login_account_id = ?
      LIMIT 1`,
    [platformAccountId, loginAccountId]
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id,
    accountName: rows[0].account_name,
    sourceLoginserver: rows[0].source_loginserver,
    proven: rows[0].proven_at !== null,
  };
}

/** The stored password hash of a login this website account holds, or null. */
export async function getOwnedLoginHash(platformAccountId: number, login: OwnedLogin): Promise<string | null> {
  const rows = await query<{ account_password: string }>(
    `SELECT la.account_password
       FROM account_login_links l
       JOIN login_accounts la ON la.id = l.login_account_id
      WHERE l.platform_account_id = ? AND la.id = ? AND la.account_name = ?
      LIMIT 1`,
    [platformAccountId, login.id, login.accountName]
  );
  return rows.length > 0 ? rows[0].account_password : null;
}

/**
 * Every password the site sets, and every login it switches off, raises the
 * login's credential_rev in the same statement. The number travels with the
 * password to the standbys, which take a pushed password only when its
 * number is higher than the one they hold: two changes that arrive in the
 * wrong order end on the later one, on every node.
 *
 * The new number is the old one plus one, or the current time in seconds
 * when that is higher. Counting from the clock keeps the order after this
 * database is restored from a backup: the restored numbers are older than
 * the ones the standbys hold, and the next change here must still win.
 *
 * LAST_INSERT_ID(expr) makes the server hand the new number back with the
 * result of the UPDATE, so it is the number of this change and not of one
 * that came right after it.
 */
const BUMP_REV = "credential_rev = LAST_INSERT_ID(GREATEST(credential_rev + 1, UNIX_TIMESTAMP()))";

function newRev(result: { affectedRows: number; insertId: number }): number | null {
  if (!(result.affectedRows > 0)) return null;
  const rev = Number(result.insertId);
  return Number.isInteger(rev) && rev > 0 ? rev : null;
}

/** What a password change did: nothing, or the login's new credential_rev. */
export type PasswordChange = { changed: false } | { changed: true; rev: number | null };

/**
 * A player's own change. One statement: the password is written only while
 * the login is still linked to that website account and still the login that
 * was checked, so a link or an id that moved in between changes nothing. A
 * login that has been switched off is never given a password again.
 *
 * `provenHash` is for a link whose owner has not proved the login's password
 * on this site before: the hash their current password was just checked
 * against. The statement then also requires the login to still hold exactly
 * that hash, and marks the link as proven in the same step, so the proof
 * cannot be made for one password and used on another. Without it the link
 * has to be a proven one already.
 */
export async function setOwnedGameLoginPassword(
  platformAccountId: number,
  login: OwnedLogin,
  passwordHash: string,
  provenHash: string | null = null
): Promise<PasswordChange> {
  const params: (string | number)[] = [passwordHash, login.id, login.accountName, platformAccountId, DISABLED_PASSWORD];
  let proof = " AND l.proven_at IS NOT NULL";
  if (provenHash !== null) {
    proof = " AND l.proven_at IS NULL AND la.account_password = ?";
    params.push(provenHash);
  }
  const [result] = await pool.execute(
    `UPDATE login_accounts la
       JOIN account_login_links l ON l.login_account_id = la.id
        SET la.account_password = ?, la.password_managed = 1, la.updated_at = NOW(),
            la.credential_rev = LAST_INSERT_ID(GREATEST(la.credential_rev + 1, UNIX_TIMESTAMP())),
            l.proven_at = COALESCE(l.proven_at, NOW())
      WHERE la.id = ? AND la.account_name = ? AND l.platform_account_id = ?
        AND la.account_password <> ?${proof}`,
    params
  ) as unknown as [{ affectedRows: number; insertId: number }];
  return result.affectedRows > 0 ? { changed: true, rev: newRev(result) } : { changed: false };
}

/**
 * An admin's reset: the login is named by id and name, and both must match.
 * Not for a login that has been switched off: that one stays off.
 */
export async function setGameLoginPassword(
  loginAccountId: number,
  accountName: string,
  passwordHash: string
): Promise<PasswordChange> {
  const [result] = await pool.execute(
    `UPDATE login_accounts SET account_password = ?, password_managed = 1, updated_at = NOW(), ${BUMP_REV}
      WHERE id = ? AND account_name = ? AND account_password <> ?`,
    [passwordHash, loginAccountId, accountName, DISABLED_PASSWORD]
  ) as unknown as [{ affectedRows: number; insertId: number }];
  return result.affectedRows > 0 ? { changed: true, rev: newRev(result) } : { changed: false };
}

/**
 * Links a game login to a website account, as proven. `verifiedHash` is the
 * stored hash as it was when the player's password was checked: the link is
 * made only while the login still holds it, so a password that changed in
 * between (set on the site by someone else, or the login switched off)
 * links nothing. Returns "linked", "changed" or "taken".
 */
export async function linkProvenLogin(
  platformAccountId: number,
  login: { id: number; accountName: string },
  verifiedHash: string
): Promise<"linked" | "changed" | "taken"> {
  try {
    const [result] = await pool.execute(
      `INSERT INTO account_login_links (platform_account_id, login_account_id, linked_at, proven_at)
       SELECT ?, la.id, NOW(), NOW() FROM login_accounts la
        WHERE la.id = ? AND la.account_name = ? AND la.account_password = ? AND la.account_password <> ?`,
      [platformAccountId, login.id, login.accountName, verifiedHash, DISABLED_PASSWORD]
    ) as unknown as [{ affectedRows: number }];
    return result.affectedRows > 0 ? "linked" : "changed";
  } catch (err) {
    // Two requests for the same login at once: the unique key on the login lets one through.
    if (isDuplicate(err)) return "taken";
    throw err;
  }
}

export { DISABLED_PASSWORD };

/**
 * Takes a login made here out of use for good. The row stays: its id and
 * name are never given to anyone else, because a world would hand the next
 * holder the old one's characters. It is unlinked from its website account,
 * and no password works for it. The standbys get the change with the sync.
 */
export async function disableOwnGameLogin(loginAccountId: number, accountName: string): Promise<boolean> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.execute(
      `UPDATE login_accounts SET account_password = ?, password_managed = 1, updated_at = NOW(), ${BUMP_REV}
        WHERE id = ? AND account_name = ? AND source_loginserver = ?`,
      [DISABLED_PASSWORD, loginAccountId, accountName, OWN_SOURCE]
    ) as unknown as [{ affectedRows: number }];
    if (result.affectedRows === 0) {
      await conn.rollback();
      return false;
    }
    await conn.execute(`DELETE FROM account_login_links WHERE login_account_id = ?`, [loginAccountId]);
    await conn.commit();
    return true;
  } catch (err) {
    try { await conn.rollback(); } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

export type RedeemResult = { ok: true; alreadyHadAccess: boolean; inviteId?: number } | { ok: false; error: string };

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
      // Two requests from the same account at once: the other one took the
      // last seat while this one waited for the row. That is still a yes.
      // Asked on the connection this request already holds: taking a second
      // one from the pool here let a handful of requests at once use up the
      // pool, each waiting for a connection the others held.
      if (await hasInviteAccess(platformAccountId, conn)) {
        return { ok: true, alreadyHadAccess: true };
      }
      return { ok: false, error: problem };
    }
    await conn.execute(`UPDATE game_login_invites SET used_count = used_count + 1 WHERE id = ?`, [invite.id]);
    await conn.execute(
      `INSERT INTO game_login_access (platform_account_id, invite_id, granted_at) VALUES (?, ?, NOW())`,
      [platformAccountId, invite.id]
    );
    await conn.commit();
    return { ok: true, alreadyHadAccess: false, inviteId: invite.id };
  } catch (err) {
    try { await conn.rollback(); } catch {}
    // Two requests from the same account at once: the other one got there
    // first. Its seat was not taken twice (this one rolled back).
    if (isDuplicate(err)) {
      let granted = false;
      try {
        granted = await hasInviteAccess(platformAccountId, conn);
      } catch {
        // the connection is no use any more; the original error says why
      }
      if (granted) return { ok: true, alreadyHadAccess: true };
    }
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
