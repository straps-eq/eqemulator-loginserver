import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { isValidProvider } from "@/lib/oauth";
import { detachProvider } from "@/lib/provider-links";

// Unlink a provider
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.accountId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { provider } = await params;
  if (!isValidProvider(provider)) {
    return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
  }

  // Another provider has to stay connected: every identity of this one goes
  // at once, so counting rows would let the last way in be removed. Decided
  // under a lock on the account (lib/provider-links.ts).
  const result = await detachProvider(session.accountId, provider);
  if (result === "only_method") {
    return NextResponse.json(
      { error: "Cannot unlink your only sign-in method" },
      { status: 400 }
    );
  }
  if (result === "not_linked" || result === "no_account") {
    return NextResponse.json({ error: "That sign-in method is not connected" }, { status: 404 });
  }

  return NextResponse.json({ success: true });
}
