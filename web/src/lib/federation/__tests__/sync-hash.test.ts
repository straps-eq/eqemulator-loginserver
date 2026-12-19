// Conditional sync_data: condition parsing, the unchanged decision, and the
// signed "unchanged" answer. Run with `npm test`.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  computeStableHash,
  computeVolatileHash,
  parseSyncCondition,
  isUnchanged,
  unchangedSignatureMessage,
  SyncCollections,
} from "../sync-hash";
import { generateKeyPair, signMessage, verifyMessage } from "../crypto";
import { collectionWanted, collectionsForTier, mayReceiveFullSync, mayReceiveGameLogins, passwordSyncRecipients } from "../sync-export";

const H1 = "0123456789abcdef0123456789abcdef";
const H2 = "fedcba9876543210fedcba9876543210";
const NONCE = "00112233445566778899aabbccddeeff";

test("no or malformed condition means full payload", () => {
  assert.equal(parseSyncCondition(new URLSearchParams("")), null);
  assert.equal(parseSyncCondition(new URLSearchParams({ if_stable: H1 })), null);
  assert.equal(parseSyncCondition(new URLSearchParams({ if_stable: "xyz", nonce: NONCE })), null);
  assert.equal(parseSyncCondition(new URLSearchParams({ if_stable: H1, nonce: NONCE, if_volatile: "bad" })), null);
  assert.equal(isUnchanged(null, H1, H2), false);
});

test("unchanged only when every sent hash matches", () => {
  const stableOnly = parseSyncCondition(new URLSearchParams({ if_stable: H1, nonce: NONCE }));
  assert.deepEqual(stableOnly, { stable: H1, volatile: null, nonce: NONCE });
  assert.equal(isUnchanged(stableOnly, H1, H2), true);
  assert.equal(isUnchanged(stableOnly, H2, H2), false);

  const both = parseSyncCondition(new URLSearchParams({ if_stable: H1, if_volatile: H2, nonce: NONCE }));
  assert.equal(isUnchanged(both, H1, H2), true);
  assert.equal(isUnchanged(both, H1, H1), false);
});

test("hashes react to credential changes, not just logins", () => {
  const base: any = { accounts: [{ id: 1, account_name: "a", account_password: "$7$x", last_login_date: "2026-01-01" }] };
  const login = { accounts: [{ ...base.accounts[0], last_login_date: "2026-02-01" }] };
  const pw = { accounts: [{ ...base.accounts[0], account_password: "$7$y" }] };
  assert.equal(computeStableHash(base as SyncCollections), computeStableHash(login as SyncCollections));
  assert.notEqual(computeVolatileHash(base as SyncCollections), computeVolatileHash(login as SyncCollections));
  assert.notEqual(computeStableHash(base as SyncCollections), computeStableHash(pw as SyncCollections));
});

test("signed unchanged answer verifies only for the same nonce, requester and body", async () => {
  const exporter = await generateKeyPair();
  const puller = await generateKeyPair();
  const other = await generateKeyPair();
  const payload = {
    node_id: 1, unchanged: true, stable_hash: H1, volatile_hash: H2,
    live_servers: [{ server_short_name: "x", players_online: 3 }], timestamp: 1,
  };
  const sig = await signMessage(exporter.privateKey, unchangedSignatureMessage(NONCE, puller.publicKey, JSON.stringify(payload)));

  // Puller side: what it sees after JSON round-trip, minus the signature.
  const { signature, ...rest } = JSON.parse(JSON.stringify({ ...payload, signature: sig }));
  const ok = (nonce: string, who: string, body: object, key: string = exporter.publicKey) =>
    verifyMessage(key, signature, unchangedSignatureMessage(nonce, who, JSON.stringify(body)));

  assert.equal(await ok(NONCE, puller.publicKey, rest), true);
  assert.equal(await ok(H1, puller.publicKey, rest), false);
  assert.equal(await ok(NONCE, other.publicKey, rest), false);
  assert.equal(await ok(NONCE, puller.publicKey, { ...rest, stable_hash: H2 }), false);
  assert.equal(await ok(NONCE, puller.publicKey, rest, other.publicKey), false);
  assert.equal(await verifyMessage(exporter.publicKey, "zz", "x"), false);
});

test("only official nodes receive credential and identity tables", () => {
  const full = {
    accounts: [{ id: 1, account_name: "a", account_password: "$7$x", account_email: "a@example.com" }],
    servers: [{ id: 3, short_name: "srv" }],
    admins: [{ id: 2, account_name: "op", account_password: "$7$y", email: "op@example.com" }],
    profiles: [{ short_name: "srv", description: "d" }],
    platform_accounts: [{ id: 5, username: "u", email: "u@example.com" }],
    oauth_links: [{ id: 6, provider: "discord", provider_user_id: "123" }],
    login_links: [{ id: 7, platform_account_id: 5, login_account_id: 1 }],
    ws_admin_links: [{ id: 8, platform_account_id: 5, login_server_admin_id: 2 }],
    platform_admins: [{ id: 9, login_account_id: 5, role: "admin" }],
  };

  assert.equal(mayReceiveFullSync("official"), true);
  assert.deepEqual(collectionsForTier("official", full), full);

  for (const tier of ["mesh", "", "OFFICIAL", undefined, null]) {
    assert.equal(mayReceiveFullSync(tier), false);
    const out = collectionsForTier(tier, full);
    assert.deepEqual(out, {
      accounts: [], servers: full.servers, admins: [], profiles: full.profiles,
      platform_accounts: [], oauth_links: [], login_links: [], ws_admin_links: [], platform_admins: [],
    });
    const text = JSON.stringify(out);
    assert.ok(!text.includes("$7$") && !text.includes("@example.com"), `tier ${tier} leaks credentials`);
  }
});

test("a mesh export hashes differently from the full export", () => {
  const full = { accounts: [{ id: 1, account_name: "a", account_password: "$7$x" }], servers: [{ id: 3, short_name: "srv" }] };
  assert.notEqual(computeStableHash(collectionsForTier("mesh", full)), computeStableHash(full));
});

const reporting = { federationProtocol: 3, reportedSecondsAgo: 30 };

test("a password hash is pushed only to the nodes that also get game logins in the full sync", () => {
  const peers = [
    { nodeId: 2, nodeTier: "official", ...reporting },
    { nodeId: 13, nodeTier: "mesh", ...reporting },
    { nodeId: 14, nodeTier: null, ...reporting },
    { nodeId: 15, nodeTier: "Official", ...reporting },
    { nodeId: 16, nodeTier: "", ...reporting },
    { nodeId: 17, ...reporting },
    { nodeId: 18, nodeTier: "official", ...reporting },
    // Official, but on a version from before the rules these hashes come with.
    { nodeId: 19, nodeTier: "official", federationProtocol: 2, reportedSecondsAgo: 30 },
    // Official and new, but not heard from in the last few minutes.
    { nodeId: 20, nodeTier: "official", federationProtocol: 3, reportedSecondsAgo: 400 },
    // Official, never reported.
    { nodeId: 21, nodeTier: "official" },
  ];
  const chosen = passwordSyncRecipients(true, peers);
  assert.deepEqual(chosen.map((p) => p.nodeId), [2, 18]);
  for (const p of peers) {
    assert.equal(chosen.includes(p), mayReceiveGameLogins(true, p));
  }
  assert.deepEqual(passwordSyncRecipients(true, []), []);
  // A standby pushes to nobody, and neither does a node that does not know its role.
  assert.deepEqual(passwordSyncRecipients(false, peers), []);
  assert.deepEqual(passwordSyncRecipients(null, peers), []);
  assert.deepEqual(passwordSyncRecipients(undefined, peers), []);
});

test("game logins go from the master to an official node that reported the needed version just now", () => {
  const ok = { nodeTier: "official", federationProtocol: 3, reportedSecondsAgo: 0 };
  assert.equal(mayReceiveGameLogins(true, ok), true);
  assert.equal(mayReceiveGameLogins(true, { ...ok, federationProtocol: 4 }), true);
  assert.equal(mayReceiveGameLogins(true, { ...ok, reportedSecondsAgo: 180 }), true);
  // Not from a standby.
  assert.equal(mayReceiveGameLogins(false, ok), false);
  assert.equal(mayReceiveGameLogins(null, ok), false);
  // Not to a mesh node.
  assert.equal(mayReceiveGameLogins(true, { ...ok, nodeTier: "mesh" }), false);
  // Not to an older version, or to one that never said.
  for (const federationProtocol of [2, 1, 0, null, undefined, NaN]) {
    assert.equal(mayReceiveGameLogins(true, { ...ok, federationProtocol }), false);
  }
  // Not on a report that is old, missing, or from the future.
  for (const reportedSecondsAgo of [181, 86400, null, undefined, NaN, -61]) {
    assert.equal(mayReceiveGameLogins(true, { ...ok, reportedSecondsAgo }), false);
  }
});

test("an official node that may not have game logins still gets everything else", () => {
  const full = {
    accounts: [{ id: 1, account_name: "a", account_password: "$7$x" }],
    login_links: [{ id: 7, platform_account_id: 5, login_account_id: 1 }],
    servers: [{ id: 3, short_name: "srv" }],
    admins: [{ id: 2, account_name: "op", account_password: "$7$y" }],
    profiles: [{ short_name: "srv", description: "d" }],
    platform_accounts: [{ id: 5, username: "u" }],
    oauth_links: [{ id: 6, provider: "discord", provider_user_id: "123" }],
    ws_admin_links: [{ id: 8, platform_account_id: 5, login_server_admin_id: 2 }],
    platform_admins: [{ id: 9, login_account_id: 5, role: "admin" }],
  };
  assert.deepEqual(collectionsForTier("official", full, true), full);
  const out = collectionsForTier("official", full, false);
  // Sent as empty lists, never left out: an older receiver walks them unguarded.
  assert.deepEqual(out, { ...full, accounts: [], login_links: [] });
  assert.ok(!JSON.stringify(out.accounts).includes("$7$"));
  // A mesh node gets the public collections either way.
  assert.deepEqual(collectionsForTier("mesh", full, true), collectionsForTier("mesh", full, false));
  assert.deepEqual(collectionsForTier("mesh", full, false).accounts, []);
});

test("the exporter reads only the tables the node is sent, by the same rule", () => {
  const names = ["accounts", "servers", "admins", "profiles", "platform_accounts", "oauth_links", "login_links", "ws_admin_links", "platform_admins"];
  const full = Object.fromEntries(names.map((n) => [n, [{ x: 1 }]])) as Record<string, Array<Record<string, unknown>>>;
  for (const tier of ["official", "mesh", "unknown", null]) {
    for (const gives of [true, false]) {
      const out = collectionsForTier(tier, full, gives);
      for (const n of names) assert.equal(collectionWanted(tier, n, gives), out[n].length > 0, `${tier} ${gives} ${n}`);
    }
  }
  assert.equal(collectionWanted("mesh", "accounts"), false);
  assert.equal(collectionWanted("mesh", "admins"), false);
  assert.equal(collectionWanted("mesh", "servers"), true);
});
