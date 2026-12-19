import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { db } from "@/lib/db";
import {
  loginAccounts,
  platformAdmins,
  platformAccounts,
  accountLoginLinks,
} from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { getCurrentAdminRole } from "@/lib/admin-auth";
import { createScryptHash } from "@/lib/scrypt-verify";
import { OWN_SOURCE, gameLoginPasswordError, isOwnSource } from "@/lib/game-login";
import { DISABLED_PASSWORD, auditGameLogin, disableOwnGameLogin, isPrimaryNode, setGameLoginPassword } from "@/lib/game-login-store";
import { broadcastPasswordChange } from "@/lib/federation/client";
import { getSitePasswordReadiness } from "@/lib/managed-passwords";

async function requireAdmin() {
  const session = await getSession();
  if (!session.isLoggedIn || !session.accountId) {
    return null;
  }
  const adminCheck = await db
    .select({ role: platformAdmins.role })
    .from(platformAdmins)
    .where(eq(platformAdmins.loginAccountId, session.accountId));
  if (adminCheck.length === 0 || (adminCheck[0].role !== "admin" && adminCheck[0].role !== "moderator")) {
    return null;
  }
  return session;
}

export async function GET() {
  try {
    const session = await requireAdmin();
    if (!session) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Get all loginserver accounts (exclude password hash and IPs)
    const accounts = await db
      .select({
        id: loginAccounts.id,
        accountName: loginAccounts.accountName,
        accountEmail: loginAccounts.accountEmail,
        sourceLoginserver: loginAccounts.sourceLoginserver,
        lastLoginDate: loginAccounts.lastLoginDate,
        createdAt: loginAccounts.createdAt,
        // Only whether it is disabled; the hash itself never leaves the server.
        disabled: sql<number>`${loginAccounts.accountPassword} = ${DISABLED_PASSWORD}`,
      })
      .from(loginAccounts)
      .orderBy(sql`${loginAccounts.id} DESC`);

    // Get platform account links
    const links = await db
      .select({
        loginAccountId: accountLoginLinks.loginAccountId,
        platformAccountId: accountLoginLinks.platformAccountId,
      })
      .from(accountLoginLinks);

    // Get platform account names for linked accounts
    const platformAccountsList = await db
      .select({
        id: platformAccounts.id,
        username: platformAccounts.username,
      })
      .from(platformAccounts);
    const platformMap = new Map(platformAccountsList.map((a) => [a.id, a.username]));

    const linkMap = new Map<number, { platformAccountId: number; platformUsername: string }>();
    for (const l of links) {
      linkMap.set(l.loginAccountId, {
        platformAccountId: l.platformAccountId,
        platformUsername: platformMap.get(l.platformAccountId) || "unknown",
      });
    }

    // Enrich accounts
    const enriched = accounts.map((acct) => {
      const link = linkMap.get(acct.id);
      return {
        ...acct,
        disabled: Number(acct.disabled) === 1,
        linkedPlatformAccount: link || null,
      };
    });

    // Stats
    const totalAccounts = accounts.length;
    const lspxAccounts = accounts.filter((a) => a.sourceLoginserver === "eqemu").length;
    const localAccounts = accounts.filter((a) => a.sourceLoginserver === "local").length;
    const ownAccounts = accounts.filter((a) => a.sourceLoginserver === OWN_SOURCE).length;
    const linkedAccounts = linkMap.size;

    return NextResponse.json({
      accounts: enriched,
      stats: {
        totalAccounts,
        lspxAccounts,
        localAccounts,
        ownAccounts,
        linkedAccounts,
      },
    });
  } catch (error) {
    console.error("Admin loginserver accounts error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAdmin();
    if (!session) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await req.json();
    const { action, accountId } = body;

    if (!action || !accountId) {
      return NextResponse.json({ error: "Missing action or accountId" }, { status: 400 });
    }

    // Verify the account exists
    const [account] = await db
      .select({ id: loginAccounts.id, accountName: loginAccounts.accountName, sourceLoginserver: loginAccounts.sourceLoginserver })
      .from(loginAccounts)
      .where(eq(loginAccounts.id, accountId));

    if (!account) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }

    switch (action) {
      case "reset_password": {
        // Setting a player's game password is as good as owning the login,
        // so it takes the admin role and is written to the audit log.
        if ((await getCurrentAdminRole(session.accountId!)) !== "admin") {
          return NextResponse.json({ error: "Only an admin can reset a game password" }, { status: 403 });
        }
        // The master owns these passwords: set anywhere else, the next sync would undo it.
        if (!(await isPrimaryNode())) {
          return NextResponse.json({ error: "Reset game passwords on the main node" }, { status: 400 });
        }
        const { newPassword } = body;
        const passwordError = gameLoginPasswordError(newPassword, account.accountName);
        if (passwordError) {
          return NextResponse.json({ error: passwordError }, { status: 400 });
        }
        // A login that came from login.eqemulator.net keeps a password set
        // here only on login servers that know the rule. Until every one of
        // them does, an older one would put the upstream password back.
        // Written straight to the login's row, whatever its source. (The
        // loginserver's own update call only finds "local" accounts.)
        const hash = await createScryptHash(newPassword);
        // Asked as the last thing before the write, of the login servers as
        // they are now: a node counts only while its report is a few minutes
        // old at most (lib/managed-passwords.ts).
        if (!isOwnSource(account.sourceLoginserver)) {
          const readiness = await getSitePasswordReadiness({ fresh: true });
          if (!readiness.ready) {
            const outdated = readiness.waitingOn.filter((n) => !readiness.notHeardFrom.includes(n));
            const parts: string[] = [];
            if (outdated.length > 0) {
              parts.push(`${outdated.join(", ")} still ${outdated.length === 1 ? "runs" : "run"} a login server that would undo this password (update ${outdated.length === 1 ? "it" : "them"} first)`);
            }
            if (readiness.notHeardFrom.length > 0) {
              parts.push(`${readiness.notHeardFrom.join(", ")} ${readiness.notHeardFrom.length === 1 ? "has" : "have"} not reported in the last few minutes`);
            }
            return NextResponse.json(
              { error: `Not yet: ${parts.join("; ")}.`, code: "login_servers_not_ready" },
              { status: 409 }
            );
          }
        }
        const change = await setGameLoginPassword(account.id, account.accountName, hash);
        if (!change.changed) {
          // Gone, or switched off: a disabled login is never given a password again.
          return NextResponse.json({ error: "Account not found or disabled" }, { status: 404 });
        }
        await auditGameLogin("game_login_password_reset_by_admin", {
          loginAccountId: account.id,
          accountName: account.accountName,
          source: account.sourceLoginserver,
          by: session.accountId,
        });
        try {
          await broadcastPasswordChange(
            { id: account.id, accountName: account.accountName, source: account.sourceLoginserver },
            hash,
            true,
            change.rev
          );
        } catch (err) {
          console.error("[admin] password broadcast failed:", err);
        }
        return NextResponse.json({ success: true, message: `Password reset for ${account.accountName}.` });
      }

      case "delete": {
        // Removing a login takes a player's access away for good, so like a
        // password reset it takes the admin role, happens on the main node
        // and is written to the audit log.
        if ((await getCurrentAdminRole(session.accountId!)) !== "admin") {
          return NextResponse.json({ error: "Only an admin can remove a game login" }, { status: 403 });
        }
        if (!(await isPrimaryNode())) {
          return NextResponse.json({ error: "Remove game logins on the main node" }, { status: 400 });
        }

        // Don't allow deleting your own loginserver account
        const selfLinks = await db
          .select({ loginAccountId: accountLoginLinks.loginAccountId })
          .from(accountLoginLinks)
          .where(eq(accountLoginLinks.platformAccountId, session.accountId!));
        if (selfLinks.some((l) => l.loginAccountId === accountId)) {
          return NextResponse.json({ error: "Cannot delete your own linked loginserver account" }, { status: 400 });
        }

        // A login made here is disabled, never deleted: its row keeps the id
        // and the name out of use, so nobody else can be given them and find
        // the old player's characters on a world.
        if (isOwnSource(account.sourceLoginserver)) {
          if (!(await disableOwnGameLogin(account.id, account.accountName))) {
            return NextResponse.json({ error: "Account not found" }, { status: 404 });
          }
          await auditGameLogin("game_login_disabled_by_admin", {
            loginAccountId: account.id,
            accountName: account.accountName,
            by: session.accountId,
          });
          return NextResponse.json({
            success: true,
            message: `${account.accountName} is disabled. Its name and id stay reserved.`,
          });
        }

        // Remove platform link if exists
        await db
          .delete(accountLoginLinks)
          .where(eq(accountLoginLinks.loginAccountId, account.id));

        // Delete the loginserver account
        await db
          .delete(loginAccounts)
          .where(eq(loginAccounts.id, account.id));

        await auditGameLogin("game_login_deleted_by_admin", {
          loginAccountId: account.id,
          accountName: account.accountName,
          source: account.sourceLoginserver,
          by: session.accountId,
        });
        return NextResponse.json({ success: true, message: "Account deleted" });
      }

      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (error) {
    console.error("Admin loginserver accounts action error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
