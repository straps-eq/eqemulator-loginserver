// Which node's copy of a game login wins in the account sync. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  acceptsGameLogins,
  accountApplyMode,
  accountKey,
  managedFlag,
  MAX_REV,
  nodesNotCovered,
  normalizeSource,
  parseCredentialReport,
  parsePasswordUpdate,
  parseRev,
  parseServerList,
  parseSyncedAccount,
  passwordOrderOf,
  planAccountWrite,
  planLinkApply,
  readRev,
  recoveryFloor,
  removableLinkIds,
  removableLinks,
  revAllows,
} from "../sync-accounts";

test("game logins are taken by a standby from the master, and by nobody else", () => {
  assert.equal(acceptsGameLogins({ selfIsMaster: false, senderIsMaster: true, senderTier: "official" }), true);
  assert.equal(acceptsGameLogins({ selfIsMaster: false, senderIsMaster: true }), true);
  // The master takes them from no one, whatever the sender says it is.
  assert.equal(acceptsGameLogins({ selfIsMaster: true, senderIsMaster: true, senderTier: "official" }), false);
  assert.equal(acceptsGameLogins({ selfIsMaster: true, senderIsMaster: false, senderTier: "official" }), false);
  // A standby takes them from no other standby.
  assert.equal(acceptsGameLogins({ selfIsMaster: false, senderIsMaster: false, senderTier: "official" }), false);
  // A node that does not know its own role yet takes nothing.
  assert.equal(acceptsGameLogins({ selfIsMaster: null, senderIsMaster: true, senderTier: "official" }), false);
  // A mesh node holds no logins to give.
  assert.equal(acceptsGameLogins({ selfIsMaster: false, senderIsMaster: true, senderTier: "mesh" }), false);
});

test("a password's number is a whole number from 0 up, or not there", () => {
  assert.equal(parseRev(0), 0);
  assert.equal(parseRev(7), 7);
  assert.equal(parseRev(4294967295), 4294967295);
  for (const bad of [-1, 1.5, NaN, 4294967296, "7", null, undefined, [7], {}]) {
    assert.equal(parseRev(bad), null);
  }
});

const held = (rev: number, managed = false, disabled = false) => ({ rev, managed, disabled });

test("an older password never replaces a newer one", () => {
  // The master's full copy: taken unless this node already holds a newer one.
  assert.equal(revAllows("sync", 5, held(4)), true);
  assert.equal(revAllows("sync", 5, held(5)), true);
  assert.equal(revAllows("sync", 4, held(5)), false);
  // The master's copy also says a login is switched on again.
  assert.equal(revAllows("sync", 6, held(5, true, true)), true);
  // A push: only when it is newer, so the same push twice changes nothing
  // and two pushes in the wrong order end on the later one.
  assert.equal(revAllows("push", 6, held(5)), true);
  assert.equal(revAllows("push", 5, held(5)), false);
  assert.equal(revAllows("push", 4, held(5)), false);
  // A push never lands on a login that is switched off.
  assert.equal(revAllows("push", 9, held(5, false, true)), false);
});

test("a password with no number is taken only for a login that has none either", () => {
  for (const kind of ["sync", "push"] as const) {
    // What a master too old to count knows about: never numbered, not set on
    // the website, switched on.
    assert.equal(revAllows(kind, null, held(0)), true);
    // A numbered password is never replaced by one without a number.
    assert.equal(revAllows(kind, null, held(1)), false);
    assert.equal(revAllows(kind, null, held(9)), false);
    // Nor one set on the website, nor a login that is switched off.
    assert.equal(revAllows(kind, null, held(0, true)), false);
    assert.equal(revAllows(kind, null, held(0, false, true)), false);
    assert.equal(revAllows(kind, null, held(0, true, true)), false);
  }
});

test("a number that is there but unusable is not the same as no number", () => {
  assert.deepEqual(readRev(undefined), { state: "absent" });
  assert.deepEqual(readRev(null), { state: "absent" });
  assert.deepEqual(readRev(0), { state: "numbered", rev: 0 });
  assert.deepEqual(readRev(12), { state: "numbered", rev: 12 });
  assert.deepEqual(readRev(MAX_REV), { state: "numbered", rev: MAX_REV });
  for (const bad of [-1, 1.5, NaN, MAX_REV + 1, "7", "", [7], {}, true, false]) {
    assert.deepEqual(readRev(bad), { state: "invalid" }, `value ${JSON.stringify(bad)}`);
  }
});

test("a node's report on its passwords is read strictly", () => {
  assert.deepEqual(parseCredentialReport({ max_rev: 7, held_back: 0, own_id_max: 100000004 }), { maxRev: 7, heldBack: 0, ownIdMax: 100000004 });
  // The count of logins kept back and the id mark may be missing.
  assert.deepEqual(parseCredentialReport({ max_rev: 0 }), { maxRev: 0, heldBack: null, ownIdMax: null });
  assert.deepEqual(parseCredentialReport({ max_rev: 3, held_back: -1, own_id_max: "9" }), { maxRev: 3, heldBack: null, ownIdMax: null });
  for (const bad of [null, undefined, 7, "x", [], {}, { max_rev: "7" }, { max_rev: -1 }, { max_rev: 1.5 }, { max_rev: MAX_REV + 1 }]) {
    assert.equal(parseCredentialReport(bad), null);
  }
});

test("after a restore the master's new number is above every number a node holds", () => {
  const now = 1_800_000_000;
  // Nobody ahead: the time decides, and it is above the master's own counter.
  assert.deepEqual(recoveryFloor({ ownMaxRev: 41, nowSeconds: now, peers: [{ name: "node2", maxRev: 57 }] }), { floor: now, ignored: [] });
  // A standby that is ahead of the clock (it was put in front before).
  assert.deepEqual(
    recoveryFloor({ ownMaxRev: 41, nowSeconds: now, peers: [{ name: "node2", maxRev: now + 500 }, { name: "node3", maxRev: 3 }] }),
    { floor: now + 501, ignored: [] }
  );
  // The master's own counter is ahead of the clock.
  assert.deepEqual(recoveryFloor({ ownMaxRev: now + 9, nowSeconds: now, peers: [] }), { floor: now + 10, ignored: [] });
  // A node that never reported takes no part.
  assert.deepEqual(recoveryFloor({ ownMaxRev: 1, nowSeconds: now, peers: [{ name: "quiet", maxRev: null }] }), { floor: now, ignored: [] });
  // A report that cannot be real does not use the numbers up, and is named.
  assert.deepEqual(
    recoveryFloor({ ownMaxRev: 1, nowSeconds: now, peers: [{ name: "odd", maxRev: MAX_REV }, { name: "node2", maxRev: now + 2 }] }),
    { floor: now + 3, ignored: ["odd"] }
  );
  assert.deepEqual(recoveryFloor({ ownMaxRev: 1, nowSeconds: now, peers: [{ name: "odd", maxRev: -4 }] }), { floor: now, ignored: ["odd"] });
});

test("a standby reports nothing newer, is ahead, has or has not taken a recovery, or is not known", () => {
  const fresh = { reportedSecondsAgo: 20 };
  assert.equal(passwordOrderOf(50, { maxRev: 50, heldBack: 0, ...fresh }), "no_newer");
  assert.equal(passwordOrderOf(50, { maxRev: 12, heldBack: null, ...fresh }), "no_newer");
  // It kept logins back at its last sync, or holds a number the master never gave out.
  assert.equal(passwordOrderOf(50, { maxRev: 50, heldBack: 3, ...fresh }), "ahead");
  assert.equal(passwordOrderOf(50, { maxRev: 51, heldBack: 0, ...fresh }), "ahead");
  // No report, or an old one, says nothing.
  assert.equal(passwordOrderOf(50, { maxRev: null, heldBack: null, ...fresh }), "unknown");
  assert.equal(passwordOrderOf(50, { maxRev: 50, heldBack: 0, reportedSecondsAgo: null }), "unknown");
  assert.equal(passwordOrderOf(50, { maxRev: 50, heldBack: 0, reportedSecondsAgo: 181 }), "unknown");
  assert.equal(passwordOrderOf(50, { maxRev: 50, heldBack: 0, reportedSecondsAgo: 180 }), "no_newer");
  assert.equal(passwordOrderOf(50, { maxRev: 50, heldBack: 0, reportedSecondsAgo: -300 }), "unknown");
  assert.equal(passwordOrderOf(50, { maxRev: 99, heldBack: 5, reportedSecondsAgo: 600 }), "unknown");
  // After a recovery that gave every login 40: a node still below it has not
  // applied a sync since; one at or above it has.
  assert.equal(passwordOrderOf(50, { maxRev: 39, heldBack: 0, ...fresh }, 180, 40), "recovery_pending");
  assert.equal(passwordOrderOf(50, { maxRev: 40, heldBack: 0, ...fresh }, 180, 40), "recovery_reported");
  assert.equal(passwordOrderOf(50, { maxRev: 47, heldBack: 0, ...fresh }, 180, 40), "recovery_reported");
  // A node that does not say how many it kept back is not counted as done.
  assert.equal(passwordOrderOf(50, { maxRev: 47, heldBack: null, ...fresh }, 180, 40), "recovery_pending");
  // Ahead and not known win over the recovery state.
  assert.equal(passwordOrderOf(50, { maxRev: 40, heldBack: 2, ...fresh }, 180, 40), "ahead");
  assert.equal(passwordOrderOf(50, { maxRev: 40, heldBack: 0, reportedSecondsAgo: 900 }, 180, 40), "unknown");
});

test("a recovery covers only the nodes that reported just now", () => {
  const names = (list: Array<{ name: string }>) => list.map((p) => p.name);
  assert.deepEqual(names(nodesNotCovered([
    { name: "a", maxRev: 5, heldBack: 0, ownIdMax: 0, reportedSecondsAgo: 10 },
    { name: "b", maxRev: null, heldBack: 0, ownIdMax: 0, reportedSecondsAgo: 10 },
    { name: "c", maxRev: 5, heldBack: 0, ownIdMax: 0, reportedSecondsAgo: null },
    { name: "d", maxRev: 5, heldBack: 0, ownIdMax: 0, reportedSecondsAgo: 181 },
    { name: "e", maxRev: 0, heldBack: 3, ownIdMax: 100000004, reportedSecondsAgo: 180 },
    // A report without the id mark, or with one outside the range, is not complete.
    { name: "f", maxRev: 5, heldBack: 0, ownIdMax: null, reportedSecondsAgo: 10 },
    { name: "g", maxRev: 5, heldBack: 0, ownIdMax: 12, reportedSecondsAgo: 10 },
    // A number further ahead than a year is not believable.
    { name: "h", maxRev: 1_000_000 + 400 * 86400, heldBack: 0, ownIdMax: 0, reportedSecondsAgo: 10 },
    // Fresh, with the other two numbers, but no held-back count (before its first sync): not complete.
    { name: "i", maxRev: 5, heldBack: null, ownIdMax: 0, reportedSecondsAgo: 10 },
  ], 180, 1_000_000)), ["b", "c", "d", "f", "g", "h", "i"]);
  assert.deepEqual(nodesNotCovered([]), []);
  // The recovery itself: a node whose sync is paused has no held-back count
  // but still reports its highest number and id, and counts.
  const range = { start: 100_000_000, span: 4_294_967_296 - 100_000_000 };
  assert.deepEqual(names(nodesNotCovered([
    { name: "paused", maxRev: 5, heldBack: null, ownIdMax: 100000045, reportedSecondsAgo: 10 },
    { name: "stale", maxRev: 5, heldBack: null, ownIdMax: 100000045, reportedSecondsAgo: 500 },
    { name: "noid", maxRev: 5, heldBack: null, ownIdMax: null, reportedSecondsAgo: 10 },
  ], 180, 1_000_000, range, { requireHeldBack: false })), ["stale", "noid"]);
});

test("the loginserver's empty server list is no worlds, not unknown", () => {
  assert.deepEqual(parseServerList(200, '{"message":"There were no results found"}'), []);
  assert.deepEqual(parseServerList(200, "null"), []);
  assert.deepEqual(parseServerList(200, '[{"server_short_name":"a"}]'), [{ server_short_name: "a" }]);
  assert.equal(parseServerList(200, '{"message":"something else"}'), null);
  assert.equal(parseServerList(200, '{"message":"There were no results found","x":1}'), null);
  assert.equal(parseServerList(200, "not json"), null);
  assert.equal(parseServerList(401, '{"message":"There were no results found"}'), null);
  assert.equal(parseServerList(undefined, "[]"), null);
  assert.deepEqual(parseServerList(200, "[]"), []);
  // An entry that is not a world with a short name: not understood.
  assert.equal(parseServerList(200, '[{"server_short_name":"a"},{"x":1}]'), null);
  assert.equal(parseServerList(200, '[{"server_short_name":""}]'), null);
  assert.equal(parseServerList(200, '[1]'), null);
});

test("a standby takes the master's copy, with the flag when it sends one", () => {
  assert.equal(accountApplyMode({ senderIsMaster: true, receiverIsMaster: false, incomingManaged: true }), "full");
  assert.equal(accountApplyMode({ senderIsMaster: true, receiverIsMaster: false, incomingManaged: false }), "full");
  // A master on a version before the flag: password as before, flag untouched.
  assert.equal(accountApplyMode({ senderIsMaster: true, receiverIsMaster: false, incomingManaged: null }), "legacy");
});

test("no login is ever taken from a node that is not the master", () => {
  for (const receiverIsMaster of [true, false]) {
    for (const incomingManaged of [true, false, null]) {
      assert.equal(accountApplyMode({ senderIsMaster: false, receiverIsMaster, incomingManaged }), "skip");
    }
  }
});

test("the master takes no login from anyone, whatever the sender says it is", () => {
  for (const incomingManaged of [true, false, null]) {
    assert.equal(accountApplyMode({ senderIsMaster: true, receiverIsMaster: true, incomingManaged }), "skip");
  }
});

test("the flag is read from 0/1, booleans, or left unknown", () => {
  assert.equal(managedFlag(1), true);
  assert.equal(managedFlag(true), true);
  assert.equal(managedFlag("1"), true);
  assert.equal(managedFlag(0), false);
  assert.equal(managedFlag(false), false);
  assert.equal(managedFlag("0"), false);
  assert.equal(managedFlag(undefined), null);
  assert.equal(managedFlag(null), null);
});

test("logins are matched by source and name the way the database compares them", () => {
  assert.equal(accountKey("eqdev", "Player"), accountKey("eqdev", "PLAYER"));
  assert.notEqual(accountKey("eqdev", "Player"), accountKey("eqemu", "Player"));
  assert.equal(accountKey(null, "Player"), accountKey("local", "player"));
  assert.equal(accountKey("", "Player"), accountKey("local", "player"));
  // Case and trailing spaces do not make a second source or a second name.
  assert.equal(accountKey("EQDEV", "Player"), accountKey("eqdev", "Player"));
  assert.equal(accountKey("eqdev ", "Player "), accountKey("eqdev", "Player"));
  assert.equal(normalizeSource("EQDEV "), "eqdev");
  assert.equal(normalizeSource(" EqEmu"), "eqemu");
  for (const none of ["", "   ", null, undefined, 5, ["eqdev"]]) {
    assert.equal(normalizeSource(none), "local");
  }
});

test("an incoming login row is taken only when the table can hold it", () => {
  const good = { id: 2500001, account_name: "Player", source_loginserver: "eqemu", account_password: "$7$abc" };
  assert.deepEqual(parseSyncedAccount(good), { id: 2500001, name: "Player", source: "eqemu" });
  // A row without a source is a "local" one, as the table default says.
  assert.equal(parseSyncedAccount({ ...good, source_loginserver: null })?.source, "local");
  assert.equal(parseSyncedAccount({ ...good, source_loginserver: undefined })?.source, "local");
  assert.equal(parseSyncedAccount({ ...good, source_loginserver: "" })?.source, "local");
  // The id comes as a number or as digits; it is never made up here.
  assert.equal(parseSyncedAccount({ ...good, id: "2500001" })?.id, 2500001);
  for (const id of [0, -1, 1.5, NaN, null, undefined, "", "abc", 4294967296]) {
    assert.equal(parseSyncedAccount({ ...good, id }), null);
  }
  for (const account_name of ["", null, undefined, 7, ["Player"], "x".repeat(51)]) {
    assert.equal(parseSyncedAccount({ ...good, account_name }), null);
  }
  for (const source_loginserver of [7, ["eqemu"], {}, "x".repeat(65)]) {
    assert.equal(parseSyncedAccount({ ...good, source_loginserver }), null);
  }
  for (const account_password of [null, undefined, 7, ["$7$abc"]]) {
    assert.equal(parseSyncedAccount({ ...good, account_password }), null);
  }
});

test("a login the standby already holds under the master's id is updated in place", () => {
  assert.equal(planAccountWrite({ incomingId: 50, localIdForIdentity: 50, idHeldByOther: false }), "update");
});

test("a new login is inserted when its id is free", () => {
  assert.equal(planAccountWrite({ incomingId: 50, localIdForIdentity: null, idHeldByOther: false }), "insert");
});

test("the same login under another id takes the master's id when that id is free", () => {
  assert.equal(planAccountWrite({ incomingId: 50, localIdForIdentity: 77, idHeldByOther: false }), "remap");
});

test("an id held by a different login is a conflict: nothing is moved, no id is made up", () => {
  assert.equal(planAccountWrite({ incomingId: 50, localIdForIdentity: null, idHeldByOther: true }), "conflict");
  assert.equal(planAccountWrite({ incomingId: 50, localIdForIdentity: 77, idHeldByOther: true }), "conflict");
});

const MASTER = 1;
const link = (id: number, platformAccountId: number, loginAccountId: number, receivedFrom: number | null = null) =>
  ({ id, platformAccountId, loginAccountId, receivedFrom });

test("a link the standby already has under the master's id is updated in place", () => {
  const plan = planLinkApply({
    master: { id: 10, platformAccountId: 7, loginAccountId: 500 },
    byId: link(10, 7, 500, MASTER),
    byLogin: link(10, 7, 500, MASTER),
    masterNodeId: MASTER,
  });
  assert.deepEqual(plan, { remove: [], move: [], write: "update", sameOwner: true });
});

test("a link that changed owner on the master is updated, and the old owner's proof does not carry over", () => {
  const plan = planLinkApply({
    master: { id: 10, platformAccountId: 8, loginAccountId: 500 },
    byId: link(10, 7, 500, MASTER),
    byLogin: link(10, 7, 500, MASTER),
    masterNodeId: MASTER,
  });
  assert.deepEqual(plan, { remove: [], move: [], write: "update", sameOwner: false });
});

test("a login unlinked and linked again on the master: the old row goes, the new one is written", () => {
  // The master removed link 10 and made link 11 for the same login. The
  // standby still holds 10. One link per login: 10 has to go before 11 fits.
  const plan = planLinkApply({
    master: { id: 11, platformAccountId: 8, loginAccountId: 500 },
    byId: null,
    byLogin: link(10, 7, 500, MASTER),
    masterNodeId: MASTER,
  });
  assert.deepEqual(plan, { remove: [10], move: [], write: "insert", sameOwner: false });
});

test("a link made on the standby for the same login gives way to the master's", () => {
  const plan = planLinkApply({
    master: { id: 11, platformAccountId: 8, loginAccountId: 500 },
    byId: null,
    byLogin: link(100200, 7, 500, null),
    masterNodeId: MASTER,
  });
  assert.deepEqual(plan, { remove: [100200], move: [], write: "insert", sameOwner: false });
});

test("the master's link id held here by another login's link", () => {
  // Taken from the master earlier: no longer what the master has under that id.
  assert.deepEqual(
    planLinkApply({
      master: { id: 11, platformAccountId: 8, loginAccountId: 500 },
      byId: link(11, 3, 900, MASTER),
      byLogin: null,
      masterNodeId: MASTER,
    }),
    { remove: [11], move: [], write: "insert", sameOwner: false }
  );
  // Made on this node: it keeps existing, under an id of its own.
  assert.deepEqual(
    planLinkApply({
      master: { id: 11, platformAccountId: 8, loginAccountId: 500 },
      byId: link(11, 3, 900, null),
      byLogin: null,
      masterNodeId: MASTER,
    }),
    { remove: [], move: [11], write: "insert", sameOwner: false }
  );
  // Both at once: the login's old link and the row in the way.
  assert.deepEqual(
    planLinkApply({
      master: { id: 11, platformAccountId: 8, loginAccountId: 500 },
      byId: link(11, 3, 900, MASTER),
      byLogin: link(10, 7, 500, MASTER),
      masterNodeId: MASTER,
    }),
    { remove: [10, 11], move: [], write: "insert", sameOwner: false }
  );
});

test("links the master no longer has are removed only from the ones it sent, within limits", () => {
  // Gone on the master, whatever its id: the highest one too.
  assert.deepEqual(removableLinkIds([1, 2], [1, 2, 3]), { ids: [3], refused: false });
  assert.deepEqual(removableLinkIds([1, 2, 4], [1, 2, 3, 4]), { ids: [3], refused: false });
  // Only rows taken from the master are looked at: the caller passes no others.
  assert.deepEqual(removableLinkIds([1, 2, 4], [1, 2, 4]), { ids: [], refused: false });
  // Up to 25 at once is always fine.
  const thirty = Array.from({ length: 30 }, (_, k) => k + 1);
  const most = removableLinkIds([1, 2, 3, 4, 30], thirty);
  assert.equal(most.ids.length, 25);
  assert.equal(most.refused, false);
  // 26 of 30 is more than 25 and more than a quarter: a list cut short, not decisions.
  const cut = removableLinkIds([1, 2, 3, 30], thirty);
  assert.equal(cut.ids.length, 26);
  assert.equal(cut.refused, true);
  // 26 of 200 is more than 25 but not more than a quarter (50): applied.
  const many = Array.from({ length: 200 }, (_, k) => k + 1);
  const some = removableLinkIds(many.slice(26), many);
  assert.equal(some.ids.length, 26);
  assert.equal(some.refused, false);
  // 51 of 200 is more than both: refused.
  const tooMany = removableLinkIds(many.slice(51), many);
  assert.equal(tooMany.ids.length, 51);
  assert.equal(tooMany.refused, true);
  // An empty list from the master is refused once it would remove more than that.
  assert.equal(removableLinkIds([], many).refused, true);
  assert.deepEqual(removableLinkIds([], [1, 2, 3]), { ids: [1, 2, 3], refused: false });
});

test("a link the master replaced stays until the master's new link is stored here", () => {
  const received = [
    { id: 1, loginAccountId: 501 },
    { id: 2, loginAccountId: 502 },
    { id: 7, loginAccountId: 503 },
  ];
  // The master replaced link 7 by link 90 for login 503, and 90 could not be
  // written in this pass: 7 stays.
  assert.deepEqual(removableLinks([1, 2, 90], received, new Set([503])), { ids: [], waiting: 1, refused: false });
  // Once 90 is stored, nothing is waiting and 7 goes.
  assert.deepEqual(removableLinks([1, 2, 90], received, new Set()), { ids: [7], waiting: 0, refused: false });
  // A login that waits does not protect another login's link.
  assert.deepEqual(removableLinks([1, 90], received, new Set([503])), { ids: [2], waiting: 1, refused: false });
  // A link that is still on the master's list is never a candidate, waiting or not.
  assert.deepEqual(removableLinks([1, 2, 7], received, new Set([501, 503])), { ids: [], waiting: 0, refused: false });
  // The limit counts what would really go.
  const many = Array.from({ length: 40 }, (_, k) => ({ id: k + 1, loginAccountId: 1000 + k }));
  assert.equal(removableLinks([], many, new Set()).refused, true);
  const waitingFor = new Set(many.slice(0, 20).map((r) => r.loginAccountId));
  const part = removableLinks([], many, waitingFor);
  assert.equal(part.ids.length, 20);
  assert.equal(part.waiting, 20);
  assert.equal(part.refused, false);
});

test("a password update is taken only in its exact shape", () => {
  const good = { table: "login_accounts", row_id: 100000000, account_name: "Player", source_loginserver: "eqdev", password_hash: "$7$abc", managed: true };
  assert.deepEqual(parsePasswordUpdate(good), {
    rowId: 100000000, accountName: "Player", source: "eqdev", passwordHash: "$7$abc", managed: true, rev: null,
  });
  // The change's number is optional (an older master sends none) and exact when sent.
  assert.equal(parsePasswordUpdate({ ...good, rev: 4 })?.rev, 4);
  assert.equal(parsePasswordUpdate({ ...good, rev: 0 })?.rev, 0);
  for (const rev of ["4", -1, 1.5, NaN, null, [4], 4294967296]) {
    assert.equal(parsePasswordUpdate({ ...good, rev }), null);
  }
  // The flag is optional and off unless it is exactly true.
  assert.equal(parsePasswordUpdate({ ...good, managed: undefined })?.managed, false);
  assert.equal(parsePasswordUpdate({ ...good, managed: false })?.managed, false);

  // Values that only print as the table name.
  for (const table of [["login_accounts"], { toString: () => "login_accounts" }, "login_server_admins", "LOGIN_ACCOUNTS", "", null, undefined, 1]) {
    assert.equal(parsePasswordUpdate({ ...good, table }), null);
  }
  for (const row_id of ["100000000", 0, -1, 1.5, NaN, null, undefined, [5]]) {
    assert.equal(parsePasswordUpdate({ ...good, row_id }), null);
  }
  for (const account_name of ["", null, undefined, 7, ["Player"], "x".repeat(51)]) {
    assert.equal(parsePasswordUpdate({ ...good, account_name }), null);
  }
  for (const source_loginserver of ["", null, undefined, 7, ["eqdev"], "x".repeat(65)]) {
    assert.equal(parsePasswordUpdate({ ...good, source_loginserver }), null);
  }
  for (const password_hash of ["", null, undefined, 7, ["$7$abc"], { length: 5 }, "x".repeat(513)]) {
    assert.equal(parsePasswordUpdate({ ...good, password_hash }), null);
  }
  for (const managed of [1, "true", "1", null, []]) {
    assert.equal(parsePasswordUpdate({ ...good, managed }), null);
  }
  for (const raw of [null, undefined, "login_accounts", 5, [good], []]) {
    assert.equal(parsePasswordUpdate(raw), null);
  }
});
