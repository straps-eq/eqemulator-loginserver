// Peer-side id translation in applyFullDataSync. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { buildAdminIdMap, remapAdminId, pickServerWinners, serverNameKey, sameAdminHash, pickAdminPrimaries, isForeignOwner, planWsAdminLinks, profileWaitsForOwner, normalizeProfileTags, readIdSet } from "../sync-remap";
import { computeStableCollectionHashes } from "../sync-hash";

test("admin ids are translated through the rows applied in the same sync", () => {
  const map = buildAdminIdMap([
    { sourceId: 40, localId: 3 },
    { sourceId: "41", localId: 7 },
    { sourceId: undefined, localId: 9 }, // old exporter without ids: no mapping
    { sourceId: 0, localId: 11 },
  ]);
  assert.equal(map.size, 2);
  assert.equal(remapAdminId(map, 40), 3);
  assert.equal(remapAdminId(map, "41"), 7);
});

test("no admin stays 0, an unknown admin is null (leave the column alone)", () => {
  const map = buildAdminIdMap([{ sourceId: 40, localId: 3 }]);
  assert.equal(remapAdminId(map, 0), 0);
  assert.equal(remapAdminId(map, null), 0);
  assert.equal(remapAdminId(map, undefined), 0);
  assert.equal(remapAdminId(map, 99), null);
  // The source's id is never passed through, even if it happens to exist locally
  assert.equal(remapAdminId(map, 3), null);
});

test("duplicate servers on the source: the lowest id wins regardless of order", () => {
  const rows = [
    { id: 12, short_name: "ascendanttest" },
    { id: 4, short_name: "tharron" },
    { id: 3, short_name: "ascendanttest" },
    { id: 9, short_name: "solo" },
    { id: 2, short_name: "tharron" },
    { id: 30, short_name: "ascendanttest" },
    { short_name: "" },
  ];
  const { winners, skipped } = pickServerWinners(rows);
  assert.deepEqual(winners.map((r) => r.id), [3, 9, 2, undefined]);
  assert.deepEqual(skipped.map((r) => r.id).sort((a, b) => a! - b!), [4, 12, 30]);
  const reversed = pickServerWinners([...rows].reverse());
  assert.deepEqual(reversed.winners.map((r) => r.id).filter(Boolean).sort(), [2, 3, 9]);
});

test("a local row is foreign only when it belongs to another owner", () => {
  assert.equal(isForeignOwner(100000, 5), true);
  assert.equal(isForeignOwner(5, 5), false);
  assert.equal(isForeignOwner("5", 5), false);
});

test("per-collection hashes point at the collection that changed", () => {
  const a = computeStableCollectionHashes({ servers: [{ id: 1, short_name: "x" }], accounts: [{ id: 1, last_login_date: "a" }] });
  const b = computeStableCollectionHashes({ servers: [{ id: 2, short_name: "x" }], accounts: [{ id: 1, last_login_date: "b" }] });
  const changed = Object.keys(a).filter((k) => a[k] !== b[k]);
  assert.deepEqual(changed, ["servers"]);
});

// World server account links: decided as a whole before anything is written.
const ids = (plan: ReturnType<typeof planWsAdminLinks>) => ({
  apply: plan.apply.map((a) => a.id).sort((x, y) => x - y),
  skipped: plan.skipped.map((s) => s.id).sort((x, y) => x - y),
});

test("links this node does not have yet, or already has, are simply applied", () => {
  const plan = planWsAdminLinks(
    [{ id: 1, owner: 10, adminId: 100 }, { id: 2, owner: 11, adminId: 101 }],
    [{ id: 1, owner: 10, adminId: 100 }]
  );
  assert.deepEqual(ids(plan), { apply: [1, 2], skipped: [] });
  assert.deepEqual(plan.apply.find((a) => a.id === 1), { id: 1, owner: 10, adminId: 100, currentAdminId: 100, displaces: false });
  assert.deepEqual(plan.apply.find((a) => a.id === 2), { id: 2, owner: 11, adminId: 101, currentAdminId: null, displaces: false });
});

test("two links that swap their accounts are applied together", () => {
  const plan = planWsAdminLinks(
    [{ id: 1, owner: 10, adminId: 101 }, { id: 2, owner: 11, adminId: 100 }],
    [{ id: 1, owner: 10, adminId: 100 }, { id: 2, owner: 11, adminId: 101 }]
  );
  assert.deepEqual(ids(plan), { apply: [1, 2], skipped: [] });
  assert.deepEqual(plan.apply.map((a) => a.currentAdminId), [100, 101]);
});

test("a link is left out when its account is held by a row that stays", () => {
  // Row 7 is this node's own and the master knows nothing of it.
  const plan = planWsAdminLinks(
    [{ id: 1, owner: 10, adminId: 100 }, { id: 2, owner: 11, adminId: 101 }],
    [{ id: 7, owner: 55, adminId: 100 }]
  );
  assert.deepEqual(ids(plan), { apply: [2], skipped: [1] });
  assert.match(plan.skipped[0].reason, /world server account 100 is linked here by row 7 \(website account 55\)/);
});

test("leaving one link out leaves out the links that needed it to move", () => {
  // The master moved 1 to account 101 and 2 to account 102, but 102 is held
  // by a local row that stays. So 2 cannot move, so 101 is not free, so 1
  // cannot move either: nothing is applied and nothing is left half way.
  const plan = planWsAdminLinks(
    [{ id: 1, owner: 10, adminId: 101 }, { id: 2, owner: 11, adminId: 102 }],
    [{ id: 1, owner: 10, adminId: 100 }, { id: 2, owner: 11, adminId: 101 }, { id: 9, owner: 77, adminId: 102 }]
  );
  assert.deepEqual(ids(plan), { apply: [], skipped: [1, 2] });
});

test("a row that only gets a new id keeps its account", () => {
  // Local row 1 belongs to another website account than the master's link 1:
  // it moves to a new id and keeps account 100, so the master's link 2,
  // which wants 100, is left out. Link 1 itself is written over the freed id.
  const plan = planWsAdminLinks(
    [{ id: 1, owner: 10, adminId: 105 }, { id: 2, owner: 11, adminId: 100 }],
    [{ id: 1, owner: 99, adminId: 100, displaced: true }]
  );
  assert.deepEqual(ids(plan), { apply: [1], skipped: [2] });
  assert.deepEqual(plan.apply[0], { id: 1, owner: 10, adminId: 105, currentAdminId: null, displaces: true });
});

test("a displaced row that holds the very account its id is wanted for blocks that link", () => {
  const plan = planWsAdminLinks(
    [{ id: 1, owner: 10, adminId: 100 }],
    [{ id: 1, owner: 99, adminId: 100, displaced: true }]
  );
  assert.deepEqual(ids(plan), { apply: [], skipped: [1] });
});

test("the master's list is taken once per link and once per account", () => {
  const plan = planWsAdminLinks(
    [
      { id: 1, owner: 10, adminId: 100 },
      { id: 1, owner: 10, adminId: 300 }, // the same link twice: the first stands
      { id: 2, owner: 11, adminId: 100 }, // a second link to the same account
      { id: 0, owner: 12, adminId: 102 }, // not a row id
      { id: 4, owner: 13, adminId: NaN },
    ],
    []
  );
  assert.deepEqual(ids(plan), { apply: [1], skipped: [2] });
  assert.equal(plan.apply[0].adminId, 100);
});

test("a plan is the same whatever order the master's links arrive in", () => {
  const wanted = [{ id: 1, owner: 10, adminId: 101 }, { id: 2, owner: 11, adminId: 102 }, { id: 3, owner: 12, adminId: 100 }];
  const local = [{ id: 1, owner: 10, adminId: 100 }, { id: 2, owner: 11, adminId: 101 }, { id: 3, owner: 12, adminId: 102 }];
  // A rotation of three: all move, in any order.
  assert.deepEqual(ids(planWsAdminLinks(wanted, local)), { apply: [1, 2, 3], skipped: [] });
  assert.deepEqual(ids(planWsAdminLinks([...wanted].reverse(), local)), { apply: [1, 2, 3], skipped: [] });
});

test("short names the database takes as one name have one winner", () => {
  assert.equal(serverNameKey("Ascendant "), serverNameKey("ascendant"));
  assert.notEqual(serverNameKey(" ascendant"), serverNameKey("ascendant"));
  const rows = [
    { id: 9, short_name: "Ascendant" },
    { id: 4, short_name: "ascendant " },
    { id: 5, short_name: "Other" },
  ];
  const { winners, skipped } = pickServerWinners(rows);
  assert.deepEqual(winners.map((r) => r.id), [4, 5]);
  assert.deepEqual(skipped.map((r) => r.id), [9]);
});

test("a same-name world server account is the same account only with the same hash", () => {
  assert.equal(sameAdminHash("$7$abc", "$7$abc"), true);
  assert.equal(sameAdminHash("$7$abc", "$7$abd"), false);
  assert.equal(sameAdminHash("", ""), false);
  assert.equal(sameAdminHash(null, "$7$abc"), false);
  assert.equal(sameAdminHash("$7$abc", undefined), false);
});

test("a name listed twice by the sender: own row wins, same hash follows, otherwise unclear", () => {
  const own = { id: 10, account_name: "Alpha", account_password: "h1", own: true };
  const echo = { id: 12, account_name: "alpha", account_password: "h1", own: false };
  const other = { id: 13, account_name: "ALPHA ", account_password: "h2", own: false };
  const r1 = pickAdminPrimaries([echo, own, other]);
  assert.ok(r1.primaries.has(own));
  assert.equal(r1.followers.get(echo), own);
  assert.equal(r1.followers.has(other), false);
  assert.deepEqual(r1.unclear, []);

  // An older sender (no `own`): same hash -> lowest id, different -> unclear.
  const a = { id: 5, account_name: "beta", account_password: "x" };
  const b = { id: 3, account_name: "Beta", account_password: "x" };
  const r2 = pickAdminPrimaries([a, b]);
  assert.ok(r2.primaries.has(b));
  assert.equal(r2.followers.get(a), b);
  const c = { id: 7, account_name: "gamma", account_password: "x" };
  const d = { id: 8, account_name: "gamma", account_password: "y" };
  const r3 = pickAdminPrimaries([c, d]);
  assert.equal(r3.primaries.size, 0);
  assert.deepEqual(r3.unclear.map((u) => u.id), [7, 8]);

  // Two rows that both say they are the sender's own: unclear.
  const r4 = pickAdminPrimaries([{ id: 1, account_name: "d", account_password: "x", own: true }, { id: 2, account_name: "D", account_password: "x", own: true }]);
  assert.equal(r4.unclear.length, 2);
  // A single row is its own primary.
  assert.equal(pickAdminPrimaries([{ id: 1, account_name: "solo", account_password: "" }]).primaries.size, 1);
});

test("profileWaitsForOwner: an owner here that the sender did not name keeps its profile", () => {
  // The sender has no owner (0) or one not matched here, and the world has an owner here: wait.
  assert.equal(profileWaitsForOwner({ adminsSent: true, mappedOwner: null, ownerHere: 7 }), true);
  // The sender names an owner matched here: the profile follows it.
  assert.equal(profileWaitsForOwner({ adminsSent: true, mappedOwner: 7, ownerHere: 7 }), false);
  assert.equal(profileWaitsForOwner({ adminsSent: true, mappedOwner: 9, ownerHere: 7 }), false);
  // No owner here: no operator here to protect.
  assert.equal(profileWaitsForOwner({ adminsSent: true, mappedOwner: null, ownerHere: 0 }), false);
  // A world that lost its owner while its profile kept its operator: wait.
  assert.equal(profileWaitsForOwner({ adminsSent: true, mappedOwner: null, ownerHere: 0, profileOwnerHere: 7 }), true);
  assert.equal(profileWaitsForOwner({ adminsSent: true, mappedOwner: 7, ownerHere: 0, profileOwnerHere: 7 }), false);
  assert.equal(profileWaitsForOwner({ adminsSent: true, mappedOwner: null, ownerHere: 0, profileOwnerHere: 0 }), false);
  // A node that is not sent world server accounts takes the public profile.
  assert.equal(profileWaitsForOwner({ adminsSent: false, mappedOwner: null, ownerHere: 7 }), false);
});

test("a link here to an account that could not be matched stays, and so does what depends on it", () => {
  // Row 1 here points at account 200, one of two copies of one account.
  // The master's link 1 (same owner) points at account 100: left out.
  // The master's link 2 wants account 200 itself: left out too.
  const plan = planWsAdminLinks(
    [{ id: 1, owner: 10, adminId: 100 }, { id: 2, owner: 11, adminId: 200 }, { id: 3, owner: 12, adminId: 102 }],
    [{ id: 1, owner: 10, adminId: 200 }],
    new Set([200, 201])
  );
  assert.deepEqual(ids(plan), { apply: [3], skipped: [1, 2] });
  // Also when the row here would only have moved to a fresh id.
  const moved = planWsAdminLinks(
    [{ id: 1, owner: 10, adminId: 100 }],
    [{ id: 1, owner: 99, adminId: 201, displaced: true }],
    new Set([201])
  );
  assert.deepEqual(ids(moved), { apply: [], skipped: [1] });
});

test("normalizeProfileTags stores JSON text once", () => {
  assert.equal(normalizeProfileTags('["pvp","classic"]'), '["pvp","classic"]');
  assert.equal(normalizeProfileTags(["pvp"]), '["pvp"]');
  // Written twice by an earlier version: unwrapped once.
  assert.equal(normalizeProfileTags(JSON.stringify('["pvp"]')), '["pvp"]');
  assert.equal(normalizeProfileTags(null), null);
  // Nothing a sender had is dropped: other JSON values stay as they are,
  // and text that is not JSON becomes a JSON string.
  assert.equal(normalizeProfileTags("7"), "7");
  assert.equal(normalizeProfileTags('"pvp"'), '"pvp"');
  assert.equal(normalizeProfileTags("not json"), '"not json"');
  assert.equal(normalizeProfileTags(""), '""');
});

test("readIdSet reads a remembered list of row ids and nothing else", () => {
  assert.deepEqual(Array.from(readIdSet("[3,7]")), [3, 7]);
  assert.deepEqual(Array.from(readIdSet('[3,"7",0,-1,2.5]')), [3]);
  assert.equal(readIdSet(null).size, 0);
  assert.equal(readIdSet("{").size, 0);
});
