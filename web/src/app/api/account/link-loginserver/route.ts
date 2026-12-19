import { NextRequest, NextResponse } from "next/server";
import { getClientIp } from "@/lib/client-ip";
import { getSession } from "@/lib/session";
import { db } from "@/lib/db";
import { loginAccounts, accountLoginLinks } from "@/db/schema";
import { eq } from "drizzle-orm";
import { verifyScryptHash, createScryptHash } from "@/lib/scrypt-verify";
import { validateCredentials, validateExternalCredentials } from "@/lib/loginserver-api";
import { rateLimit } from "@/lib/rate-limit";
import { DISABLED_PASSWORD, UPSTREAM_SOURCE, mayAskUpstream } from "@/lib/game-login";
import { isPrimaryNode, linkProvenLogin } from "@/lib/game-login-store";

/**
 * Links a game login the player already uses to their website account. The
 * player proves it is theirs with its name and password, and exactly the
 * login whose password was checked is the one that gets linked.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const ip = getClientIp(request);
    const rl = await rateLimit(`link:${ip}`, 15, 15 * 60 * 1000);
    if (!rl.ok) {
      return NextResponse.json(
        { error: "Too many attempts. Try again later." },
        { status: 429 }
      );
    }

    // Links travel from the main node to the others, never back. One made
    // anywhere else would exist on that node alone.
    if (!(await isPrimaryNode())) {
      return NextResponse.json(
        { error: "Game logins are linked on the main site. Sign in at eqemulator.dev to link this one." },
        { status: 403 }
      );
    }

    const body = await request.json().catch(() => null) as { username?: unknown; password?: unknown } | null;
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";

    if (!username || !password || username.length > 50 || password.length > 128) {
      return NextResponse.json(
        { error: "Enter the game login's username and password" },
        { status: 400 }
      );
    }

    // Find the loginserver account locally first
    const lsAccounts = await db
      .select()
      .from(loginAccounts)
      .where(eq(loginAccounts.accountName, username));

    // The login that gets linked, and the stored hash that stands for the
    // proof. Both come from the rows as they were read above, before any
    // password was checked, or from a row this request made itself. Nothing
    // is read again afterwards to stand in for it: the link below is made
    // only while the login still holds exactly this hash, so a password set
    // by someone else while this request was under way links nothing.
    type Matched = { id: number; accountName: string; sourceLoginserver: string | null; accountPassword: string };
    let matched: Matched | null = null;
    const sameName = (a: { accountName: string }) => a.accountName.toLowerCase() === username.toLowerCase();
    const sourceOf = (a: { sourceLoginserver: string | null }) => (a.sourceLoginserver ?? "").trim().toLowerCase() || "local";

    // Verify password against stored hash
    for (const acct of lsAccounts) {
      if (await verifyScryptHash(password, acct.accountPassword)) {
        matched = acct;
        break;
      }
    }

    // If not found locally, try the loginserver API (checks source_loginserver='local')
    if (!matched) {
      const localResult = await validateCredentials(username, password);
      const localId = Number(localResult.data?.data?.account_id);
      if (localResult.ok && Number.isInteger(localId) && localId > 0) {
        // The API checked one "local" account and says which: that one is
        // linked, not another login that shares its name, and as it was
        // read before the check.
        const checked = lsAccounts.find((a) => a.id === localId && sourceOf(a) === "local" && sameName(a));
        if (checked) matched = checked;
      }
    }

    // If still not found, try external/LSPX upstream (login.eqemulator.net)
    // This simulates what the EQ client does — authenticates via the upstream
    // loginserver. If valid, we cache the account locally.
    //
    // Not for a login whose password was set on this site: that password is
    // the only one it has here, and the one the upstream still accepts proves
    // nothing about who holds the login now. And not for a name that is only
    // one of our own logins: a mistyped password for it is not sent anywhere.
    // (The login server applies the first rule again itself.)
    const askUpstream = mayAskUpstream(
      lsAccounts.map((a) => ({ source: a.sourceLoginserver, managed: a.passwordManaged === 1 }))
    );
    if (!matched && askUpstream) {
      const extResult = await validateExternalCredentials(username, password);
      const upstreamId = Number(extResult.data?.data?.account_id);
      if (extResult.ok && Number.isInteger(upstreamId) && upstreamId > 0) {
        const saved = lsAccounts.find((a) => sourceOf(a) === UPSTREAM_SOURCE) ?? null;
        if (saved) {
          // The login is saved here already. It is the one the upstream
          // means only under the same id, and it is linked as it was read
          // before the upstream was asked. (One with a password set on this
          // site never gets here: mayAskUpstream.)
          if (saved.id === upstreamId && saved.passwordManaged !== 1) matched = saved;
        } else {
          // Not saved yet: save it with a scrypt hash of the password that
          // was just checked. The row is this request's own, so its hash is
          // known without reading it back.
          const hash = await createScryptHash(password);
          try {
            await db.insert(loginAccounts).values({
              id: upstreamId,
              accountName: username,
              accountPassword: hash,
              accountEmail: "",
              sourceLoginserver: UPSTREAM_SOURCE,
              lastIpAddress: "",
              lastLoginDate: new Date(),
              createdAt: new Date(),
              updatedAt: new Date(),
            });
            matched = { id: upstreamId, accountName: username, sourceLoginserver: UPSTREAM_SOURCE, accountPassword: hash };
          } catch (insertErr: unknown) {
            const msg = insertErr instanceof Error ? insertErr.message : "";
            if (!msg.includes("Duplicate")) throw insertErr;
            // The row appeared while this request was under way (the login
            // server or the sync saved it), or the id is held by a different
            // login. The first is safe to try again, when the row is read
            // before the check; the second is nothing that can be linked.
            const now = await db.select().from(loginAccounts).where(eq(loginAccounts.id, upstreamId)).limit(1);
            if (now.length > 0 && sourceOf(now[0]) === UPSTREAM_SOURCE && sameName(now[0])) {
              return NextResponse.json(
                { error: "This game login changed while it was being linked. Try again." },
                { status: 409 }
              );
            }
            console.warn(`[link] upstream id ${upstreamId} for "${username}" is held by another login here; nothing linked`);
          }
        }
      }
    }

    if (!matched || matched.accountPassword === DISABLED_PASSWORD) {
      return NextResponse.json(
        { error: "Invalid username or password" },
        { status: 401 }
      );
    }

    // Check if already linked to someone
    const existingLink = await db
      .select()
      .from(accountLoginLinks)
      .where(eq(accountLoginLinks.loginAccountId, matched.id));

    if (existingLink.length > 0) {
      if (existingLink[0].platformAccountId === session.accountId) {
        return NextResponse.json(
          { error: "This game login is already linked to your account" },
          { status: 400 }
        );
      }
      return NextResponse.json(
        { error: "This game login is already linked to another EQEmulator.dev account" },
        { status: 400 }
      );
    }

    // Create the link (do NOT change source_loginserver — world servers use it as part of player identity).
    // The password was checked just now, which is recorded with the link, and
    // the link is made only while the login still holds the password that
    // was checked.
    const linked = await linkProvenLogin(
      session.accountId,
      { id: matched.id, accountName: matched.accountName },
      matched.accountPassword
    );
    if (linked === "taken") {
      return NextResponse.json(
        { error: "This game login is already linked to an EQEmulator.dev account" },
        { status: 400 }
      );
    }
    if (linked === "changed") {
      return NextResponse.json(
        { error: "This game login changed while it was being linked. Try again." },
        { status: 409 }
      );
    }

    return NextResponse.json({
      success: true,
      loginAccountId: matched.id,
      loginAccountName: matched.accountName,
      converted: matched.sourceLoginserver !== "local",
    });
  } catch (error) {
    console.error("Link loginserver error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
