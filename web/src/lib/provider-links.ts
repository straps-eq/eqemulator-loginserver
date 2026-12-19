/**
 * Connecting a sign-in provider to a website account, and taking it off.
 *
 * Two rules, and both are decided inside one transaction that first locks
 * the account's own row, so two requests for the same account are handled
 * one after the other and each sees what the one before it did:
 *
 * - An account has at most one identity per provider. Checked in the route
 *   only, two callbacks arriving together could each find none and both
 *   connect one.
 * - An account always keeps a way to sign in. A provider is taken off only
 *   while an identity of another provider stays. Counting rows is not that:
 *   every row of the provider being removed goes at once.
 *
 * That an identity belongs to one account only is the table's unique key
 * (provider, provider_user_id).
 */
import type { PoolConnection } from "mysql2/promise";
import { pool } from "@/lib/db";
import { isDuplicateEntry } from "@/lib/db-errors";


/** Runs `work` in a transaction holding the lock on the account's row. Null when there is no such account. */
async function withAccountLocked<T>(accountId: number, work: (conn: PoolConnection) => Promise<T>): Promise<T | null> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      `SELECT id FROM platform_accounts WHERE id = ? FOR UPDATE`, [accountId]
    ) as unknown as [Array<{ id: number }>];
    if (rows.length === 0) {
      await conn.rollback();
      return null;
    }
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

export type AttachResult =
  | "linked"
  /** The account already signs in with this provider, under this or another identity. */
  | "has_provider"
  /** The identity is connected to a different account. */
  | "linked_elsewhere"
  | "no_account";

export async function attachProviderIdentity(input: {
  accountId: number;
  provider: string;
  providerUserId: string;
  providerEmail: string | null;
}): Promise<AttachResult> {
  try {
    const result = await withAccountLocked<AttachResult>(input.accountId, async (conn) => {
      const [held] = await conn.execute(
        `SELECT id FROM platform_oauth_links WHERE platform_account_id = ? AND provider = ? LIMIT 1`,
        [input.accountId, input.provider]
      ) as unknown as [Array<{ id: number }>];
      if (held.length > 0) return "has_provider";
      await conn.execute(
        `INSERT INTO platform_oauth_links (platform_account_id, provider, provider_user_id, provider_email, created_at)
         VALUES (?, ?, ?, ?, NOW())`,
        [input.accountId, input.provider, input.providerUserId, input.providerEmail]
      );
      return "linked";
    });
    return result ?? "no_account";
  } catch (err) {
    // The identity was connected by another request a moment ago.
    if (isDuplicateEntry(err)) return "linked_elsewhere";
    throw err;
  }
}

export type DetachResult = "removed" | "not_linked" | "only_method" | "no_account";

export async function detachProvider(accountId: number, provider: string): Promise<DetachResult> {
  const result = await withAccountLocked<DetachResult>(accountId, async (conn) => {
    const [rows] = await conn.execute(
      `SELECT provider FROM platform_oauth_links WHERE platform_account_id = ?`, [accountId]
    ) as unknown as [Array<{ provider: string }>];
    if (!rows.some((r) => r.provider === provider)) return "not_linked";
    if (!rows.some((r) => r.provider !== provider)) return "only_method";
    await conn.execute(
      `DELETE FROM platform_oauth_links WHERE platform_account_id = ? AND provider = ?`, [accountId, provider]
    );
    return "removed";
  });
  return result ?? "no_account";
}

export type AdminRemoveResult =
  | { result: "removed"; provider: string; identitiesLeft: number }
  | { result: "not_linked" | "no_account" };

/**
 * An admin takes one identity off an account, from Admin > Accounts.
 *
 * It waits for the same lock as the player's own connect and disconnect, so
 * it cannot fall between a player's "another provider stays" check and the
 * removal that follows it. The player's rule itself does not bind an admin:
 * cutting off an identity that should never have been on the account is
 * what this is for, and that may be the only one. The answer says how many
 * identities the account has left, so the admin sees it when that is none.
 */
export async function removeIdentityAsAdmin(accountId: number, linkId: number): Promise<AdminRemoveResult> {
  const result = await withAccountLocked<AdminRemoveResult>(accountId, async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, provider FROM platform_oauth_links WHERE platform_account_id = ?`, [accountId]
    ) as unknown as [Array<{ id: number; provider: string }>];
    const target = rows.find((r) => Number(r.id) === linkId);
    if (!target) return { result: "not_linked" };
    await conn.execute(
      `DELETE FROM platform_oauth_links WHERE id = ? AND platform_account_id = ?`, [linkId, accountId]
    );
    return { result: "removed", provider: target.provider, identitiesLeft: rows.length - 1 };
  });
  return result ?? { result: "no_account" };
}
