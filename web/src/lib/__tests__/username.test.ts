// Names of EQEmulator.dev accounts. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { USERNAME_MAX, displacedUsername, usernameError } from "../username";

test("ordinary names are accepted", () => {
  for (const name of ["Straps", "abc", "Old_Man_Fizzle", "x9_", "a".repeat(USERNAME_MAX)]) {
    assert.equal(usernameError(name), null, name);
  }
});

test("length, characters and first letter are checked", () => {
  for (const name of ["", "ab", "a".repeat(USERNAME_MAX + 1), "two words", "dash-ed", "é" + "clair", "name@mail", "<b>bold", "1abc", "_abc", "abc\n"]) {
    assert.notEqual(usernameError(name), null, JSON.stringify(name));
  }
});

test("names that pass for the site are refused, dressed up or not", () => {
  for (const name of ["admin", "Admin", "ADMIN_1", "a_d_m_i_n", "Support42", "EQEmulator", "eqemulator_dev"]) {
    assert.equal(usernameError(name), "That username is reserved.", name);
  }
  assert.equal(usernameError("Adminira"), null);
});

test("a displaced name keeps its start, names the account and fits the column", () => {
  assert.equal(displacedUsername("Fizzle", 100003, "a1b2"), "Fizzle_100003_a1b2");
  const long = displacedUsername("n".repeat(50), 4294967295, "a1b2");
  assert.equal(long.length, 50);
  assert.ok(long.endsWith("_4294967295_a1b2"));
});
