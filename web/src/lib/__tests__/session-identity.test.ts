// Session identity check after a platform account relocation. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createIdentityChecker } from "../session-identity";
import { createRoleCheck, hasRole, roleChangeError } from "../admin-role";

test("a cookie whose id now names another account no longer matches", async () => {
  const users = new Map<number, string>([[5, "masteruser"], [100000, "localuser"]]);
  const check = createIdentityChecker(async (id) => users.get(id) ?? null);
  assert.equal(await check(5, "masteruser"), true);
  assert.equal(await check(5, "localuser"), false); // old cookie of the relocated account
  assert.equal(await check(100000, "localuser"), true);
});

test("a deleted account's cookie no longer matches; a DB error keeps the session", async () => {
  const missing = createIdentityChecker(async () => null);
  assert.equal(await missing(7, "anyone"), false);
  const broken = createIdentityChecker(async () => { throw new Error("db down"); });
  assert.equal(await broken(7, "anyone"), true);
});

test("by default every check reads the row, so a move or delete counts at once", async () => {
  let calls = 0;
  const users = new Map<number, string>([[5, "localuser"]]);
  const check = createIdentityChecker(async (id) => { calls++; return users.get(id) ?? null; });
  assert.equal(await check(5, "localuser"), true);
  users.set(5, "masteruser"); // sync moved the local account away from id 5
  assert.equal(await check(5, "localuser"), false);
  users.delete(5);
  assert.equal(await check(5, "masteruser"), false);
  assert.equal(calls, 3);
});

test("with a TTL, lookups are cached for it, errors are not", async () => {
  let t = 0;
  let calls = 0;
  let name = "alice";
  let fail = false;
  const check = createIdentityChecker(async () => {
    calls++;
    if (fail) throw new Error("x");
    return name;
  }, 30_000, () => t);
  assert.equal(await check(1, "alice"), true);
  name = "bob";
  t = 29_999;
  assert.equal(await check(1, "alice"), true);
  assert.equal(calls, 1);
  t = 30_000;
  assert.equal(await check(1, "alice"), false);
  assert.equal(calls, 2);
  fail = true;
  t = 60_000;
  assert.equal(await check(1, "alice"), true);
  assert.equal(await check(1, "alice"), true);
  assert.equal(calls, 4);
});

test("admin role is read on every check, never cached or taken from the cookie", async () => {
  const roles = new Map<number, string>([[1, "admin"], [2, "moderator"]]);
  let calls = 0;
  const check = createRoleCheck(async (id) => { calls++; return roles.get(id) ?? null; });
  assert.equal(await check(1, "admin"), "admin");
  assert.equal(await check(2, "admin"), null);
  assert.equal(await check(2, "moderator"), "moderator");
  assert.equal(await check(1, "moderator"), "admin");
  roles.set(1, "moderator"); // demoted while the 7-day cookie still says admin
  assert.equal(await check(1, "admin"), null);
  roles.delete(2); // removed
  assert.equal(await check(2, "moderator"), null);
  assert.equal(calls, 6);
});

test("role check fails closed", async () => {
  const broken = createRoleCheck(async () => { throw new Error("db down"); });
  assert.equal(await broken(1, "moderator"), null);
  const odd = createRoleCheck(async () => "superuser");
  assert.equal(await odd(1, "moderator"), null);
  const any = createRoleCheck(async () => "admin");
  assert.equal(await any(undefined, "moderator"), null);
  assert.equal(await any(0, "moderator"), null);
  assert.equal(hasRole(null, "moderator"), false);
});

test("only admins grant admin, nobody changes their own role", () => {
  // Moderator promoting themselves (the reported escalation).
  assert.ok(roleChangeError(2, "moderator", 2, "moderator", "admin"));
  // Admin changing their own role either way.
  assert.ok(roleChangeError(1, "admin", 1, "admin", "moderator"));
  assert.ok(roleChangeError(1, "admin", 1, "admin", null));
  // Moderator granting admin to someone else, or touching an admin.
  assert.ok(roleChangeError(2, "moderator", 3, null, "admin"));
  assert.ok(roleChangeError(2, "moderator", 3, "moderator", "admin"));
  assert.ok(roleChangeError(2, "moderator", 1, "admin", "moderator"));
  assert.ok(roleChangeError(2, "moderator", 1, "admin", null));
  // Non-admins cannot change anything.
  assert.ok(roleChangeError(4, null, 3, null, "moderator"));
  // Allowed.
  assert.equal(roleChangeError(1, "admin", 3, null, "admin"), null);
  assert.equal(roleChangeError(1, "admin", 3, "admin", null), null);
  assert.equal(roleChangeError(2, "moderator", 3, null, "moderator"), null);
  assert.equal(roleChangeError(2, "moderator", 3, "moderator", null), null);
});
