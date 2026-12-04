/**
 * Platform admin roles: ranking, the current-role check, and who may change
 * whose role. Kept free of DB/session imports so it can be unit tested; the
 * route-facing wrapper is `requireRole()` in admin-auth.ts.
 */

export type AdminRole = "admin" | "moderator";

const RANK: Record<AdminRole, number> = { moderator: 1, admin: 2 };

export function isAdminRole(value: unknown): value is AdminRole {
  return value === "admin" || value === "moderator";
}

/** True when `current` is at least `required`. */
export function hasRole(current: AdminRole | null | undefined, required: AdminRole): boolean {
  return !!current && RANK[current] >= RANK[required];
}

/**
 * Builds a check that reads the account's role through `lookup` on every
 * call (no caching), so a demoted or removed admin loses access at once
 * instead of when the session cookie expires. Returns the current role when
 * it satisfies `required`, otherwise null. A lookup error fails closed.
 */
export function createRoleCheck(lookup: (accountId: number) => Promise<string | null>) {
  return async (accountId: number | undefined, required: AdminRole): Promise<AdminRole | null> => {
    if (!accountId || accountId <= 0) return null;
    let role: string | null;
    try {
      role = await lookup(accountId);
    } catch (err) {
      console.error(`[admin] role lookup for account ${accountId} failed:`, err);
      return null;
    }
    return isAdminRole(role) && hasRole(role, required) ? role : null;
  };
}

/**
 * Whether `callerRole` (account `callerId`) may set account `targetId`, whose
 * role is currently `targetRole`, to `newRole` (null removes the role).
 * Returns an error message, or null when allowed.
 *
 * - Nobody changes their own role.
 * - Only admins grant admin, and only admins change or remove an admin's role.
 * - Moderators may grant or remove moderator on non-admin accounts.
 */
export function roleChangeError(
  callerId: number,
  callerRole: AdminRole | null,
  targetId: number,
  targetRole: AdminRole | null,
  newRole: AdminRole | null
): string | null {
  if (!hasRole(callerRole, "moderator")) return "Forbidden";
  if (callerId === targetId) return "You cannot change your own role";
  if (newRole === "admin" && callerRole !== "admin") return "Only admins can grant the admin role";
  if (targetRole === "admin" && callerRole !== "admin") return "Only admins can change an admin's role";
  return null;
}
