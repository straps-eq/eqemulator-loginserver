import { NextRequest, NextResponse } from "next/server";
import * as arctic from "arctic";
import {
  google,
  discord,
  isValidProvider,
  isProviderConfigured,
  isOidcProvider,
  oidcClient,
  storeOAuthState,
} from "@/lib/oauth";
import { OIDC_PROVIDERS, buildAuthorizeUrl, createCodeVerifier, createState } from "@/lib/oidc";
import { intentFor } from "@/lib/sign-in-rules";
import { getSession } from "@/lib/session";

const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_SITE_URL || "https://eqemulator.dev";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;

  if (!isValidProvider(provider)) {
    return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
  }
  if (!isProviderConfigured(provider)) {
    return NextResponse.redirect(`${BASE_URL}/login?error=provider_unavailable`);
  }

  // Someone who is logged in is connecting this provider to that account.
  // Anyone else is signing in. The callback holds the answer to this.
  const session = await getSession();
  const intent = intentFor(session.isLoggedIn ? session.accountId : null);

  if (isOidcProvider(provider)) {
    const client = oidcClient(provider);
    const state = createState();
    const codeVerifier = createCodeVerifier();
    const url = buildAuthorizeUrl(OIDC_PROVIDERS[provider], {
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      state,
      codeVerifier,
    });
    await storeOAuthState(state, codeVerifier, intent);
    return NextResponse.redirect(url);
  }

  const state = arctic.generateState();
  const codeVerifier = arctic.generateCodeVerifier();

  if (provider === "google") {
    const url = google.createAuthorizationURL(state, codeVerifier, [
      "openid",
      "email",
      "profile",
    ]);
    await storeOAuthState(state, codeVerifier, intent);
    return NextResponse.redirect(url.toString());
  }

  if (provider === "discord") {
    const url = discord.createAuthorizationURL(state, null, [
      "identify",
      "email",
    ]);
    await storeOAuthState(state, undefined, intent);
    return NextResponse.redirect(url.toString());
  }

  return NextResponse.json({ error: "Provider not configured" }, { status: 400 });
}
