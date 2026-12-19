// Who may change a world server row. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mayBeChangedBy, REGISTERED_HERE } from "../world-origin-rule";

test("a copy is changed only by the node it first came from", () => {
  assert.equal(mayBeChangedBy(2, 2), true);
  assert.equal(mayBeChangedBy(2, 3), false);
  assert.equal(mayBeChangedBy(3, 2), false);
});

test("a world registered here is changed by no other node, wherever it is connected", () => {
  assert.equal(REGISTERED_HERE, 0);
  for (const sender of [1, 2, 13]) {
    assert.equal(mayBeChangedBy(REGISTERED_HERE, sender), false);
  }
  // Not even by a sender that claims to be node 0.
  assert.equal(mayBeChangedBy(REGISTERED_HERE, 0), false);
});

test("a world with no origin on record is protected", () => {
  for (const sender of [0, 1, 2]) {
    assert.equal(mayBeChangedBy(null, sender), false);
    assert.equal(mayBeChangedBy(undefined, sender), false);
  }
});
