import { NextResponse } from "next/server";

/**
 * Email sign-up is closed. New accounts are made by signing in with Google,
 * Discord, Microsoft or Yahoo. Accounts that already have a password keep
 * logging in with it.
 */
export async function POST() {
  return NextResponse.json(
    { error: "Email sign-up is closed. Sign in with Google, Discord, Microsoft or Yahoo instead." },
    { status: 403 }
  );
}
