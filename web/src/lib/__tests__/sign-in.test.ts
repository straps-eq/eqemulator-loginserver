// Sign-in with Microsoft and Yahoo, and what an email address may decide. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  MICROSOFT,
  MICROSOFT_CONSUMER_TENANT,
  YAHOO,
  buildAuthorizeUrl,
  codeChallenge,
  completeSignIn,
  createCodeVerifier,
  createState,
  idTokenError,
  microsoftProfile,
  nonceFor,
  parseIdToken,
  yahooProfile,
} from "../oidc";
import { decideNewIdentity } from "../sign-in-rules";

const CLIENT = { clientId: "client-123", clientSecret: "s3cret", redirectUri: "https://example.test/api/auth/callback/x" };

function jwt(claims: Record<string, unknown>): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.c2lnbmF0dXJl`;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("PKCE challenge matches the RFC 7636 example", () => {
  assert.equal(codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("state and verifier are random, URL-safe and long enough", () => {
  const a = createCodeVerifier();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, createCodeVerifier());
  assert.match(createState(), /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(nonceFor(a), codeChallenge(a)); // the nonce does not give the challenge away
});

test("the sign-in address carries PKCE, state, nonce and the scopes", () => {
  const verifier = createCodeVerifier();
  for (const provider of [MICROSOFT, YAHOO]) {
    const url = new URL(buildAuthorizeUrl(provider, { ...CLIENT, state: "st", codeVerifier: verifier }));
    assert.equal(url.origin + url.pathname, provider.authorizeUrl);
    assert.equal(url.searchParams.get("client_id"), CLIENT.clientId);
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("redirect_uri"), CLIENT.redirectUri);
    assert.equal(url.searchParams.get("scope"), "openid email profile");
    assert.equal(url.searchParams.get("state"), "st");
    assert.equal(url.searchParams.get("nonce"), nonceFor(verifier));
    assert.equal(url.searchParams.get("code_challenge"), codeChallenge(verifier));
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.toString().includes(verifier), false);
    assert.equal(url.toString().includes(CLIENT.clientSecret), false);
  }
  assert.match(MICROSOFT.authorizeUrl, /\/consumers\//); // personal accounts only
});

test("an ID token is refused unless issuer, audience, expiry and nonce all check out", () => {
  const now = 1_800_000_000;
  const expected = { issuer: YAHOO.issuer, clientId: CLIENT.clientId, nonce: "n-1", nowSeconds: now };
  const good = { iss: YAHOO.issuer, aud: CLIENT.clientId, exp: now + 600, iat: now - 5, nonce: "n-1", sub: "user-1" };
  assert.equal(idTokenError(good, expected), null);
  assert.equal(idTokenError({ ...good, aud: [CLIENT.clientId] }, expected), null);
  assert.equal(idTokenError({ ...good, aud: [CLIENT.clientId, "other"], azp: CLIENT.clientId }, expected), null);
  assert.equal(idTokenError({ ...good, exp: now - 200 }, expected), null); // inside the clock allowance

  const refused: Array<Record<string, unknown>> = [
    { ...good, iss: "https://evil.example" },
    { ...good, iss: undefined },
    { ...good, aud: "someone-else" },
    { ...good, aud: [CLIENT.clientId, "other"] },
    { ...good, aud: ["other"] },
    { ...good, azp: "someone-else" },
    { ...good, exp: now - 301 },
    { ...good, exp: undefined },
    { ...good, exp: String(now + 600) },
    { ...good, iat: now + 301 },
    { ...good, nonce: "n-2" },
    { ...good, nonce: undefined },
    { ...good, nonce: "" },
    { ...good, sub: "" },
    { ...good, sub: undefined },
  ];
  for (const claims of refused) assert.notEqual(idTokenError(claims, expected), null, JSON.stringify(claims));
});

test("parseIdToken only accepts a three-part token with an object payload", () => {
  assert.deepEqual(parseIdToken(jwt({ sub: "a" })), { sub: "a" });
  for (const bad of [undefined, null, 5, "", "abc", "a.b", "a.!!!.c", `x.${Buffer.from("[1]").toString("base64url")}.y`, `x.${Buffer.from("null").toString("base64url")}.y`]) {
    assert.throws(() => parseIdToken(bad), JSON.stringify(bad));
  }
});

test("Microsoft: personal accounts only, identified by oid, email never trusted", () => {
  const claims = { tid: MICROSOFT_CONSUMER_TENANT, oid: "00000000-0000-0000-1111-222222222222", sub: "pairwise", email: "Player@Outlook.com", name: "Pat Player" };
  assert.deepEqual(microsoftProfile(claims), {
    id: "00000000-0000-0000-1111-222222222222", email: "Player@Outlook.com", emailVerified: false, name: "Pat Player",
  });
  assert.equal(microsoftProfile({ ...claims, name: undefined }).name, "Player");
  assert.equal(microsoftProfile({ ...claims, email: undefined }).email, "");
  assert.equal(microsoftProfile({ ...claims, email_verified: true }).emailVerified, false);
  assert.throws(() => microsoftProfile({ ...claims, tid: "11111111-2222-3333-4444-555555555555" })); // a work or school tenant
  assert.throws(() => microsoftProfile({ ...claims, tid: undefined }));
  assert.throws(() => microsoftProfile({ ...claims, oid: undefined })); // never falls back to sub
});

test("Yahoo: userinfo must be for the same person, and says whether the email is verified", () => {
  const claims = { sub: "YAHOO-SUB" };
  assert.deepEqual(yahooProfile(claims, { sub: "YAHOO-SUB", email: "p@yahoo.com", email_verified: true, name: "Pat" }), {
    id: "YAHOO-SUB", email: "p@yahoo.com", emailVerified: true, name: "Pat",
  });
  assert.equal(yahooProfile(claims, { sub: "YAHOO-SUB", email: "p@yahoo.com" }).emailVerified, false);
  assert.equal(yahooProfile(claims, { sub: "YAHOO-SUB", email: "p@yahoo.com", email_verified: "false" }).emailVerified, false);
  assert.equal(yahooProfile(claims, { sub: "YAHOO-SUB", email: "p@yahoo.com", nickname: "pp" }).name, "pp");
  assert.equal(yahooProfile(claims, { sub: "YAHOO-SUB", email: "p@yahoo.com" }).name, "p");
  assert.throws(() => yahooProfile(claims, { sub: "SOMEONE-ELSE", email: "p@yahoo.com", email_verified: true }));
  assert.throws(() => yahooProfile({}, { email: "p@yahoo.com" }));
});

test("the whole Microsoft callback against a stand-in token endpoint", async () => {
  const verifier = createCodeVerifier();
  const now = Math.floor(Date.now() / 1000);
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const claims = {
    iss: MICROSOFT.issuer, aud: CLIENT.clientId, exp: now + 600, iat: now, nonce: nonceFor(verifier),
    sub: "pairwise", tid: MICROSOFT_CONSUMER_TENANT, oid: "oid-1", email: "p@outlook.com", name: "Pat",
  };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init || {} });
    return jsonResponse(200, { id_token: jwt(claims), access_token: "at", token_type: "Bearer" });
  }) as typeof fetch;

  const profile = await completeSignIn(MICROSOFT, { ...CLIENT, code: "the-code", codeVerifier: verifier }, fetchImpl);
  assert.deepEqual(profile, { id: "oid-1", email: "p@outlook.com", emailVerified: false, name: "Pat" });

  assert.equal(calls.length, 1); // no userinfo call for Microsoft
  assert.equal(calls[0].url, MICROSOFT.tokenUrl);
  const body = new URLSearchParams(String(calls[0].init.body));
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("code"), "the-code");
  assert.equal(body.get("code_verifier"), verifier);
  assert.equal(body.get("redirect_uri"), CLIENT.redirectUri);
  assert.equal(body.get("client_id"), CLIENT.clientId);
  assert.equal(body.get("client_secret"), CLIENT.clientSecret);
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, undefined);

  // A token made for another browser's sign-in (different verifier, so different nonce) is refused.
  await assert.rejects(
    completeSignIn(MICROSOFT, { ...CLIENT, code: "the-code", codeVerifier: createCodeVerifier() }, fetchImpl),
    /nonce/
  );
});

test("the whole Yahoo callback: Basic auth at the token endpoint, then userinfo", async () => {
  const verifier = createCodeVerifier();
  const now = Math.floor(Date.now() / 1000);
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const claims = { iss: YAHOO.issuer, aud: CLIENT.clientId, exp: now + 600, iat: now, nonce: nonceFor(verifier), sub: "Y-1" };
  let userinfo: Record<string, unknown> = { sub: "Y-1", email: "p@yahoo.com", email_verified: true, name: "Pat" };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init || {} });
    if (String(url) === YAHOO.tokenUrl) return jsonResponse(200, { id_token: jwt(claims), access_token: "at-9" });
    return jsonResponse(200, userinfo);
  }) as typeof fetch;

  const profile = await completeSignIn(YAHOO, { ...CLIENT, code: "c", codeVerifier: verifier }, fetchImpl);
  assert.deepEqual(profile, { id: "Y-1", email: "p@yahoo.com", emailVerified: true, name: "Pat" });

  const tokenHeaders = calls[0].init.headers as Record<string, string>;
  assert.equal(tokenHeaders.Authorization, `Basic ${Buffer.from("client-123:s3cret").toString("base64")}`);
  const body = new URLSearchParams(String(calls[0].init.body));
  assert.equal(body.get("client_secret"), null); // the secret travels in the header only
  assert.equal(body.get("code_verifier"), verifier);
  assert.equal(calls[1].url, YAHOO.userinfoUrl);
  assert.equal((calls[1].init.headers as Record<string, string>).Authorization, "Bearer at-9");

  userinfo = { sub: "Y-2", email: "other@yahoo.com", email_verified: true };
  await assert.rejects(completeSignIn(YAHOO, { ...CLIENT, code: "c", codeVerifier: verifier }, fetchImpl), /different account/);
});

test("a failed code exchange is an error that never contains the secret", async () => {
  const fetchImpl = (async () => jsonResponse(400, { error: "invalid_grant", error_description: "bad code" })) as typeof fetch;
  await assert.rejects(
    completeSignIn(MICROSOFT, { ...CLIENT, code: "c", codeVerifier: createCodeVerifier() }, fetchImpl),
    (err: Error) => /400 invalid_grant/.test(err.message) && !err.message.includes(CLIENT.clientSecret)
  );
  const noToken = (async () => jsonResponse(200, { access_token: "at" })) as typeof fetch;
  await assert.rejects(completeSignIn(MICROSOFT, { ...CLIENT, code: "c", codeVerifier: createCodeVerifier() }, noToken), /no id_token/);
});

test("a new identity with a verified email joins the verified account, or starts a new one", () => {
  for (const provider of ["google", "discord", "yahoo"] as const) {
    assert.deepEqual(
      decideNewIdentity({ provider, email: "a@b.c", emailVerified: true, verifiedAccountId: 7 }),
      { action: "link", accountId: 7 }
    );
    assert.deepEqual(
      decideNewIdentity({ provider, email: "a@b.c", emailVerified: true, verifiedAccountId: null }),
      { action: "create", emailVerified: true }
    );
    // The provider did not verify the address: nothing is matched or created.
    assert.deepEqual(
      decideNewIdentity({ provider, email: "a@b.c", emailVerified: false, verifiedAccountId: 7 }),
      { action: "refuse", error: "email_unverified" }
    );
    assert.deepEqual(
      decideNewIdentity({ provider, email: "a@b.c", emailVerified: false, verifiedAccountId: null }),
      { action: "refuse", error: "email_unverified" }
    );
  }
});

test("Microsoft never joins an account by email", () => {
  // Someone's verified address: they sign in the usual way and connect Microsoft themselves.
  assert.deepEqual(
    decideNewIdentity({ provider: "microsoft", email: "a@b.c", emailVerified: false, verifiedAccountId: 7 }),
    { action: "refuse", error: "email_in_use" }
  );
  // A free address: a new account whose email stays unverified, so nothing ever matches it by email.
  assert.deepEqual(
    decideNewIdentity({ provider: "microsoft", email: "a@b.c", emailVerified: false, verifiedAccountId: null }),
    { action: "create", emailVerified: false }
  );
});

test("no email address, no account", () => {
  for (const provider of ["google", "discord", "microsoft", "yahoo"] as const) {
    for (const email of ["", null, undefined]) {
      assert.deepEqual(
        decideNewIdentity({ provider, email, emailVerified: true, verifiedAccountId: null }),
        { action: "refuse", error: "email_required" }
      );
    }
  }
});
