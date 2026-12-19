// Which node's copy of a game login wins in the account sync. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  accountApplyMode,
  accountKey,
  managedFlag,
  normalizeSource,
  parsePasswordUpdate,
  parseSyncedAccount,
  planAccountWrite,
  staleLinkIds,
} from "../sync-accounts";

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

test("links the master no longer has are removed, within limits", () => {
  // Gone on the master, and an id the master could have given out.
  assert.deepEqual(staleLinkIds([1, 2, 4], [1, 2, 3, 4]), { ids: [3], refused: false });
  // A link made on this node has an id above the master's and is left alone.
  assert.deepEqual(staleLinkIds([1, 2, 4], [1, 2, 4, 100123]), { ids: [], refused: false });
  // An empty list from the master removes nothing.
  assert.deepEqual(staleLinkIds([], [1, 2, 3]), { ids: [], refused: false });
  // Up to 25 at once is always fine.
  const local = Array.from({ length: 30 }, (_, k) => k + 1);
  assert.equal(staleLinkIds([1, 2, 3, 4, 30], local).ids.length, 25);
  assert.equal(staleLinkIds([1, 2, 3, 4, 30], local).refused, false);
  // More than that and more than a quarter of the master's list: a cut-off list, not a decision.
  const many = Array.from({ length: 200 }, (_, k) => k + 1);
  const cut = staleLinkIds([1, 2, 3, 200], many);
  assert.equal(cut.refused, true);
  // A big list that lost a few is applied.
  const masterIds = many.filter((id) => id % 10 !== 0 || id === 200);
  const few = staleLinkIds(masterIds, many);
  assert.equal(few.refused, false);
  assert.equal(few.ids.length, 19);
});

test("a password update is taken only in its exact shape", () => {
  const good = { table: "login_accounts", row_id: 100000000, account_name: "Player", source_loginserver: "eqdev", password_hash: "$7$abc", managed: true };
  assert.deepEqual(parsePasswordUpdate(good), {
    rowId: 100000000, accountName: "Player", source: "eqdev", passwordHash: "$7$abc", managed: true,
  });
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
