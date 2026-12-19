// Rules for game logins made on this site. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  DEFAULT_LOGIN_LIMIT,
  MAX_LOGIN_LIMIT,
  OWN_ID_START,
  OWN_ID_MAX,
  STARTUP_REPORT_WAIT_MS,
  createBlock,
  creationPausedByEnv,
  highestReportedOwnId,
  waitsForReports,
  isOwnSource,
  mayAskUpstream,
  READINESS_MAX_AGE_SECONDS,
  sitePasswordReadiness,
  gameLoginNameError,
  gameLoginPasswordError,
  generateGamePassword,
  generateInviteCode,
  inviteError,
  nameMaxFor,
  nextOwnId,
  normalizeInviteCode,
  parseLoginLimit,
  parseSignupMode,
  parseUpstreamLogin,
} from "../game-login";

test("names: 4 to 15 letters and digits, starting with a letter", () => {
  for (const ok of ["Abcd", "abcd1234", "Player99", "a23456789012345"]) {
    assert.equal(gameLoginNameError(ok), null, ok);
  }
  for (const bad of ["", "abc", "a234567890123456", "1abc", "ab cd", "ab_cd", "eqdev:abc", "abcdé", "ab-cd", " abcd"]) {
    assert.notEqual(gameLoginNameError(bad), null, JSON.stringify(bad));
  }
  assert.notEqual(gameLoginNameError(undefined), null);
  assert.notEqual(gameLoginNameError(12345), null);
});

test("names are shorter while players still have to type the eqdev: prefix", () => {
  // "eqdev:" plus the name has to fit where the name alone fits otherwise.
  assert.equal(nameMaxFor(false), 15);
  assert.equal(nameMaxFor(true), 9);
  assert.equal(gameLoginNameError("a23456789", true), null);
  assert.notEqual(gameLoginNameError("a234567890", true), null);
  assert.equal(gameLoginNameError("a234567890", false), null);
  assert.match(String(gameLoginNameError("a234567890", true)), /4 to 9/);
});

test("the upstream switch is on unless it says off", () => {
  assert.equal(parseUpstreamLogin("off"), "off");
  for (const v of ["on", "", "OFF", "0", null, undefined, 0, false, ["off"]]) {
    assert.equal(parseUpstreamLogin(v), "on");
  }
});

test("passwords: 8 to 15 printable characters without spaces, not the name", () => {
  for (const ok of ["abcdefgh", "Abc!2345", "a".repeat(15), "p@$$w0rd~^"]) {
    assert.equal(gameLoginPasswordError(ok, "Player"), null, ok);
  }
  for (const bad of ["", "abcdefg", "a".repeat(16), "abc defgh", "abcdefg\u00e9", "abcdefg\t", "abcdefg\n"]) {
    assert.notEqual(gameLoginPasswordError(bad, "Player"), null, JSON.stringify(bad));
  }
  assert.notEqual(gameLoginPasswordError("Playername", "playerNAME"), null);
  assert.notEqual(gameLoginPasswordError(undefined), null);
  assert.notEqual(gameLoginPasswordError(12345678), null);
});

test("a generated password always passes the password rule", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const pw = generateGamePassword();
    assert.equal(pw.length, 12);
    assert.equal(gameLoginPasswordError(pw, "Player"), null, pw);
    assert.doesNotMatch(pw, /[0O1lI]/); // nothing that reads two ways
    seen.add(pw);
  }
  assert.equal(seen.size, 200);
});

test("invite codes are XXXXX-XXXXX and a typed code is tidied to that form", () => {
  const code = generateInviteCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  assert.equal(normalizeInviteCode(code), code);
  assert.equal(normalizeInviteCode(` ${code.toLowerCase().replace("-", " ")} `), code);
  assert.equal(normalizeInviteCode("abcde12345"), "ABCDE-12345");
  assert.equal(normalizeInviteCode("abcde-1234"), null);
  assert.equal(normalizeInviteCode("abcde-123456"), null);
  assert.equal(normalizeInviteCode(""), null);
  assert.equal(normalizeInviteCode(null), null);
  assert.equal(normalizeInviteCode(1234567890), null);
});

test("an invite stops working when revoked, expired or used up", () => {
  const now = new Date("2026-12-19T12:00:00Z");
  const good = { maxUses: 2, usedCount: 1, expiresAt: null, revokedAt: null };
  assert.equal(inviteError(good, now), null);
  assert.equal(inviteError({ ...good, expiresAt: new Date("2026-12-19T12:00:01Z") }, now), null);
  assert.notEqual(inviteError(null, now), null);
  assert.notEqual(inviteError(undefined, now), null);
  assert.notEqual(inviteError({ ...good, usedCount: 2 }, now), null);
  assert.notEqual(inviteError({ ...good, revokedAt: new Date("2026-12-01T00:00:00Z") }, now), null);
  assert.notEqual(inviteError({ ...good, expiresAt: new Date("2026-12-19T12:00:00Z") }, now), null);
});

test("settings fall back to invite only and the default limit", () => {
  assert.equal(parseSignupMode("open"), "open");
  for (const v of [undefined, null, "", "invite", "OPEN", "yes"]) assert.equal(parseSignupMode(v), "invite");
  assert.equal(parseLoginLimit("7"), 7);
  assert.equal(parseLoginLimit("100000"), MAX_LOGIN_LIMIT);
  for (const v of [undefined, null, "", "0", "-3", "abc"]) assert.equal(parseLoginLimit(v), DEFAULT_LOGIN_LIMIT);
  assert.equal(DEFAULT_LOGIN_LIMIT, 20);
});

test("who may create a game login", () => {
  const base = {
    signupMode: "invite" as const, isPrimaryNode: true, isAdmin: false,
    hasInviteAccess: false, loginCount: 0, limit: 20,
  };
  assert.equal(createBlock(base), "invite_required");
  assert.equal(createBlock({ ...base, hasInviteAccess: true }), null);
  assert.equal(createBlock({ ...base, isAdmin: true }), null);
  assert.equal(createBlock({ ...base, signupMode: "open" }), null);
  // Only the main node hands out ids, whoever asks.
  assert.equal(createBlock({ ...base, signupMode: "open", isPrimaryNode: false }), "not_primary");
  assert.equal(createBlock({ ...base, isAdmin: true, isPrimaryNode: false }), "not_primary");
  // The limit counts every linked login and applies to admins too.
  assert.equal(createBlock({ ...base, signupMode: "open", loginCount: 19 }), null);
  assert.equal(createBlock({ ...base, signupMode: "open", loginCount: 20 }), "limit_reached");
  assert.equal(createBlock({ ...base, isAdmin: true, loginCount: 25 }), "limit_reached");
  // Without access the invite is asked for first.
  assert.equal(createBlock({ ...base, loginCount: 20 }), "invite_required");
});

test("ids for our own logins start at the reserved range and count up", () => {
  assert.equal(OWN_ID_START, 100_000_000);
  assert.equal(nextOwnId(null), OWN_ID_START);
  assert.equal(nextOwnId(undefined), OWN_ID_START);
  assert.equal(nextOwnId(4_294_967_294), 4_294_967_295);
  assert.equal(nextOwnId(4_294_967_295), null);
  assert.equal(nextOwnId(0), OWN_ID_START);
  assert.equal(nextOwnId(2_500_000), OWN_ID_START); // an upstream id is never a base
  assert.equal(nextOwnId(OWN_ID_START), OWN_ID_START + 1);
  assert.equal(nextOwnId(OWN_ID_START + 41), OWN_ID_START + 42);
});

test("a name and password go upstream only when no login here owns that password", () => {
  const row = (source: string | null, managed = false) => ({ source, managed });
  // A name this site does not know, or only as an upstream login it does not manage.
  assert.equal(mayAskUpstream([]), true);
  assert.equal(mayAskUpstream([row("eqemu")]), true);
  assert.equal(mayAskUpstream([row("local")]), true);
  // Its password was set on this site: the upstream one proves nothing.
  assert.equal(mayAskUpstream([row("eqemu", true)]), false);
  assert.equal(mayAskUpstream([row("EQEMU ", true)]), false);
  assert.equal(mayAskUpstream([row("eqemu", true), row("eqdev", true)]), false);
  // Only one of our own logins has the name: a mistyped password for it stays here.
  assert.equal(mayAskUpstream([row("eqdev", true)]), false);
  assert.equal(mayAskUpstream([row("EqDev", true)]), false);
  // Both exist (the player also has an upstream account of that name): as for any saved upstream login.
  assert.equal(mayAskUpstream([row("eqdev", true), row("eqemu")]), true);
});

test("a site password for an upstream login waits for every login server", () => {
  const ok = { ready: true, waitingOn: [], notHeardFrom: [] };
  const node = (protocol: number | null, reportedSecondsAgo: number | null = 20, name = "node2") =>
    ({ name, protocol, reportedSecondsAgo });
  assert.deepEqual(sitePasswordReadiness(true, []), ok);
  assert.deepEqual(sitePasswordReadiness(true, [node(3)]), ok);
  assert.deepEqual(sitePasswordReadiness(true, [node(4)]), ok);
  // This node's own loginserver is older than its website (the minutes of an upgrade, or a rollback).
  assert.deepEqual(sitePasswordReadiness(false, []), {
    ready: false, waitingOn: ["the login server of this node"], notHeardFrom: [],
  });
  // A standby on an older release, or one that reported no protocol.
  assert.deepEqual(sitePasswordReadiness(true, [node(2)]), { ready: false, waitingOn: ["node2"], notHeardFrom: [] });
  assert.deepEqual(sitePasswordReadiness(true, [node(null)]), { ready: false, waitingOn: ["node2"], notHeardFrom: [] });
  assert.deepEqual(
    sitePasswordReadiness(false, [node(3), node(NaN, 20, "node3")]),
    { ready: false, waitingOn: ["the login server of this node", "node3"], notHeardFrom: [] }
  );
});

test("what a standby reported counts for a few minutes only", () => {
  const node = (reportedSecondsAgo: number | null, protocol: number | null = 3) =>
    ({ name: "node2", protocol, reportedSecondsAgo });
  const quiet = { ready: false, waitingOn: ["node2"], notHeardFrom: ["node2"] };
  assert.equal(sitePasswordReadiness(true, [node(0)]).ready, true);
  assert.equal(sitePasswordReadiness(true, [node(READINESS_MAX_AGE_SECONDS)]).ready, true);
  // Ready yesterday says nothing about today.
  assert.deepEqual(sitePasswordReadiness(true, [node(READINESS_MAX_AGE_SECONDS + 1)]), quiet);
  assert.deepEqual(sitePasswordReadiness(true, [node(86400)]), quiet);
  // Never reported at all.
  assert.deepEqual(sitePasswordReadiness(true, [node(null)]), quiet);
  assert.deepEqual(sitePasswordReadiness(true, [node(NaN)]), quiet);
  // A report dated well into the future is not trusted either; a little clock drift is.
  assert.deepEqual(sitePasswordReadiness(true, [node(-3600)]), quiet);
  assert.equal(sitePasswordReadiness(true, [node(-5)]).ready, true);
  // Quiet and outdated is reported as quiet: what it runs now is not known.
  assert.deepEqual(sitePasswordReadiness(true, [node(600, 2)]), quiet);
  // One quiet node holds everything back, however many are fine.
  assert.equal(
    sitePasswordReadiness(true, [{ name: "node3", protocol: 3, reportedSecondsAgo: 10 }, node(600)]).ready,
    false
  );
});

test("our own source is recognised however it is written", () => {
  assert.equal(isOwnSource("eqdev"), true);
  assert.equal(isOwnSource("EQDEV"), true);
  assert.equal(isOwnSource(" eqdev "), true);
  for (const other of ["eqemu", "local", "", null, undefined, "eqdev2"]) {
    assert.equal(isOwnSource(other), false);
  }
});

test("creation held: paused by .env, or waiting for reports after a start", () => {
  const base = {
    signupMode: "open" as const, isPrimaryNode: true, isAdmin: true,
    hasInviteAccess: true, loginCount: 0, limit: 20,
  };
  assert.equal(createBlock({ ...base, hold: "paused" }), "paused");
  assert.equal(createBlock({ ...base, hold: "starting" }), "starting");
  assert.equal(createBlock({ ...base, hold: null }), null);
  assert.equal(createBlock({ ...base, isPrimaryNode: false, hold: "paused" }), "not_primary");

  for (const v of ["1", "true", "YES", " on "]) assert.equal(creationPausedByEnv(v), true);
  for (const v of [undefined, null, "", "0", "false", "no", "paused"]) assert.equal(creationPausedByEnv(v), false);

  const start = 1_000_000;
  // A node that has not reported since the start: wait.
  assert.equal(waitsForReports({ startedAtMs: start, nowMs: start + 5_000, reportedAtMs: [start - 1, start + 1_000] }), true);
  assert.equal(waitsForReports({ startedAtMs: start, nowMs: start + 5_000, reportedAtMs: [null] }), true);
  // Everyone reported since: go.
  assert.equal(waitsForReports({ startedAtMs: start, nowMs: start + 5_000, reportedAtMs: [start + 1, start + 2] }), false);
  // No official nodes: go.
  assert.equal(waitsForReports({ startedAtMs: start, nowMs: start + 5_000, reportedAtMs: [] }), false);
  // A silent node holds creation for at most the wait.
  assert.equal(waitsForReports({ startedAtMs: start, nowMs: start + STARTUP_REPORT_WAIT_MS, reportedAtMs: [null] }), false);
});

test("highest site-made id among node reports", () => {
  assert.equal(highestReportedOwnId([]), 0);
  assert.equal(highestReportedOwnId([null, undefined, 0]), 0);
  assert.equal(highestReportedOwnId([OWN_ID_START + 45, OWN_ID_START + 40]), OWN_ID_START + 45);
  // Outside the range: not an id this site gave out.
  assert.equal(highestReportedOwnId([5, OWN_ID_MAX + 1, OWN_ID_START + 3]), OWN_ID_START + 3);
  assert.equal(nextOwnId(Math.max(OWN_ID_START + 40, highestReportedOwnId([OWN_ID_START + 45]))), OWN_ID_START + 46);
});
