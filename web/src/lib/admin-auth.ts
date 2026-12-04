import { IronSession } from "iron-session";
import { getSession, SessionData } from "@/lib/session";
import { AdminRole, createRoleCheck, isAdminRole } from "@/lib/admin-role";

async function lookupRole(accountId: number): Promise<string | null> {
  const { pool } = await import("@/lib/db");
  const [rows] = await pool.execute(
    `SELECT role FROM platform_admins WHERE login_account_id = ? LIMIT 1`, [accountId]
  ) as unknown as [Array<{ role: string }>];
  return rows.length > 0 ? rows[0].role : null;
}

const checkRole = createRoleCheck(lookupRole);

/** The account's current platform admin role from the database, or null. */
export async function getCurrentAdminRole(accountId: number): Promise<AdminRole | null> {
  const role = await lookupRole(accountId);
  return isAdminRole(role) ? role : null;
}

/**
 * The logged-in session and its current role, when that role (read from
 * platform_admins on every call, never from the session cookie) is at least
 * `required`. Otherwise null; callers answer 403.
 */
export async function requireRole(
  required: AdminRole
): Promise<{ session: IronSession<SessionData>; role: AdminRole } | null> {
  const session = await getSession();
  if (!session.isLoggedIn || !session.accountId) return null;
  const role = await checkRole(session.accountId, required);
  return role ? { session, role } : null;
}
