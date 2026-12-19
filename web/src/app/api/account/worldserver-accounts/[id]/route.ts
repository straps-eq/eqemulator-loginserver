import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { db, pool } from "@/lib/db";
import {
  loginServerAdmins,
  worldServerAdminLinks,
  serverProfiles,
} from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { createScryptHash } from "@/lib/scrypt-verify";
import { appendChangelog } from "@/lib/federation/changelog";
import { encryptString } from "@/lib/federation/crypto";
import { isPrimaryNode, WORLD_ACCOUNTS_ON_MASTER } from "@/lib/game-login-store";
import { PROFILE_CHANGED_MESSAGE, ProfileHeldByOther, ProfileKeptElsewhere, ProfileNotAsShown, ownWorldIdsForAdmin, readExpectedProfileId, writeProfileForAdmin } from "@/lib/server-profile-store";
import { profileKeptElsewhereMessage } from "@/lib/world-origin";

// Verify the caller owns this admin account
async function verifyOwnership(adminId: number, platformAccountId: number) {
  const links = await db
    .select()
    .from(worldServerAdminLinks)
    .where(
      and(
        eq(worldServerAdminLinks.loginServerAdminId, adminId),
        eq(worldServerAdminLinks.platformAccountId, platformAccountId)
      )
    );
  return links.length > 0 ? links[0] : null;
}

// PUT — update password or server profile
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { id } = await params;
    const adminId = parseInt(id, 10);
    if (isNaN(adminId)) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    }

    const link = await verifyOwnership(adminId, session.accountId);
    if (!link) {
      return NextResponse.json({ error: "Not authorized" }, { status: 403 });
    }

    const body = await request.json();

    // Password reset
    if (body.action === "reset_password") {
      // A copy of the master's account, changed here, would get the old
      // password back from the master. This node's own account (made here
      // before world server accounts were master-only) is never written by
      // the master's sync, so its operator can still change it here.
      if (!(await isPrimaryNode())) {
        const [own] = await db
          .select({ source: loginServerAdmins.federationSourceNodeId })
          .from(loginServerAdmins)
          .where(eq(loginServerAdmins.id, adminId))
          .limit(1);
        if (!own || Number(own.source ?? 0) > 0) {
          return NextResponse.json({ error: WORLD_ACCOUNTS_ON_MASTER, code: "not_primary" }, { status: 409 });
        }
      }
      const { password } = body;
      if (!password || password.length < 8) {
        return NextResponse.json(
          { error: "Password must be at least 8 characters" },
          { status: 400 }
        );
      }

      const hashedPassword = await createScryptHash(password);

      // Update hash in login_server_admins (for loginserver auth)
      await db
        .update(loginServerAdmins)
        .set({ accountPassword: hashedPassword })
        .where(eq(loginServerAdmins.id, adminId));

      // Update encrypted password in link table (for operator retrieval)
      const encryptedPassword = await encryptString(password);
      await db
        .update(worldServerAdminLinks)
        .set({ accountPassword: encryptedPassword })
        .where(eq(worldServerAdminLinks.loginServerAdminId, adminId));

      await appendChangelog("login_server_admins", adminId, "update", {
        id: adminId,
        account_password: hashedPassword,
      });

      return NextResponse.json({ success: true });
    }

    // Update server profile
    if (body.action === "update_profile") {
      const { description, websiteUrl, discordUrl, expansionEra } = body;


      // The profile row of this world server account, made when there is
      // none. Before the world has connected once it has no world to
      // belong to yet and waits under the account (server-profile-store.ts).
      // The page sends the id of the profile it showed; a save that would
      // now go to another row is refused, so one profile's fields are never
      // written into another.
      const expected = readExpectedProfileId(body.expectedProfileId);
      if (expected === undefined) {
        return NextResponse.json({ error: PROFILE_CHANGED_MESSAGE, code: "profile_changed" }, { status: 409 });
      }
      // Found, checked and written in one transaction
      // (writeProfileForAdmin): a sync that moves the row in between, to
      // another world or another account, makes the save a 409 and writes
      // nothing.
      let row;
      try {
        row = await writeProfileForAdmin(adminId, expected, {
          description: description || null,
          website_url: websiteUrl || null,
          discord_url: discordUrl || null,
          expansion_era: expansionEra || null,
        });
      } catch (err) {
        if (err instanceof ProfileNotAsShown) {
          return NextResponse.json({ error: PROFILE_CHANGED_MESSAGE, code: "profile_changed" }, { status: 409 });
        }
        // The world was registered on another node: its profile follows
        // that node's copy, and a change saved here would be replaced.
        if (err instanceof ProfileKeptElsewhere) {
          return NextResponse.json({ error: profileKeptElsewhereMessage(err.world), code: "profile_elsewhere" }, { status: 409 });
        }
        if (!(err instanceof ProfileHeldByOther)) throw err;
        console.warn(`[profile] world server account ${adminId}: ${err.message}`);
        return NextResponse.json(
          { error: "This world's profile is kept under a different world server account, so it was not changed. Ask an admin to look at it." },
          { status: 409 }
        );
      }

      await appendChangelog("server_profiles", row.id, row.created ? "insert" : "update", {
        id: row.id,
        ...(row.created ? { world_server_id: row.worldServerId ?? 0, login_server_admin_id: adminId } : {}),
        description: description || null,
        website_url: websiteUrl || null,
        discord_url: discordUrl || null,
        expansion_era: expansionEra || null,
      });

      return NextResponse.json({ success: true, profileId: row.id });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (error) {
    console.error("Worldserver account update error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

// DELETE — remove a world server admin account
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { id } = await params;
    const adminId = parseInt(id, 10);
    if (isNaN(adminId)) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    }

    const link = await verifyOwnership(adminId, session.accountId);
    if (!link) {
      return NextResponse.json({ error: "Not authorized" }, { status: 403 });
    }

    // Deleted here, the account would come back with the master's next sync.
    if (!(await isPrimaryNode())) {
      return NextResponse.json({ error: WORLD_ACCOUNTS_ON_MASTER, code: "not_primary" }, { status: 409 });
    }

    // A world keeps its owner when it reconnects (loginserver patch
    // world_owner.py), and a world with an owner is refused to any other
    // world server account. Deleting the account a world belongs to would
    // leave that world refused to every account, so an account that still
    // owns a world registered here is kept; an admin moves the world first.
    const owned = await ownWorldIdsForAdmin(adminId);
    if (owned.length > 0) {
      const [names] = await pool.execute(
        `SELECT short_name FROM login_world_servers WHERE id IN (${owned.map(() => "?").join(",")}) ORDER BY short_name LIMIT 5`,
        owned
      ) as unknown as [Array<{ short_name: string }>];
      const list = names.map((n) => `"${n.short_name}"`).join(", ");
      return NextResponse.json(
        {
          error: `This account still owns ${owned.length === 1 ? "a world" : `${owned.length} worlds`} (${list}${owned.length > names.length ? ", ..." : ""}), `
            + `so it was not deleted. A world keeps the account it was registered with. You can reset this account's password instead, `
            + `or ask an admin to move the world to another account first.`,
          code: "owns_worlds",
        },
        { status: 409 }
      );
    }

    // Delete profile, link, then admin account
    const profiles = await db.select({ id: serverProfiles.id }).from(serverProfiles).where(eq(serverProfiles.loginServerAdminId, adminId));
    await db.delete(serverProfiles).where(eq(serverProfiles.loginServerAdminId, adminId));
    await db.delete(worldServerAdminLinks).where(eq(worldServerAdminLinks.loginServerAdminId, adminId));
    await db.delete(loginServerAdmins).where(eq(loginServerAdmins.id, adminId));

    // Changelog: local deletes only (not propagated per origin authority)
    for (const p of profiles) {
      await appendChangelog("server_profiles", p.id, "delete", { id: p.id });
    }
    await appendChangelog("login_server_admins", adminId, "delete", { id: adminId });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Worldserver account delete error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
