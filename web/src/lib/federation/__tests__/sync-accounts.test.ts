// Which node's copy of a game login wins in the account sync. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { accountApplyMode, accountKey, managedFlag } from "../sync-accounts";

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
