import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { pool } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { isPrimaryNode } from "@/lib/game-login-store";
import { normalizeUsername, usernameProblem, usernameProblemText } from "@/lib/username";

const LOCK = "eqemu_platform_username";

// POST { username } — change the signed-in person's site username.
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.accountId || !session.accountName) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  // Website accounts flow master -> peers (sync.ts), so a name changed on a
  // standby would be put back by the next sync.
  if (!(await isPrimaryNode())) {
    return NextResponse.json(
      { error: "Usernames are changed on the main EQEmulator.dev site. This node copies them from there.", code: "not_primary" },
      { status: 409 }
    );
  }

  const rl = await rateLimit(`username:${session.accountId}`, 3, 24 * 60 * 60 * 1000);
  if (!rl.ok) {
    return NextResponse.json({ error: "You can change your username 3 times a day. Try again tomorrow." }, { status: 429 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  const username = normalizeUsername((body as { username?: unknown })?.username);
  const problem = usernameProblem(username);
  if (problem) return NextResponse.json({ error: usernameProblemText(problem), code: problem }, { status: 400 });
  if (username === session.accountName) return NextResponse.json({ success: true, username });

  const conn = await pool.getConnection();
  let locked = false;
  try {
    // No unique key on username (older rows may share one), so a named lock
    // keeps two people from taking the same new name at once.
    const [lk] = await conn.query(`SELECT GET_LOCK(?, 5) AS l`, [LOCK]) as unknown as [Array<{ l: number | null }>];
    locked = Number(lk[0]?.l) === 1;
    if (!locked) return NextResponse.json({ error: "Busy, try again in a moment." }, { status: 503 });

    const [taken] = await conn.execute(
      `SELECT id FROM platform_accounts WHERE LOWER(username) = LOWER(?) AND id <> ? LIMIT 1`,
      [username, session.accountId]
    ) as unknown as [Array<{ id: number }>];
    if (taken.length > 0) {
      return NextResponse.json({ error: "That username is taken.", code: "taken" }, { status: 409 });
    }

    // Only while the row still carries the name this session was issued for.
    const [res] = await conn.execute(
      `UPDATE platform_accounts SET username = ? WHERE id = ? AND username = ?`,
      [username, session.accountId, session.accountName]
    ) as unknown as [{ affectedRows: number }];
    if (res.affectedRows !== 1) {
      return NextResponse.json({ error: "Your account changed elsewhere. Reload the page and sign in again." }, { status: 409 });
    }
  } catch (err) {
    console.error("[account/username] change failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  } finally {
    if (locked) await conn.query(`SELECT RELEASE_LOCK(?)`, [LOCK]).catch(() => {});
    conn.release();
  }

  console.log(`[account/username] platform account ${session.accountId} renamed "${session.accountName}" -> "${username}"`);
  // This browser stays signed in under the new name; others are signed out
  // by the identity check in session.ts.
  session.accountName = username;
  await session.save();
  return NextResponse.json({ success: true, username });
}
