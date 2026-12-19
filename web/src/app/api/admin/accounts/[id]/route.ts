import { NextRequest, NextResponse } from "next/server";
import { requireRole, getCurrentAdminRole } from "@/lib/admin-auth";
import { roleChangeError } from "@/lib/admin-role";
import { db } from "@/lib/db";
import {
  platformAccounts,
  platformAdmins,
} from "@/db/schema";
import { eq } from "drizzle-orm";
import { removeIdentityAsAdmin } from "@/lib/provider-links";
import { deleteWebsiteAccount } from "@/lib/account-deletion";

// PUT — admin actions on an account
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireRole("moderator");
    if (!auth) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const { id } = await params;
    const accountId = parseInt(id, 10);
    if (isNaN(accountId)) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    }

    const body = await request.json();

    if (body.action === "verify_email") {
      await db
        .update(platformAccounts)
        .set({ emailVerified: 1, verificationToken: null })
        .where(eq(platformAccounts.id, accountId));
      return NextResponse.json({ success: true });
    }

    if (body.action === "unverify_email") {
      await db
        .update(platformAccounts)
        .set({ emailVerified: 0 })
        .where(eq(platformAccounts.id, accountId));
      return NextResponse.json({ success: true });
    }

    if (body.action === "set_role") {
      const { role } = body;
      if (role !== null && role !== "admin" && role !== "moderator") {
        return NextResponse.json({ error: "Invalid role" }, { status: 400 });
      }
      const denied = roleChangeError(
        auth.session.accountId!, auth.role, accountId, await getCurrentAdminRole(accountId), role
      );
      if (denied) {
        return NextResponse.json({ error: denied }, { status: 403 });
      }
      if (role === null) {
        // Remove admin
        await db.delete(platformAdmins).where(eq(platformAdmins.loginAccountId, accountId));
        return NextResponse.json({ success: true });
      }
      // Admins and moderators get a code by email every time they sign in,
      // so the address has to be a confirmed one first.
      const target = await db
        .select({ emailVerified: platformAccounts.emailVerified })
        .from(platformAccounts)
        .where(eq(platformAccounts.id, accountId))
        .limit(1);
      if (target.length === 0) {
        return NextResponse.json({ error: "Account not found" }, { status: 404 });
      }
      if (!target[0].emailVerified) {
        return NextResponse.json(
          { error: "This account's email address is not confirmed. Confirm it first, so the sign-in codes can reach it." },
          { status: 400 }
        );
      }
      const existing = await db
        .select()
        .from(platformAdmins)
        .where(eq(platformAdmins.loginAccountId, accountId));
      if (existing.length > 0) {
        await db
          .update(platformAdmins)
          .set({ role })
          .where(eq(platformAdmins.loginAccountId, accountId));
      } else {
        await db.insert(platformAdmins).values({
          loginAccountId: accountId,
          role,
          createdAt: new Date(),
        });
      }
      return NextResponse.json({ success: true });
    }

    if (body.action === "delete_oauth_link") {
      const linkId = body.linkId;
      if (!linkId || typeof linkId !== "number") {
        return NextResponse.json({ error: "Invalid link ID" }, { status: 400 });
      }
      // A moderator may not change an admin's account here, as with roles
      // and deleting.
      if (auth.role !== "admin" && (await getCurrentAdminRole(accountId)) === "admin") {
        return NextResponse.json({ error: "Only admins can change an admin's sign-in methods" }, { status: 403 });
      }
      // Under the same lock as the player's own connect and disconnect
      // (lib/provider-links.ts).
      const removed = await removeIdentityAsAdmin(accountId, linkId);
      if (removed.result !== "removed") {
        return NextResponse.json({ error: "That sign-in method is not connected to this account" }, { status: 404 });
      }
      return NextResponse.json({ success: true, identitiesLeft: removed.identitiesLeft });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (error) {
    console.error("Admin account update error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

// DELETE — delete a platform account
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireRole("moderator");
    if (!auth) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const { id } = await params;
    const accountId = parseInt(id, 10);
    if (isNaN(accountId)) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    }

    // Don't allow self-deletion
    if (accountId === auth.session.accountId) {
      return NextResponse.json(
        { error: "Cannot delete your own account" },
        { status: 400 }
      );
    }

    // Deleting an account removes its admin role, so an admin's account can
    // only be deleted by an admin.
    if (auth.role !== "admin" && (await getCurrentAdminRole(accountId)) === "admin") {
      return NextResponse.json({ error: "Only admins can delete an admin's account" }, { status: 403 });
    }

    // Its admin role and game login links go with it. Refused while it
    // still manages a world server account: that link is the operator's
    // only way to reach the account and its worlds on the site
    // (lib/account-deletion.ts). The world server accounts are never
    // deleted here.
    const result = await deleteWebsiteAccount(accountId);
    if (!result.ok) {
      const names = result.accounts.length > 0 ? ` (${result.accounts.join(", ")}${result.count > result.accounts.length ? ", ..." : ""})` : "";
      return NextResponse.json(
        {
          error: `This account manages ${result.count === 1 ? "a world server account" : `${result.count} world server accounts`}${names}, so it was not deleted. `
            + `Move that link to the operator's other website account first (docs/game-logins.md, "Deleting accounts").`,
          code: "manages_world_accounts",
        },
        { status: 409 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Admin account delete error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
