import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/admin-auth";
import { pool } from "@/lib/db";
import { MAX_LOGIN_LIMIT, generateInviteCode } from "@/lib/game-login";
import {
  SETTING_LIMIT,
  SETTING_PREFIX_HINT,
  SETTING_SIGNUP,
  auditGameLogin,
  getGameLoginSettings,
  getPasswordOrder,
  getUpstreamLogin,
  isPrimaryNode,
  recoverPasswordOrder,
  saveGameLoginSetting,
  setUpstreamLogin,
} from "@/lib/game-login-store";
import { getSitePasswordReadiness } from "@/lib/managed-passwords";

export const dynamic = "force-dynamic";

/** Sign-up settings for game logins, and the invite codes handed out so far. */
export async function GET() {
  try {
    const auth = await requireRole("admin");
    if (!auth) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const [settings, primary, upstreamLogin, sitePasswords, passwordOrder] = await Promise.all([
      getGameLoginSettings(),
      isPrimaryNode(),
      getUpstreamLogin(),
      getSitePasswordReadiness(),
      getPasswordOrder(),
    ]);
    const [invites] = await pool.execute(
      `SELECT i.id, i.code, i.note, i.max_uses, i.used_count, i.expires_at, i.revoked_at, i.created_at,
              pa.username AS created_by
         FROM game_login_invites i
         LEFT JOIN platform_accounts pa ON pa.id = i.created_by
        ORDER BY i.id DESC
        LIMIT 200`
    ) as unknown as [Array<Record<string, unknown>>];
    const [counts] = await pool.execute(
      `SELECT (SELECT COUNT(*) FROM game_login_access) AS access_count,
              (SELECT COUNT(*) FROM login_accounts WHERE source_loginserver = 'eqdev') AS own_count`
    ) as unknown as [Array<{ access_count: number; own_count: number }>];

    return NextResponse.json({
      settings,
      upstreamLogin,
      // May the site set a password on a login that came from login.eqemulator.net?
      sitePasswords,
      // Does any official node hold newer passwords than this one (this
      // node's database restored from a backup)?
      passwordOrder,
      isPrimaryNode: primary,
      maxLimit: MAX_LOGIN_LIMIT,
      accountsWithAccess: Number(counts[0]?.access_count ?? 0),
      ownLogins: Number(counts[0]?.own_count ?? 0),
      invites: invites.map((i) => ({
        id: i.id,
        code: i.code,
        note: i.note,
        maxUses: i.max_uses,
        usedCount: i.used_count,
        expiresAt: i.expires_at,
        revokedAt: i.revoked_at,
        createdAt: i.created_at,
        createdBy: i.created_by,
      })),
    });
  } catch (error) {
    console.error("Admin game logins error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireRole("admin");
    if (!auth) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const adminId = auth.session.accountId!;

    // Game logins are created on one node only, and the other nodes take the
    // upstream switch from it, so its settings are the ones that count.
    if (!(await isPrimaryNode())) {
      return NextResponse.json({ error: "Change these settings on the main node" }, { status: 400 });
    }

    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const action = body?.action;

    switch (action) {
      case "save_settings": {
        const signupMode = body?.signupMode;
        const limit = Number(body?.limit);
        if (signupMode !== "invite" && signupMode !== "open") {
          return NextResponse.json({ error: "Sign-up must be invite or open" }, { status: 400 });
        }
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOGIN_LIMIT) {
          return NextResponse.json({ error: `The limit must be 1 to ${MAX_LOGIN_LIMIT}` }, { status: 400 });
        }
        const prefixHint = body?.prefixHint === true;
        await saveGameLoginSetting(SETTING_SIGNUP, signupMode);
        await saveGameLoginSetting(SETTING_LIMIT, String(limit));
        await saveGameLoginSetting(SETTING_PREFIX_HINT, prefixHint ? "true" : "false");
        await auditGameLogin("game_login_settings_changed", { signupMode, limit, prefixHint, by: adminId });
        return NextResponse.json({ success: true, message: "Settings saved" });
      }

      case "set_upstream_login": {
        const value = body?.value;
        if (value !== "on" && value !== "off") {
          return NextResponse.json({ error: "The switch is on or off" }, { status: 400 });
        }
        // The loginserver reads the setting itself; other nodes get it with
        // the next heartbeat from this one.
        if (await setUpstreamLogin(value)) {
          await auditGameLogin("upstream_login_changed", { value, by: adminId });
        }
        return NextResponse.json({
          success: true,
          message: value === "off"
            ? "Off. The login server stops asking login.eqemulator.net within 15 seconds."
            : "On. The login server asks login.eqemulator.net again within 15 seconds.",
        });
      }

      case "recover_passwords": {
        // After this node's database was restored from a backup: its game
        // logins and passwords become the current ones on every node.
        if (body?.confirm !== true) {
          return NextResponse.json({ error: "Confirm that this node's passwords are the ones to keep" }, { status: 400 });
        }
        // Node ids, as this route named them when it refused.
        const goAheadWithout = Array.isArray(body?.goAheadWithout)
          ? (body.goAheadWithout as unknown[]).filter((n): n is number => typeof n === "number" && Number.isInteger(n))
          : [];
        const result = await recoverPasswordOrder({ goAheadWithout });
        if (!result.ok && result.error === "not_covered") {
          return NextResponse.json(
            {
              error: `Not done: ${result.notCovered.map((n) => n.name).join(", ")} has not sent a complete report in the last few minutes, so its newest passwords and login ids are not known. `
                + "Wait until it reports, or go ahead without it. If you go ahead, a login id it holds may be given out again here; "
                + "that shows up as an id conflict on that node and nothing is overwritten.",
              code: "nodes_not_reporting",
              notCovered: result.notCovered,
            },
            { status: 409 }
          );
        }
        if (!result.ok) {
          return NextResponse.json(
            {
              error: result.error === "busy"
                ? "A game login is being created right now. Try again in a moment."
                : result.error === "reports_unavailable"
                  ? "Not done: this database has no node reports yet (migration 018), so nothing is known about the other nodes."
                  : "The password numbers are used up on this node. This needs a look at the database.",
            },
            { status: result.error === "busy" || result.error === "reports_unavailable" ? 409 : 500 }
          );
        }
        await auditGameLogin("game_login_password_order_recovered", {
          number: result.floor,
          logins: result.logins,
          idMark: result.idMark,
          ignoredReports: result.ignored,
          notCovered: result.notCovered,
          by: adminId,
        });
        return NextResponse.json({
          success: true,
          message:
            `Done for ${result.logins} game logins. Each standby should take this node's copy at its next sync, usually within a minute; `
            + "this page shows what each one reports, and a login it cannot take (an id conflict) is named in its own log."
            + ` New game logins made on this site now start above id ${result.idMark}.`
            + (result.notCovered.length > 0 ? ` Not covered: ${result.notCovered.map((n) => `${n.name} (node ${n.id})`).join(", ")}. Press the button again once it reports.` : "")
            + (result.ignored.length > 0 ? ` The numbers ${result.ignored.join(", ")} reported were not believable and were left out.` : ""),
        });
      }

      case "create_invite": {
        const note = typeof body?.note === "string" ? body.note.trim().slice(0, 255) : "";
        const maxUses = Number(body?.maxUses ?? 1);
        const expiresInDays = Number(body?.expiresInDays ?? 0);
        if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) {
          return NextResponse.json({ error: "Uses must be 1 to 1000" }, { status: 400 });
        }
        if (!Number.isInteger(expiresInDays) || expiresInDays < 0 || expiresInDays > 365) {
          return NextResponse.json({ error: "Expiry must be 0 (never) to 365 days" }, { status: 400 });
        }
        // The code is random, so a clash is next to impossible: one retry covers it.
        for (let attempt = 0; attempt < 2; attempt++) {
          const code = generateInviteCode();
          try {
            const [created] = await pool.execute(
              `INSERT INTO game_login_invites (code, note, max_uses, expires_at, created_by, created_at)
               VALUES (?, ?, ?, IF(? > 0, DATE_ADD(NOW(), INTERVAL ? DAY), NULL), ?, NOW())`,
              [code, note, maxUses, expiresInDays, expiresInDays, adminId]
            ) as unknown as [{ insertId: number }];
            // The log names the invite by id. Moderators can read the log,
            // and the code itself is for admins only.
            await auditGameLogin("game_login_invite_created", { inviteId: created.insertId, maxUses, expiresInDays, by: adminId });
            return NextResponse.json({ success: true, code, message: `Invite code ${code} created` });
          } catch (err) {
            if ((err as { code?: string }).code !== "ER_DUP_ENTRY" || attempt === 1) throw err;
          }
        }
        return NextResponse.json({ error: "Could not create a code" }, { status: 500 });
      }

      case "revoke_invite": {
        const inviteId = Number(body?.inviteId);
        if (!Number.isInteger(inviteId) || inviteId <= 0) {
          return NextResponse.json({ error: "Missing inviteId" }, { status: 400 });
        }
        // Accounts that already used the code keep their access.
        await pool.execute(
          `UPDATE game_login_invites SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL`,
          [inviteId]
        );
        await auditGameLogin("game_login_invite_revoked", { inviteId, by: adminId });
        return NextResponse.json({ success: true, message: "Invite code revoked" });
      }

      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (error) {
    console.error("Admin game logins action error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
