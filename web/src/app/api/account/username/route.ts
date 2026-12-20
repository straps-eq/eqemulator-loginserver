import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getSession } from "@/lib/session";
import { db } from "@/lib/db";
import { platformAccounts } from "@/db/schema";
import { isDuplicateEntry } from "@/lib/db-errors";
import { auditGameLogin, isPrimaryNode } from "@/lib/game-login-store";
import { rateLimit } from "@/lib/rate-limit";
import { usernameError } from "@/lib/username";

/** Changes the name of the signed-in website account. Game logins are not touched. */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId || !session.accountName) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    // Website accounts travel from the main node to the others, never back:
    // a name changed on another node would be undone by the next sync.
    if (!(await isPrimaryNode())) {
      return NextResponse.json(
        { error: "Usernames are changed on the main site. Sign in at eqemulator.dev to change yours." },
        { status: 403 }
      );
    }

    const body = await request.json().catch(() => null) as { username?: unknown } | null;
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const problem = usernameError(username);
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 });
    }

    const previous = session.accountName;
    if (username === previous) {
      return NextResponse.json({ error: "That is already your username." }, { status: 400 });
    }

    // Counts tries at taken names too, so this cannot be used to list names.
    const rl = await rateLimit(`username:${session.accountId}`, 10, 24 * 60 * 60 * 1000);
    if (!rl.ok) {
      return NextResponse.json({ error: "Too many attempts. Try again tomorrow." }, { status: 429 });
    }

    // The unique key on username decides who gets a name, also between two
    // requests at the same moment. It compares without case.
    try {
      const [result] = await db
        .update(platformAccounts)
        .set({ username })
        .where(and(eq(platformAccounts.id, session.accountId), eq(platformAccounts.username, previous)));
      if (result.affectedRows === 0) {
        return NextResponse.json({ error: "Your account changed in the meantime. Reload the page." }, { status: 409 });
      }
    } catch (err) {
      if (isDuplicateEntry(err)) {
        return NextResponse.json({ error: "That username is taken." }, { status: 409 });
      }
      throw err;
    }

    // A session is good only while it carries the account's current name
    // (session-identity.ts): this one goes on, any other signs in again.
    session.accountName = username;
    await session.save();

    await auditGameLogin("username_changed", { accountId: session.accountId, from: previous, to: username });
    return NextResponse.json({ success: true, username });
  } catch (error) {
    console.error("Username change error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
