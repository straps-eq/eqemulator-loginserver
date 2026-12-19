// Which node's copy of a game login wins in the account sync. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { accountApplyMode, accountKey, managedFlag, parsePasswordUpdate, planAccountWrite } from "../sync-accounts";

test("the master's copy is always taken, with the flag when it sends one", () => {
  for (const source of ["eqemu", "eqdev", "local"]) {
    for (const localManaged of [false, true]) {
      assert.equal(accountApplyMode({ senderIsMaster: true, source, incomingManaged: true, localManaged }), "full");
      assert.equal(accountApplyMode({ senderIsMaster: true, source, incomingManaged: false, localManaged }), "full");
      // A master on a version before the flag: password as before, flag untouched.
      assert.equal(accountApplyMode({ senderIsMaster: true, source, incomingManaged: null, localManaged }), "legacy");
    }
  }
});

test("a peer's copy of an upstream login is taken as before", () => {
  assert.equal(accountApplyMode({ senderIsMaster: false, source: "eqemu", incomingManaged: false, localManaged: false }), "legacy");
  assert.equal(accountApplyMode({ senderIsMaster: false, source: "eqemu", incomingManaged: null, localManaged: false }), "legacy");
  assert.equal(accountApplyMode({ senderIsMaster: false, source: "local", incomingManaged: null, localManaged: false }), "legacy");
});

test("a peer never overwrites a login whose password is managed here", () => {
  // Our own login, even from a peer too old to know the flag (it could bring back a deleted one).
  assert.equal(accountApplyMode({ senderIsMaster: false, source: "eqdev", incomingManaged: null, localManaged: false }), "skip");
  assert.equal(accountApplyMode({ senderIsMaster: false, source: "eqdev", incomingManaged: true, localManaged: true }), "skip");
  // An upstream login whose password was set here: the peer may still hold the old hash.
  assert.equal(accountApplyMode({ senderIsMaster: false, source: "eqemu", incomingManaged: null, localManaged: true }), "skip");
  assert.equal(accountApplyMode({ senderIsMaster: false, source: "eqemu", incomingManaged: false, localManaged: true }), "skip");
  // A peer claiming a login is managed does not get to set its password.
  assert.equal(accountApplyMode({ senderIsMaster: false, source: "eqemu", incomingManaged: true, localManaged: false }), "skip");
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

test("logins are matched by source and name without regard to case", () => {
  assert.equal(accountKey("eqdev", "Player"), accountKey("eqdev", "PLAYER"));
  assert.notEqual(accountKey("eqdev", "Player"), accountKey("eqemu", "Player"));
  assert.equal(accountKey(null, "Player"), accountKey("local", "player"));
  assert.equal(accountKey("", "Player"), accountKey("local", "player"));
});

test("a login the receiver already holds under the same id is updated in place", () => {
  for (const senderIsMaster of [true, false]) {
    for (const receiverIsMaster of [true, false]) {
      assert.deepEqual(
        planAccountWrite({ senderIsMaster, receiverIsMaster, incomingId: 50, localIdForIdentity: 50, idHeldByOther: false }),
        { action: "update", relocateOccupant: false }
      );
    }
  }
});

test("a new login is inserted when its id is free", () => {
  for (const senderIsMaster of [true, false]) {
    for (const receiverIsMaster of [true, false]) {
      assert.deepEqual(
        planAccountWrite({ senderIsMaster, receiverIsMaster, incomingId: 50, localIdForIdentity: null, idHeldByOther: false }),
        { action: "insert", relocateOccupant: false }
      );
    }
  }
});

test("an id held by a different login is never overwritten", () => {
  // A standby taking the master's copy moves its own row out of the way first.
  assert.deepEqual(
    planAccountWrite({ senderIsMaster: true, receiverIsMaster: false, incomingId: 50, localIdForIdentity: null, idHeldByOther: true }),
    { action: "insert", relocateOccupant: true }
  );
  // Everyone else leaves both rows alone.
  for (const [senderIsMaster, receiverIsMaster] of [[false, true], [false, false], [true, true]]) {
    assert.deepEqual(
      planAccountWrite({ senderIsMaster, receiverIsMaster, incomingId: 50, localIdForIdentity: null, idHeldByOther: true }),
      { action: "conflict", relocateOccupant: false }
    );
  }
});

test("the same login under another id: only a standby takes the master's id", () => {
  assert.deepEqual(
    planAccountWrite({ senderIsMaster: true, receiverIsMaster: false, incomingId: 50, localIdForIdentity: 77, idHeldByOther: false }),
    { action: "remap", relocateOccupant: false }
  );
  assert.deepEqual(
    planAccountWrite({ senderIsMaster: true, receiverIsMaster: false, incomingId: 50, localIdForIdentity: 77, idHeldByOther: true }),
    { action: "remap", relocateOccupant: true }
  );
  for (const idHeldByOther of [true, false]) {
    // The master never renumbers its own logins because a peer says so.
    assert.deepEqual(
      planAccountWrite({ senderIsMaster: false, receiverIsMaster: true, incomingId: 50, localIdForIdentity: 77, idHeldByOther }),
      { action: "conflict", relocateOccupant: false }
    );
    assert.deepEqual(
      planAccountWrite({ senderIsMaster: false, receiverIsMaster: false, incomingId: 50, localIdForIdentity: 77, idHeldByOther }),
      { action: "conflict", relocateOccupant: false }
    );
  }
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
