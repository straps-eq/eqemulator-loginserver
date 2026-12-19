import { NextResponse } from "next/server";
import crypto from "crypto";
import { db } from "@/lib/db";
import { platformAccounts } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/session";
import { rateLimit } from "@/lib/rate-limit";
import { sendVerificationEmail } from "@/lib/email";
import { isPrimaryNode } from "@/lib/game-login-store";

/**
 * Sends the logged-in account a link that confirms its email address.
 *
 * An account made by signing in with Microsoft starts with an address nobody
 * has confirmed. Sign-in codes for server owners and admins are sent to that
 * address, so it has to be confirmed before the account can become either.
 */
export async function POST() {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    // Website accounts travel from the main node to the others, never back:
    // a link sent from another node would confirm nothing where it counts.
    if (!(await isPrimaryNode())) {
      return NextResponse.json(
        { error: "Email addresses are confirmed on the main site. Sign in at eqemulator.dev to confirm this one." },
        { status: 403 }
      );
    }

    const rl = await rateLimit(`confirm-email:${session.accountId}`, 3, 15 * 60 * 1000);
    if (!rl.ok) {
      return NextResponse.json({ error: "Too many attempts. Try again in 15 minutes." }, { status: 429 });
    }

    const accounts = await db
      .select({ id: platformAccounts.id, email: platformAccounts.email, emailVerified: platformAccounts.emailVerified })
      .from(platformAccounts)
      .where(eq(platformAccounts.id, session.accountId))
      .limit(1);
    if (accounts.length === 0) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    const account = accounts[0];

    if (account.emailVerified) {
      return NextResponse.json({ success: true, alreadyVerified: true });
    }
    if (!account.email) {
      return NextResponse.json({ error: "This account has no email address." }, { status: 400 });
    }

    const token = crypto.randomBytes(32).toString("hex");
    await db
      .update(platformAccounts)
      .set({
        verificationToken: token,
        verificationExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        updatedAt: new Date(),
      })
      .where(eq(platformAccounts.id, account.id));

    const sent = await sendVerificationEmail(account.email, token);
    if (!sent) {
      return NextResponse.json({ error: "The email could not be sent. Try again in a few minutes." }, { status: 502 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Confirm email error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
