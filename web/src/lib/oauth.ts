import * as arctic from "arctic";
import { cookies } from "next/headers";
import crypto from "crypto";
import { OIDC_PROVIDERS, OidcProviderName } from "@/lib/oidc";

const BASE = process.env.NEXT_PUBLIC_BASE_URL || "https://eqemulator.dev";

// ── Provider instances ──

export const google = new arctic.Google(
  process.env.GOOGLE_CLIENT_ID || "",
  process.env.GOOGLE_CLIENT_SECRET || "",
  `${BASE}/api/auth/callback/google`
);

export const discord = new arctic.Discord(
  process.env.DISCORD_CLIENT_ID || "",
  process.env.DISCORD_CLIENT_SECRET || "",
  `${BASE}/api/auth/callback/discord`
);

export type OAuthProvider = "google" | "discord" | "microsoft" | "yahoo";

/** Every provider the site knows, in the order the buttons are shown. */
export const ALL_PROVIDERS: OAuthProvider[] = ["google", "discord", "microsoft", "yahoo"];

const PROVIDERS = new Set<OAuthProvider>(ALL_PROVIDERS);

export function isValidProvider(p: string): p is OAuthProvider {
  return PROVIDERS.has(p as OAuthProvider);
}

function providerKeys(provider: OAuthProvider): { clientId: string; clientSecret: string } {
  const prefix = provider.toUpperCase();
  return {
    clientId: process.env[`${prefix}_CLIENT_ID`] || "",
    clientSecret: process.env[`${prefix}_CLIENT_SECRET`] || "",
  };
}

/** A provider is offered only on a server that has its client id and secret. */
export function isProviderConfigured(provider: OAuthProvider): boolean {
  const { clientId, clientSecret } = providerKeys(provider);
  return clientId !== "" && clientSecret !== "";
}

export function configuredProviders(): OAuthProvider[] {
  return ALL_PROVIDERS.filter(isProviderConfigured);
}

export function isOidcProvider(provider: OAuthProvider): provider is OidcProviderName {
  return provider in OIDC_PROVIDERS;
}

/** Client id, secret and redirect address for a provider handled in oidc.ts. */
export function oidcClient(provider: OidcProviderName) {
  return { ...providerKeys(provider), redirectUri: `${BASE}/api/auth/callback/${provider}` };
}

// ── State + PKCE helpers ──

const STATE_COOKIE = "oauth_state";
const VERIFIER_COOKIE = "oauth_code_verifier";
const INTENT_COOKIE = "oauth_intent";
const COOKIE_MAX_AGE = 600; // 10 minutes

/**
 * Remembers one sign-in attempt for the trip to the provider and back: the
 * state, the PKCE verifier, and what was asked for (see intentFor in
 * sign-in-rules.ts).
 */
export async function storeOAuthState(state: string, codeVerifier: string | undefined, intent: string) {
  const cookieStore = await cookies();
  cookieStore.set(STATE_COOKIE, state, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: COOKIE_MAX_AGE,
    path: "/",
  });
  cookieStore.set(INTENT_COOKIE, intent, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: COOKIE_MAX_AGE,
    path: "/",
  });
  if (codeVerifier) {
    cookieStore.set(VERIFIER_COOKIE, codeVerifier, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: COOKIE_MAX_AGE,
      path: "/",
    });
  } else {
    // A verifier left by an earlier attempt must not outlive it.
    cookieStore.set(VERIFIER_COOKIE, "", { maxAge: 0, path: "/" });
  }
}

export async function consumeOAuthState(): Promise<{
  state: string | null;
  codeVerifier: string | null;
  intent: string | null;
}> {
  const cookieStore = await cookies();
  const state = cookieStore.get(STATE_COOKIE)?.value || null;
  const codeVerifier = cookieStore.get(VERIFIER_COOKIE)?.value || null;
  const intent = cookieStore.get(INTENT_COOKIE)?.value || null;

  // Clear cookies
  cookieStore.set(STATE_COOKIE, "", { maxAge: 0, path: "/" });
  cookieStore.set(VERIFIER_COOKIE, "", { maxAge: 0, path: "/" });
  cookieStore.set(INTENT_COOKIE, "", { maxAge: 0, path: "/" });

  return { state, codeVerifier, intent };
}

export function generateState(): string {
  return crypto.randomBytes(32).toString("hex");
}

// ── Profile fetching ──

export interface OAuthProfile {
  id: string;
  email: string;
  /** True only when the provider says it verified the email address. */
  emailVerified: boolean;
  name: string;
  avatar?: string;
  /** Google only: the organization's domain when this is a Google Workspace account. */
  hostedDomain?: string;
}

export async function fetchGoogleProfile(accessToken: string): Promise<OAuthProfile> {
  const res = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Google profile fetch failed: ${res.status}`);
  const data = await res.json();
  return {
    id: data.sub || data.id,
    email: data.email,
    emailVerified: data.verified_email === true || data.email_verified === true,
    name: data.name || data.email.split("@")[0],
    avatar: data.picture,
    hostedDomain: typeof data.hd === "string" ? data.hd : undefined,
  };
}

export async function fetchDiscordProfile(accessToken: string): Promise<OAuthProfile> {
  const res = await fetch("https://discord.com/api/users/@me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Discord profile fetch failed: ${res.status}`);
  const data = await res.json();
  return {
    id: data.id,
    email: data.email,
    emailVerified: data.verified === true,
    name: data.global_name || data.username,
    avatar: data.avatar
      ? `https://cdn.discordapp.com/avatars/${data.id}/${data.avatar}.png`
      : undefined,
  };
}
