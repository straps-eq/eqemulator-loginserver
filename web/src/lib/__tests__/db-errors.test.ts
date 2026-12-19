// Telling a duplicate key from every other database error. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { isDuplicateEntry } from "../db-errors";

test("a duplicate key is known by its code, bare or wrapped", () => {
  assert.equal(isDuplicateEntry({ code: "ER_DUP_ENTRY", errno: 1062 }), true);
  assert.equal(isDuplicateEntry({ errno: 1062 }), true);
  assert.equal(isDuplicateEntry(Object.assign(new Error("Failed query"), { cause: { code: "ER_DUP_ENTRY" } })), true);
  assert.equal(isDuplicateEntry(Object.assign(new Error("Failed query"), { cause: { errno: 1062 } })), true);
});

test("the wording of an error decides nothing", () => {
  assert.equal(isDuplicateEntry(new Error("Duplicate entry 'x' for key 'uq'")), false);
  assert.equal(isDuplicateEntry({ code: "ER_LOCK_DEADLOCK", errno: 1213, message: "Duplicate" }), false);
  assert.equal(isDuplicateEntry({ cause: "ER_DUP_ENTRY" }), false);
  for (const other of [null, undefined, "ER_DUP_ENTRY", 1062, {}, { cause: null }]) {
    assert.equal(isDuplicateEntry(other), false);
  }
});
