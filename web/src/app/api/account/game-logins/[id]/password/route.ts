import { NextRequest, NextResponse } from "next/server";
import { getClientIp } from "@/lib/client-ip";
import { getSession } from "@/lib/session";
import { rateLimit } from "@/lib/rate-limit";
import { createScryptHash, verifyScryptHash } from "@/lib/scrypt-verify";
import { gameLoginPasswordError, generateGamePassword, isOwnSource } from "@/lib/game-login";
import {
  auditGameLogin,
  getOwnedLogin,
  getOwnedLoginHash,
  isPrimaryNode,
  setOwnedGameLoginPassword,
} from "@/lib/game-login-store";
import { getSitePasswordReadiness } from "@/lib/managed-passwords";
import { broadcastPasswordChange } from "@/lib/federation/client";

/**
 * Sets a new password on one of the caller's own game logins. Without a
 * password in the request, one is generated and returned once. Being signed
 * in to the website account that holds the login is the proof of ownership:
 * this is also how a forgotten game password is recovered.
 *
 * One exception. A link made before the site recorded how it was proved
 * (account_login_links.proven_at is NULL) came from looser rules, so the
 * login's current password is asked for once. The check and the change are
 * one step: the new password is written only while the login still holds the
 * password that was just checked. After that the link is as good as any other.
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

    // Each request runs scrypt and tells the other nodes, so both the account
    // and the address are limited.
    const ip = getClientIp(request);
    const [byAccount, byIp] = await Promise.all([
      rateLimit(`game-login-password:${session.accountId}`, 10, 15 * 60 * 1000),
      rateLimit(`game-login-password:ip:${ip}`, 30, 15 * 60 * 1000),
    ]);
    if (!byAccount.ok || !byIp.ok) {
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

    const body = await request.json().catch(() => null) as { password?: unknown; currentPassword?: unknown } | null;

    // The new password is looked at first. Nothing about the login changes,
    // not even the record that its owner proved it, on a request whose new
    // password would be refused anyway.
    const generated = body?.password === undefined || body?.password === null || body?.password === "";
    const password = generated ? generateGamePassword() : body!.password;
    const passwordError = gameLoginPasswordError(password, login.accountName);
    if (passwordError) return NextResponse.json({ error: passwordError }, { status: 400 });

    // A login that came from login.eqemulator.net gets a password of its own
    // here only when every login server will keep it (lib/managed-passwords.ts).
    // Asked here so a request that cannot go through is refused before any
    // password is checked, and once more right before the write below.
    const needsReadyServers = !isOwnSource(login.sourceLoginserver);
    const notReady = async (fresh: boolean): Promise<NextResponse | null> => {
      const readiness = await getSitePasswordReadiness({ fresh });
      if (readiness.ready) return null;
      console.warn(`[game-login] password for login ${login.id} not set, waiting on: ${readiness.waitingOn.join(", ")}`);
      return NextResponse.json(
        {
          error: "A password can't be set for this login just yet: the login servers are being updated. Try again in a little while.",
          code: "login_servers_not_ready",
        },
        { status: 409 }
      );
    };
    if (needsReadyServers) {
      const refused = await notReady(false);
      if (refused) return refused;
    }

    // The hash the current password is checked against, when the link has
    // not been proved on this site before. The change below is made only if
    // the login still holds exactly this hash.
    let provenHash: string | null = null;
    if (!login.proven) {
      const current = body?.currentPassword;
      if (typeof current !== "string" || current.length === 0) {
        return NextResponse.json(
          { error: "Enter this game login's current password first.", needsCurrentPassword: true },
          { status: 400 }
        );
      }
      const stored = await getOwnedLoginHash(session.accountId, login);
      if (stored === null) {
        return NextResponse.json({ error: "Game login not found" }, { status: 404 });
      }
      if (!stored.startsWith("$7$")) {
        // An old-style hash, or none at all, which the site cannot check.
        // The login server stores a current one the next time the login is
        // used in the game.
        return NextResponse.json(
          { error: "Log in to the game once with this login, then try again.", needsCurrentPassword: true },
          { status: 400 }
        );
      }
      if (!(await verifyScryptHash(current, stored))) {
        await auditGameLogin("game_login_proof_failed", {
          loginAccountId: login.id,
          platformAccountId: session.accountId,
          ip,
        });
        return NextResponse.json(
          { error: "That is not this game login's current password.", needsCurrentPassword: true },
          { status: 403 }
        );
      }
      provenHash = stored;
    }

    const hash = await createScryptHash(password as string);
    // The login servers are asked again, now: checking and hashing took a
    // moment, and the answer has to be the one of this write, not an earlier
    // request's.
    if (needsReadyServers) {
      const refused = await notReady(true);
      if (refused) return refused;
    }
    const change = await setOwnedGameLoginPassword(session.accountId, login, hash, provenHash);
    if (!change.changed) {
      // The login was unlinked, switched off or given another password
      // while this request was under way.
      return NextResponse.json(
        { error: "This game login changed while its password was being set. Reload the page and try again." },
        { status: 409 }
      );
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
      await broadcastPasswordChange(
        { id: login.id, accountName: login.accountName, source: login.sourceLoginserver },
        hash,
        true,
        change.rev
      );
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
