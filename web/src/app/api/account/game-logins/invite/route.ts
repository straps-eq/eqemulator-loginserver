import { NextRequest, NextResponse } from "next/server";
import { getClientIp } from "@/lib/client-ip";
import { getSession } from "@/lib/session";
import { rateLimit } from "@/lib/rate-limit";
import { normalizeInviteCode } from "@/lib/game-login";
import { auditGameLogin, isPrimaryNode, redeemInvite } from "@/lib/game-login-store";

/** Uses an invite code so this website account can create game logins. */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const ip = getClientIp(request);
    const [byAccount, byIp] = await Promise.all([
      rateLimit(`game-login-invite:acct:${session.accountId}`, 10, 15 * 60 * 1000),
      rateLimit(`game-login-invite:ip:${ip}`, 20, 15 * 60 * 1000),
    ]);
    if (!byAccount.ok || !byIp.ok) {
      return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    }

    if (!(await isPrimaryNode())) {
      return NextResponse.json(
        { error: "Invite codes are used on the main site. Sign in at eqemulator.dev." },
        { status: 403 }
      );
    }

    const body = await request.json().catch(() => null) as { code?: unknown } | null;
    const code = normalizeInviteCode(body?.code);
    if (!code) {
      return NextResponse.json({ error: "That invite code is not valid" }, { status: 400 });
    }

    const result = await redeemInvite(session.accountId, code);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }

    if (!result.alreadyHadAccess) {
      // The id, not the code: moderators can read this log, and a code with
      // seats left would still work.
      await auditGameLogin("game_login_invite_used", { platformAccountId: session.accountId, inviteId: result.inviteId ?? null, ip });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Redeem invite error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
