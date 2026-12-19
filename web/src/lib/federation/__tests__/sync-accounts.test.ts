// Which node's copy of a game login wins in the account sync. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  acceptsGameLogins,
  accountApplyMode,
  accountKey,
  managedFlag,
  normalizeSource,
  parsePasswordUpdate,
  parseRev,
  parseSyncedAccount,
  planAccountWrite,
  planLinkApply,
  removableLinkIds,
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

test("an older password never replaces a newer one", () => {
  // The master's full copy: taken unless this node already holds a newer one.
  assert.equal(revAllows("sync", 5, 4), true);
  assert.equal(revAllows("sync", 5, 5), true);
  assert.equal(revAllows("sync", 4, 5), false);
  // A push: only when it is newer, so the same push twice changes nothing
  // and two pushes in the wrong order end on the later one.
  assert.equal(revAllows("push", 6, 5), true);
  assert.equal(revAllows("push", 5, 5), false);
  assert.equal(revAllows("push", 4, 5), false);
  // A master too old to number its changes is taken as before.
  assert.equal(revAllows("sync", null, 9), true);
  assert.equal(revAllows("push", null, 9), true);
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
