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

type Started = { url: string } | { error: "invalid_provider" | "provider_unavailable" | "not_signed_in" };

/**
 * Starts one trip to the provider. `connect` is the Connect button of the
 * account page; without it this is a sign-in, whoever is logged in
 * (see intentFor in sign-in-rules.ts).
 */
async function start(provider: string, connect: boolean): Promise<Started> {
  if (!isValidProvider(provider)) return { error: "invalid_provider" };
  if (!isProviderConfigured(provider)) return { error: "provider_unavailable" };

  const session = await getSession();
  const intent = intentFor({ connect, sessionAccountId: session.isLoggedIn ? session.accountId : null });
  if (intent === null) return { error: "not_signed_in" };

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
    return { url };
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
    return { url: url.toString() };
  }

  if (provider === "discord") {
    const url = discord.createAuthorizationURL(state, null, [
      "identify",
      "email",
    ]);
    await storeOAuthState(state, undefined, intent);
    return { url: url.toString() };
  }

  return { error: "provider_unavailable" };
}

/** Sign in with a provider. A plain link: it never connects anything to a logged-in account. */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;
  const started = await start(provider, false);
  if ("url" in started) return NextResponse.redirect(started.url);
  if (started.error === "invalid_provider") {
    return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
  }
  return NextResponse.redirect(`${BASE_URL}/login?error=provider_unavailable`);
}

/**
 * Connect a provider to the account that is logged in: the Connect button on
 * the account page. Answers with the provider's address for the browser to
 * go to.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  // Only this site's own pages may ask. (The session cookie is SameSite=Lax,
  // so a request from elsewhere arrives without a session anyway.)
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") {
    return NextResponse.json({ error: "Not allowed from another site" }, { status: 403 });
  }

  const { provider } = await params;
  const started = await start(provider, true);
  if ("url" in started) return NextResponse.json({ url: started.url });
  if (started.error === "not_signed_in") {
    return NextResponse.json({ error: "Sign in first, then connect this provider from your account page." }, { status: 401 });
  }
  if (started.error === "invalid_provider") {
    return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
  }
  return NextResponse.json({ error: "This sign-in method is not available right now." }, { status: 503 });
}
