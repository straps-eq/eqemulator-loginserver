import { NextRequest, NextResponse } from "next/server";
import { getClientIp } from "@/lib/client-ip";
import { getSession } from "@/lib/session";
import { rateLimit } from "@/lib/rate-limit";
import { createScryptHash } from "@/lib/scrypt-verify";
import { canSetPassword, gameLoginPasswordError, generateGamePassword } from "@/lib/game-login";
import { auditGameLogin, getOwnedLogin, isPrimaryNode, setGameLoginPassword } from "@/lib/game-login-store";
import { broadcastPasswordChange } from "@/lib/federation/client";

/**
 * Sets a new password on one of the caller's own game logins. Without a
 * password in the request, one is generated and returned once. Being signed
 * in to the website account that holds the login is the proof of ownership:
 * this is also how a forgotten game password is recovered.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const ip = getClientIp(request);
    const rl = await rateLimit(`game-login-password:${session.accountId}`, 10, 15 * 60 * 1000);
    if (!rl.ok) {
      return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    }

    const { id } = await params;
    const loginAccountId = Number(id);
    if (!Number.isInteger(loginAccountId) || loginAccountId <= 0) {
      return NextResponse.json({ error: "Game login not found" }, { status: 404 });
    }

    const login = await getOwnedLogin(session.accountId, loginAccountId);
    if (!login) {
      return NextResponse.json({ error: "Game login not found" }, { status: 404 });
    }

    if (!(await isPrimaryNode())) {
      return NextResponse.json(
        { error: "Game passwords are changed on the main site. Sign in at eqemulator.dev to change this one." },
        { status: 403 }
      );
    }
    if (!canSetPassword(login.sourceLoginserver)) {
      return NextResponse.json(
        { error: "This login's password is not managed here yet. It still changes where the login was made." },
        { status: 400 }
      );
    }

    const body = await request.json().catch(() => null) as { password?: unknown } | null;
    const generated = body?.password === undefined || body?.password === null || body?.password === "";
    const password = generated ? generateGamePassword() : body!.password;
    const passwordError = gameLoginPasswordError(password, login.accountName);
    if (passwordError) return NextResponse.json({ error: passwordError }, { status: 400 });

    const hash = await createScryptHash(password as string);
    if (!(await setGameLoginPassword(login.id, hash))) {
      return NextResponse.json({ error: "Game login not found" }, { status: 404 });
    }

    await auditGameLogin("game_login_password_set", {
      loginAccountId: login.id,
      accountName: login.accountName,
      platformAccountId: session.accountId,
      generated,
      ip,
    });

    // Tell the other login nodes now rather than at their next sync.
    try {
      await broadcastPasswordChange("login_accounts", login.id, hash, true);
    } catch (err) {
      console.error("[game-login] password broadcast failed:", err);
    }

    return NextResponse.json({
      success: true,
      accountName: login.accountName,
      // Shown once. Only the hash is stored.
      password: generated ? password : undefined,
    });
  } catch (error) {
    console.error("Set game login password error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
