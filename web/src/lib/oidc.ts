/**
 * Sign-in with Microsoft and Yahoo as plain OpenID Connect: authorization
 * code flow with PKCE, a client secret and a nonce. No sign-in library is
 * involved, and this file has no Next.js imports so the checks can be unit
 * tested.
 *
 * The ID token is read straight from the provider's token endpoint over TLS,
 * so its claims are checked (issuer, audience, expiry, nonce) and the
 * signature is not (OpenID Connect Core 3.1.3.7, rule 6).
 */
import crypto from "crypto";

export type OidcProviderName = "microsoft" | "yahoo";

export interface OidcProvider {
  name: OidcProviderName;
  authorizeUrl: string;
  tokenUrl: string;
  userinfoUrl?: string;
  issuer: string;
  scopes: string[];
  /** How the client secret is sent to the token endpoint. */
  clientAuth: "post" | "basic";
}

/** The tenant every personal Microsoft account lives in. */
export const MICROSOFT_CONSUMER_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";

/**
 * Personal Microsoft accounts only ("consumers"), which is how the app is
 * registered. Work and school accounts are refused by Microsoft itself.
 */
export const MICROSOFT: OidcProvider = {
  name: "microsoft",
  authorizeUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
  tokenUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
  issuer: `https://login.microsoftonline.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`,
  scopes: ["openid", "email", "profile"],
  clientAuth: "post",
};

export const YAHOO: OidcProvider = {
  name: "yahoo",
  authorizeUrl: "https://api.login.yahoo.com/oauth2/request_auth",
  tokenUrl: "https://api.login.yahoo.com/oauth2/get_token",
  userinfoUrl: "https://api.login.yahoo.com/openid/v1/userinfo",
  issuer: "https://api.login.yahoo.com",
  scopes: ["openid", "email", "profile"],
  clientAuth: "basic",
};

export const OIDC_PROVIDERS: Record<OidcProviderName, OidcProvider> = {
  microsoft: MICROSOFT,
  yahoo: YAHOO,
};

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createState(): string {
  return base64url(crypto.randomBytes(32));
}

export function createCodeVerifier(): string {
  return base64url(crypto.randomBytes(32));
}

export function codeChallenge(codeVerifier: string): string {
  return base64url(crypto.createHash("sha256").update(codeVerifier).digest());
}

/**
 * The nonce sent with the sign-in request. It is derived from the code
 * verifier, which stays in an httpOnly cookie, so the ID token that comes
 * back can be tied to this browser without a third cookie.
 */
export function nonceFor(codeVerifier: string): string {
  return base64url(crypto.createHash("sha256").update(`nonce:${codeVerifier}`).digest());
}

export function buildAuthorizeUrl(
  provider: OidcProvider,
  input: { clientId: string; redirectUri: string; state: string; codeVerifier: string }
): string {
  const url = new URL(provider.authorizeUrl);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", provider.scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("nonce", nonceFor(input.codeVerifier));
  url.searchParams.set("code_challenge", codeChallenge(input.codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export type IdTokenClaims = Record<string, unknown>;

/** Reads the claims of an ID token. Throws when it is not a JWT with a JSON object payload. */
export function parseIdToken(idToken: unknown): IdTokenClaims {
  if (typeof idToken !== "string") throw new Error("no id_token in the token response");
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[1]) throw new Error("id_token is not a JWT");
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("id_token payload is not JSON");
  }
  if (typeof claims !== "object" || claims === null || Array.isArray(claims)) {
    throw new Error("id_token payload is not an object");
  }
  return claims as IdTokenClaims;
}

const CLOCK_SKEW_SECONDS = 300;

/** Why the ID token cannot be accepted, or null when its claims check out. */
export function idTokenError(
  claims: IdTokenClaims,
  expected: { issuer: string; clientId: string; nonce: string; nowSeconds?: number }
): string | null {
  const now = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (claims.iss !== expected.issuer) return `issuer is ${String(claims.iss)}`;
  const aud = claims.aud;
  const audOk = Array.isArray(aud)
    // More than one audience is only valid with an authorized party naming us.
    ? aud.length === 1 ? aud[0] === expected.clientId : aud.includes(expected.clientId) && claims.azp === expected.clientId
    : aud === expected.clientId;
  if (!audOk) return "audience is not this app";
  if (claims.azp !== undefined && claims.azp !== expected.clientId) return "authorized party is not this app";
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS < now) return "token has expired";
  if (typeof claims.iat === "number" && claims.iat - CLOCK_SKEW_SECONDS > now) return "token is from the future";
  if (typeof claims.nonce !== "string" || claims.nonce.length === 0) return "nonce is missing";
  const a = Buffer.from(claims.nonce);
  const b = Buffer.from(expected.nonce);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return "nonce does not match";
  if (typeof claims.sub !== "string" || claims.sub.length === 0) return "subject is missing";
  return null;
}

export interface OidcTokens {
  idToken: string;
  /** Empty when the provider sent none. Only needed where userinfo is read. */
  accessToken: string;
}

/** Swaps the authorization code for tokens at the provider's token endpoint. */
export async function exchangeCode(
  provider: OidcProvider,
  input: { clientId: string; clientSecret: string; redirectUri: string; code: string; codeVerifier: string },
  fetchImpl: typeof fetch = fetch
): Promise<OidcTokens> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (provider.clientAuth === "basic") {
    headers.Authorization = `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`).toString("base64")}`;
  } else {
    body.set("client_id", input.clientId);
    body.set("client_secret", input.clientSecret);
  }
  const res = await fetchImpl(provider.tokenUrl, {
    method: "POST",
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !data) {
    // The provider's error code says what is wrong; the body never holds our secret.
    throw new Error(`${provider.name} token endpoint answered ${res.status} ${String(data?.error ?? "")}`.trim());
  }
  if (typeof data.id_token !== "string") {
    throw new Error(`${provider.name} token response has no id_token`);
  }
  // Microsoft may leave the access token out when only sign-in scopes were
  // asked for. It is needed only to read userinfo, so it is required only
  // for a provider that has a userinfo address.
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  if (provider.userinfoUrl && !accessToken) {
    throw new Error(`${provider.name} token response has no access_token`);
  }
  return { idToken: data.id_token, accessToken };
}

export interface OidcProfile {
  id: string;
  email: string;
  emailVerified: boolean;
  name: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function nameFromEmail(email: string): string {
  return email.split("@")[0] || "player";
}

/**
 * A personal Microsoft account. The person is identified by `oid`, which
 * stays the same if the app is ever registered again (`sub` does not).
 * Microsoft does not vouch for the address in the email claim, so
 * emailVerified is always false and the account is never matched by email.
 */
export function microsoftProfile(claims: IdTokenClaims): OidcProfile {
  if (claims.tid !== MICROSOFT_CONSUMER_TENANT) throw new Error("not a personal Microsoft account");
  const id = text(claims.oid);
  if (!id) throw new Error("Microsoft sent no account id (oid)");
  const email = text(claims.email);
  return {
    id,
    email,
    emailVerified: false,
    name: text(claims.name) || nameFromEmail(email),
  };
}

/** A Yahoo account, from the ID token and the userinfo answer for the same person. */
export function yahooProfile(claims: IdTokenClaims, userinfo: Record<string, unknown>): OidcProfile {
  const id = text(claims.sub);
  if (!id) throw new Error("Yahoo sent no account id (sub)");
  if (userinfo.sub !== claims.sub) throw new Error("Yahoo userinfo is for a different account");
  const email = text(userinfo.email);
  return {
    id,
    email,
    emailVerified: userinfo.email_verified === true || userinfo.email_verified === "true",
    name: text(userinfo.name) || text(userinfo.nickname) || text(userinfo.given_name) || nameFromEmail(email),
  };
}

export async function fetchUserinfo(
  provider: OidcProvider,
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<Record<string, unknown>> {
  if (!provider.userinfoUrl) throw new Error(`${provider.name} has no userinfo endpoint`);
  const res = await fetchImpl(provider.userinfoUrl, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`${provider.name} userinfo answered ${res.status}`);
  const data = await res.json();
  if (typeof data !== "object" || data === null) throw new Error(`${provider.name} userinfo is not an object`);
  return data as Record<string, unknown>;
}

/** Runs the whole callback side for one provider and returns who signed in. */
export async function completeSignIn(
  provider: OidcProvider,
  input: { clientId: string; clientSecret: string; redirectUri: string; code: string; codeVerifier: string },
  fetchImpl: typeof fetch = fetch
): Promise<OidcProfile> {
  const tokens = await exchangeCode(provider, input, fetchImpl);
  const claims = parseIdToken(tokens.idToken);
  const problem = idTokenError(claims, {
    issuer: provider.issuer,
    clientId: input.clientId,
    nonce: nonceFor(input.codeVerifier),
  });
  if (problem) throw new Error(`${provider.name} id_token refused: ${problem}`);
  if (provider.name === "microsoft") return microsoftProfile(claims);
  return yahooProfile(claims, await fetchUserinfo(provider, tokens.accessToken, fetchImpl));
}
