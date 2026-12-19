import { NextRequest, NextResponse } from "next/server";
import { getClientIp } from "@/lib/client-ip";
import { getSession } from "@/lib/session";
import { pool } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { createScryptHash } from "@/lib/scrypt-verify";
import {
  NAME_MIN,
  OWN_SOURCE,
  PASSWORD_MAX,
  PASSWORD_MIN,
  CreateBlock,
  gameLoginNameError,
  gameLoginPasswordError,
  generateGamePassword,
  nameMaxFor,
} from "@/lib/game-login";
import { auditGameLogin, createGameLogin, getCreateStatus } from "@/lib/game-login-store";

export const dynamic = "force-dynamic";

const BLOCK_MESSAGE: Record<CreateBlock, string> = {
  not_primary: "Game logins are created on the main site. Sign in at eqemulator.dev to make one.",
  invite_required: "Creating a game login needs an invite code for now.",
  limit_reached: "You have reached the number of game logins one account can hold.",
  paused: "New game logins are paused for maintenance. Try again later.",
  starting: "New game logins open again in a minute or two, once the site has heard from the other login servers.",
};

/** The game logins linked to this website account, and whether it may create another. */
export async function GET() {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const [rows] = await pool.execute(
      `SELECT la.id, la.account_name, la.source_loginserver, la.last_login_date, la.created_at, l.linked_at, l.proven_at
         FROM account_login_links l
         JOIN login_accounts la ON la.id = l.login_account_id
        WHERE l.platform_account_id = ?
        ORDER BY la.account_name`,
      [session.accountId]
    ) as unknown as [Array<{
      id: number; account_name: string; source_loginserver: string | null;
      last_login_date: Date | null; created_at: Date | null; linked_at: Date | null; proven_at: Date | null;
    }>];

    const status = await getCreateStatus(session.accountId);
    const { prefixHint } = status.settings;

    return NextResponse.json({
      logins: rows.map((r) => ({
        id: r.id,
        accountName: r.account_name,
        source: r.source_loginserver || "local",
        // What to type in the game. Our own logins need the prefix until the
        // loginserver looks plain names up in our accounts too.
        loginAs: prefixHint && r.source_loginserver === OWN_SOURCE ? `${OWN_SOURCE}:${r.account_name}` : r.account_name,
        canSetPassword: status.isPrimaryNode,
        // A link from before the site recorded proof: the current password
        // is asked for once before a new one can be set.
        needsCurrentPassword: r.proven_at === null,
        createdHere: r.source_loginserver === OWN_SOURCE,
        lastLoginDate: r.last_login_date,
        createdAt: r.created_at,
        linkedAt: r.linked_at,
      })),
      create: {
        allowed: status.block === null,
        block: status.block,
        message: status.block ? BLOCK_MESSAGE[status.block] : null,
        count: status.loginCount,
        limit: status.settings.limit,
      },
      rules: { nameMin: NAME_MIN, nameMax: nameMaxFor(prefixHint), passwordMin: PASSWORD_MIN, passwordMax: PASSWORD_MAX },
    });
  } catch (error) {
    console.error("List game logins error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** Creates a game login. Without a password in the request, one is generated and returned once. */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const ip = getClientIp(request);
    const [byAccount, byIp] = await Promise.all([
      rateLimit(`game-login-create:acct:${session.accountId}`, 10, 60 * 60 * 1000),
      rateLimit(`game-login-create:ip:${ip}`, 20, 60 * 60 * 1000),
    ]);
    if (!byAccount.ok || !byIp.ok) {
      return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    }

    const body = await request.json().catch(() => null) as { name?: unknown; password?: unknown } | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";

    const status = await getCreateStatus(session.accountId);

    const nameError = gameLoginNameError(name, status.settings.prefixHint);
    if (nameError) return NextResponse.json({ error: nameError }, { status: 400 });

    const generated = body?.password === undefined || body?.password === null || body?.password === "";
    const password = generated ? generateGamePassword() : body!.password;
    const passwordError = gameLoginPasswordError(password, name);
    if (passwordError) return NextResponse.json({ error: passwordError }, { status: 400 });

    if (status.block) {
      // A hold is temporary (503); the others are about this account (403).
      const held = status.block === "paused" || status.block === "starting";
      return NextResponse.json({ error: BLOCK_MESSAGE[status.block], block: status.block }, { status: held ? 503 : 403 });
    }

    const hash = await createScryptHash(password as string);
    const result = await createGameLogin({
      platformAccountId: session.accountId,
      name,
      passwordHash: hash,
      limit: status.settings.limit,
    });

    if (!result.ok) {
      if (result.error === "name_taken") {
        return NextResponse.json({ error: "That name is already in use. Try another one." }, { status: 409 });
      }
      if (result.error === "limit_reached") {
        return NextResponse.json({ error: BLOCK_MESSAGE.limit_reached, block: "limit_reached" }, { status: 403 });
      }
      if (result.error === "paused" || result.error === "starting") {
        return NextResponse.json({ error: BLOCK_MESSAGE[result.error], block: result.error }, { status: 503 });
      }
      if (result.error === "out_of_ids") {
        return NextResponse.json({ error: "New game logins cannot be made right now. The problem has been logged for the site admin." }, { status: 503 });
      }
      return NextResponse.json({ error: "The server is busy. Try again in a moment." }, { status: 503 });
    }

    await auditGameLogin("game_login_created", {
      loginAccountId: result.id,
      accountName: name,
      platformAccountId: session.accountId,
      ip,
    });

    return NextResponse.json({
      success: true,
      id: result.id,
      accountName: name,
      loginAs: status.settings.prefixHint ? `${OWN_SOURCE}:${name}` : name,
      // Shown once. Only the hash is stored.
      password: generated ? password : undefined,
    });
  } catch (error) {
    console.error("Create game login error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
