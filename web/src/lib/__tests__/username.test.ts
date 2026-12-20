// Site username rules. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { displacedUsername, normalizeUsername, usernameProblem } from "../username";

test("accepts plain names", () => {
  assert.equal(usernameProblem("Straps"), null);
  assert.equal(usernameProblem("Richard_K"), null);
  assert.equal(usernameProblem("abc"), null);
  assert.equal(usernameProblem("a".repeat(25)), null);
});

test("refuses bad length and characters", () => {
  assert.equal(usernameProblem("ab"), "length");
  assert.equal(usernameProblem("a".repeat(26)), "length");
  assert.equal(usernameProblem("has space"), "characters");
  assert.equal(usernameProblem("dash-name"), "characters");
  assert.equal(usernameProblem("ünï"), "characters");
});

test("refuses reserved and staff-looking names without case", () => {
  assert.equal(usernameProblem("Admin"), "reserved");
  assert.equal(usernameProblem("EQEMU"), "reserved");
  assert.equal(usernameProblem("TheAdmin_1"), "reserved");
  assert.equal(usernameProblem("EQEmulator_Team"), "reserved");
});

test("normalize trims and rejects non-strings", () => {
  assert.equal(normalizeUsername("  Bob  "), "Bob");
  assert.equal(normalizeUsername(42), "");
  assert.equal(normalizeUsername(undefined), "");
});

test("displaced name keeps within the column and differs from the original", () => {
  assert.equal(displacedUsername("Bob", 12, "ab12"), "Bob_12_ab12");
  const long = displacedUsername("x".repeat(50), 4294967295, "ffff");
  assert.equal(long.length, 50);
  assert.ok(long.endsWith("_4294967295_ffff"));
});
