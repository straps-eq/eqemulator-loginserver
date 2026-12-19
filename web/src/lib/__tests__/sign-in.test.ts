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
import { decideNewIdentity, intentFor, parseIntent, providerOwnsMailbox, routeCallback } from "../sign-in-rules";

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

test("Microsoft may leave the access token out; Yahoo may not", async () => {
  const verifier = createCodeVerifier();
  const now = Math.floor(Date.now() / 1000);
  const msClaims = {
    iss: MICROSOFT.issuer, aud: CLIENT.clientId, exp: now + 600, iat: now, nonce: nonceFor(verifier),
    sub: "pairwise", tid: MICROSOFT_CONSUMER_TENANT, oid: "oid-2", email: "someone@example.org", name: "Sam",
  };
  const msFetch = (async () => jsonResponse(200, { id_token: jwt(msClaims), token_type: "Bearer" })) as typeof fetch;
  const profile = await completeSignIn(MICROSOFT, { ...CLIENT, code: "c", codeVerifier: verifier }, msFetch);
  assert.deepEqual(profile, { id: "oid-2", email: "someone@example.org", emailVerified: false, name: "Sam" });

  const yahooClaims = { iss: YAHOO.issuer, aud: CLIENT.clientId, exp: now + 600, iat: now, nonce: nonceFor(verifier), sub: "Y-1" };
  const yahooFetch = (async () => jsonResponse(200, { id_token: jwt(yahooClaims) })) as typeof fetch;
  await assert.rejects(completeSignIn(YAHOO, { ...CLIENT, code: "c", codeVerifier: verifier }, yahooFetch), /no access_token/);
});

test("which provider runs which mailbox", () => {
  assert.equal(providerOwnsMailbox("google", "pat@gmail.com"), true);
  assert.equal(providerOwnsMailbox("google", "Pat@GoogleMail.com"), true);
  // A Google account on someone else's mail service.
  assert.equal(providerOwnsMailbox("google", "pat@yahoo.com"), false);
  assert.equal(providerOwnsMailbox("google", "pat@company.example"), false);
  assert.equal(providerOwnsMailbox("google", "pat@company.example", ""), false);
  // Google Workspace: Google sends the organization's domain.
  assert.equal(providerOwnsMailbox("google", "pat@company.example", "company.example"), true);

  assert.equal(providerOwnsMailbox("yahoo", "pat@yahoo.com"), true);
  assert.equal(providerOwnsMailbox("yahoo", "pat@ymail.com"), true);
  assert.equal(providerOwnsMailbox("yahoo", "pat@yahoo.co.uk"), true);
  assert.equal(providerOwnsMailbox("yahoo", "pat@yahoo.co.jp"), false);
  assert.equal(providerOwnsMailbox("yahoo", "pat@gmail.com"), false);
  // Not fooled by a look-alike domain or a second @.
  assert.equal(providerOwnsMailbox("google", "pat@gmail.com.evil.example"), false);
  assert.equal(providerOwnsMailbox("google", "pat@gmail.com@evil.example"), false);
  assert.equal(providerOwnsMailbox("yahoo", "pat@notyahoo.com"), false);

  for (const email of ["pat@gmail.com", "pat@outlook.com", "pat@discord.com", "pat@yahoo.com"]) {
    assert.equal(providerOwnsMailbox("discord", email, "discord.com"), false);
    assert.equal(providerOwnsMailbox("microsoft", email, "outlook.com"), false);
  }
  for (const email of ["", null, undefined, "no-at-sign"]) {
    assert.equal(providerOwnsMailbox("google", email, "gmail.com"), false);
  }
});

test("an email finds an account only when the provider runs the mailbox and one account holds it", () => {
  const verified = { email: "a@gmail.com", emailVerified: true };
  assert.deepEqual(
    decideNewIdentity({ provider: "google", ...verified, ownsMailbox: true, verifiedAccountIds: [7], targetHasPassword: false }),
    { action: "link", accountId: 7 }
  );
  // A password account is never joined this way: its owner connects the provider signed in.
  assert.deepEqual(
    decideNewIdentity({ provider: "google", ...verified, ownsMailbox: true, verifiedAccountIds: [7], targetHasPassword: true }),
    { action: "refuse", error: "email_in_use" }
  );
  assert.deepEqual(
    decideNewIdentity({ provider: "google", ...verified, ownsMailbox: true, verifiedAccountIds: [7] }),
    { action: "refuse", error: "email_in_use" }
  );
  // Two accounts hold the address: none is picked.
  assert.deepEqual(
    decideNewIdentity({ provider: "google", ...verified, ownsMailbox: true, verifiedAccountIds: [7, 9] }),
    { action: "refuse", error: "email_in_use" }
  );
  // Verified by the provider, but on a mailbox the provider does not run.
  for (const provider of ["google", "discord", "yahoo"] as const) {
    assert.deepEqual(
      decideNewIdentity({ provider, ...verified, ownsMailbox: false, verifiedAccountIds: [7] }),
      { action: "refuse", error: "email_in_use" }
    );
  }
  // Nobody holds the address: a new account, whoever runs the mailbox.
  for (const provider of ["google", "discord", "yahoo"] as const) {
    for (const ownsMailbox of [true, false]) {
      assert.deepEqual(
        decideNewIdentity({ provider, ...verified, ownsMailbox, verifiedAccountIds: [] }),
        { action: "create", emailVerified: true }
      );
    }
  }
});

test("an address the provider did not verify decides nothing", () => {
  for (const provider of ["google", "discord", "yahoo"] as const) {
    for (const verifiedAccountIds of [[], [7]]) {
      assert.deepEqual(
        decideNewIdentity({ provider, email: "a@gmail.com", emailVerified: false, ownsMailbox: true, verifiedAccountIds }),
        { action: "refuse", error: "email_unverified" }
      );
    }
  }
});

test("Microsoft never joins an account by email", () => {
  // Someone's verified address: they sign in the usual way and connect Microsoft themselves.
  for (const ownsMailbox of [true, false]) {
    assert.deepEqual(
      decideNewIdentity({ provider: "microsoft", email: "a@b.c", emailVerified: false, ownsMailbox, verifiedAccountIds: [7] }),
      { action: "refuse", error: "email_in_use" }
    );
  }
  // A free address: a new account whose email stays unconfirmed, so nothing ever matches it by email.
  assert.deepEqual(
    decideNewIdentity({ provider: "microsoft", email: "a@b.c", emailVerified: false, ownsMailbox: false, verifiedAccountIds: [] }),
    { action: "create", emailVerified: false }
  );
});

test("no email address, no account", () => {
  for (const provider of ["google", "discord", "microsoft", "yahoo"] as const) {
    for (const email of ["", null, undefined]) {
      assert.deepEqual(
        decideNewIdentity({ provider, email, emailVerified: true, ownsMailbox: true, verifiedAccountIds: [] }),
        { action: "refuse", error: "email_required" }
      );
    }
  }
});

test("the sign-in intent survives the round trip and nothing else parses", () => {
  // The sign-in link only ever signs in, also for someone who is logged in.
  assert.equal(intentFor({ connect: false, sessionAccountId: null }), "signin");
  assert.equal(intentFor({ connect: false, sessionAccountId: undefined }), "signin");
  assert.equal(intentFor({ connect: false, sessionAccountId: 42 }), "signin");
  // Connecting is asked for, and needs someone logged in.
  assert.equal(intentFor({ connect: true, sessionAccountId: 42 }), "link:42");
  for (const nobody of [null, undefined, 0, -1, 1.5, NaN]) {
    assert.equal(intentFor({ connect: true, sessionAccountId: nobody }), null);
  }
  assert.deepEqual(parseIntent(intentFor({ connect: false, sessionAccountId: 42 })), { kind: "signin" });
  assert.deepEqual(parseIntent(intentFor({ connect: true, sessionAccountId: 42 })), { kind: "link", accountId: 42 });
  for (const bad of [null, undefined, "", "link", "link:", "link:0", "link:-1", "link:1.5", "link:1 ", "link:abc", "LINK:1", "signin:1", "link:1;link:2"]) {
    assert.equal(parseIntent(bad), null);
  }
});

test("a provider is connected only to the account that asked and is still logged in", () => {
  const link = (accountId: number) => ({ kind: "link", accountId }) as const;
  const signin = { kind: "signin" } as const;

  // Asked from account 5, still account 5, identity new.
  assert.deepEqual(
    routeCallback({ intent: link(5), sessionAccountId: 5, linkedAccountId: null }),
    { action: "link", accountId: 5 }
  );
  // Asked from account 5, but someone else (or nobody) is logged in when it comes back.
  for (const sessionAccountId of [6, null]) {
    for (const linkedAccountId of [null, 5, 6]) {
      assert.deepEqual(
        routeCallback({ intent: link(5), sessionAccountId, linkedAccountId }),
        { action: "refuse", error: "link_session_changed" }
      );
    }
  }
  assert.deepEqual(routeCallback({ intent: link(5), sessionAccountId: 5, linkedAccountId: 5 }), { action: "already_linked" });
  assert.deepEqual(
    routeCallback({ intent: link(5), sessionAccountId: 5, linkedAccountId: 8 }),
    { action: "refuse", error: "linked_elsewhere" }
  );

  // A sign-in started while logged out never connects anything to whoever is logged in when it ends.
  assert.deepEqual(
    routeCallback({ intent: signin, sessionAccountId: 6, linkedAccountId: null }),
    { action: "refuse", error: "already_signed_in" }
  );
  assert.deepEqual(
    routeCallback({ intent: signin, sessionAccountId: 6, linkedAccountId: 8 }),
    { action: "refuse", error: "linked_elsewhere" }
  );
  assert.deepEqual(routeCallback({ intent: signin, sessionAccountId: 6, linkedAccountId: 6 }), { action: "already_linked" });

  // Nobody logged in: a plain sign-in.
  assert.deepEqual(routeCallback({ intent: signin, sessionAccountId: null, linkedAccountId: 8 }), { action: "sign_in", accountId: 8 });
  assert.deepEqual(routeCallback({ intent: signin, sessionAccountId: null, linkedAccountId: null }), { action: "new_identity" });

  // A lost or unreadable intent counts as a plain sign-in.
  assert.deepEqual(
    routeCallback({ intent: null, sessionAccountId: 6, linkedAccountId: null }),
    { action: "refuse", error: "already_signed_in" }
  );
  assert.deepEqual(routeCallback({ intent: null, sessionAccountId: null, linkedAccountId: 8 }), { action: "sign_in", accountId: 8 });
});

test("an email match does not add a second identity of a provider the account already uses", () => {
  const base = {
    provider: "google" as const,
    email: "someone@gmail.com",
    emailVerified: true,
    ownsMailbox: true,
    verifiedAccountIds: [7],
    targetHasPassword: false,
  };
  assert.deepEqual(decideNewIdentity(base), { action: "link", accountId: 7 });
  assert.deepEqual(decideNewIdentity({ ...base, targetHasProvider: false }), { action: "link", accountId: 7 });
  // The account already signs in with another Google identity: this one is someone else.
  assert.deepEqual(decideNewIdentity({ ...base, targetHasProvider: true }), { action: "refuse", error: "email_in_use" });
  // With no account holding the address there is nothing to attach to, so a new account is made as before.
  assert.deepEqual(
    decideNewIdentity({ ...base, verifiedAccountIds: [], targetHasProvider: false }),
    { action: "create", emailVerified: true }
  );
});
