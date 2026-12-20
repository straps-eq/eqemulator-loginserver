/**
 * Federation sync engine — pulls data changes from peers and applies them locally
 * with origin authority rules.
 */
import type { PoolConnection } from "mysql2/promise";
import { db, pool } from "@/lib/db";
import {
  federationNodes,
  federationChangelog,
  federationOriginMap,
  loginAccounts,
  loginWorldServers,
  loginServerAdmins,
  serverProfiles,
} from "@/db/schema";
import { eq, and, sql } from "drizzle-orm";
import { federationGet, federationPost, RECIPIENT_BINDING_MIN_VERSION } from "./client";
import { compareVersions } from "@/lib/version";
import { getSelfNode, getActivePeers, updatePeerSyncSeq, auditLog } from "./node";
import { getLatestSeq, pruneChangelog, pruneAuditLog } from "./changelog";
import { computeStableHash, computeVolatileHash, computeStableCollectionHashes, unchangedSignatureMessage, type SyncCondition } from "./sync-hash";
import {
  acceptsGameLogins, accountApplyMode, accountKey, managedFlag, parseSyncedAccount,
  parseServerList, planAccountWrite, planLinkApply, readRev, removableLinks, type LocalLink,
} from "./sync-accounts";
import { forgetHeldBack, heldBackMissing, noteHeldBack, noteHeldBackUnresolved } from "./credential-order";
import { readLocalServerList } from "./local-server-list";
import { DISABLED_PASSWORD } from "@/lib/game-login";
import { displacedUsername } from "@/lib/username";
import { attachWaitingProfiles, parkOrphanedProfiles } from "@/lib/server-profile-store";
import { mayBeChangedBy, recordMissingOrigins, recordWorldOrigin, worldsWithoutOrigin, REGISTERED_HERE } from "@/lib/world-origin";
import { buildAdminIdMap, remapAdminId, pickServerWinners, pickAdminPrimaries, profileWaitsForOwner, normalizeProfileTags, readIdSet, sameAdminHash, serverNameKey, isForeignOwner, planWsAdminLinks, type LocalWsLink, type WantedWsLink } from "./sync-remap";
import { verifyMessage } from "./crypto";
import { cacheGet, cacheSet, cacheDel } from "@/lib/redis";
import { randomBytes } from "crypto";

// Changelog-based sync is DISABLED for loginserver tables.
// The full data sync (applyFullDataSync) handles all loginserver tables with
// proper federation_source_node_id tracking and deduplication.
// The changelog sync was creating duplicate records (inserts without
// federation_source_node_id) and bloating the changelog by re-logging
// every applied change.
const SYNCED_TABLES = new Set<string>([
  // All loginserver tables handled by full data sync — do not add here
]);

// Column whitelists — only these columns are allowed in sync payloads.
// Sensitive columns (private keys, tokens) are explicitly excluded.
const ALLOWED_COLUMNS: Record<string, Set<string>> = {
  login_accounts: new Set([
    "id", "account_name", "account_password", "account_email",
    "source_loginserver", "last_login_date",
    "created_at", "updated_at",
  ]),
  login_world_servers: new Set([
    "id", "long_name", "short_name", "tag_description",
    "login_server_list_type_id", "last_login_date", "last_ip_address",
    "login_server_admin_id", "is_server_trusted", "note",
  ]),
  login_server_admins: new Set([
    "id", "account_name", "account_password", "first_name",
    "last_name", "email", "registration_date",
  ]),
  server_profiles: new Set([
    "id", "world_server_id", "description", "banner_image_url",
    "custom_ruleset", "website_url", "discord_url",
    "expansion_era", "tags", "display_tier", "show_player_count",
    "claimed_by_admin_id", "created_at", "updated_at",
  ]),
};

const VALID_COLUMN_RE = /^[a-z_][a-z0-9_]{0,63}$/;

/** Validate and filter payload columns against the whitelist. */
function sanitizePayload(
  tableName: string,
  payload: Record<string, unknown>
): Record<string, unknown> {
  const allowed = ALLOWED_COLUMNS[tableName];
  if (!allowed) return {};

  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (allowed.has(key) && VALID_COLUMN_RE.test(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

interface ChangeEntry {
  id: number;
  table_name: string;
  row_id: number;
  operation: "insert" | "update" | "delete";
  origin_node_id: number;
  payload: Record<string, unknown>;
  created_at: string;
}

interface HeartbeatResponse {
  node_id: number;
  name: string;
  public_key: string;
  is_master: boolean;
  latest_seq: number;
  latest_config_version: number;
  software_version?: string;
  federation_protocol?: number;
  updater_status?: unknown;
  /** What the node holds in the way of game login passwords (credential-order.ts). */
  credentials?: unknown;
  desired_version_stable?: string | null;
  desired_version_canary?: string | null;
  desired_updated_at?: string | null;
  /** From the master: whether loginservers may ask login.eqemulator.net ("on" | "off"). */
  upstream_login?: string;
  timestamp: number;
  active_peers?: Array<{ public_key: string; name: string; endpoint_url: string; node_tier: string }>;
}

interface ChangesResponse {
  changes: ChangeEntry[];
  latest_seq: number;
}

interface SyncDataResponse {
  node_id: number;
  data_hash?: string;
  /** Set on a conditional pull's signed "unchanged" answer, which carries no rows. */
  unchanged?: boolean;
  stable_hash?: string;
  volatile_hash?: string;
  signature?: string;
  accounts: Array<Record<string, unknown>>;
  servers: Array<Record<string, unknown>>;
  admins: Array<Record<string, unknown>>;
  profiles: Array<Record<string, unknown>>;
  platform_accounts?: Array<Record<string, unknown>>;
  oauth_links?: Array<Record<string, unknown>>;
  login_links?: Array<Record<string, unknown>>;
  platform_admins?: Array<Record<string, unknown>>;
  ws_admin_links?: Array<Record<string, unknown>>;
  live_servers: Array<Record<string, unknown>>;
  /** false when the sender could not read its own loginserver's list this time (newer senders only). */
  live_servers_known?: boolean;
  /**
   * The collections the sender says are its whole list, not a part of it.
   * Only for one of these may the absence of a row be read as "removed".
   */
  complete?: string[];
  /** The sender sent its world server accounts (false for a mesh node). Older senders leave it out. */
  admins_sent?: boolean;
  timestamp: number;
}

/** Cached live server data from federation peers — keyed by source node ID. */
const federatedLiveCache = new Map<number, { data: Array<Record<string, unknown>>; expires: number }>();
const LIVE_CACHE_TTL_MS = 90_000; // 90 seconds (sync runs every 60s)

/** Servers reclaimed as local during this sync cycle — skip re-adoption. */
const reclaimedServers = new Set<string>();
/**
 * Short names of the worlds connected to this node's loginserver, as read at
 * the start of the current sync cycle. A peer that reports one of them as
 * live on itself is not believed: the world is here.
 */
const liveHereNow = new Set<string>();
/** liveHereNow was read this cycle. When it could not be, no local world is handed to a peer. */
let liveHereKnown = false;

/**
 * What the servers API shows for a peer: exactly the entries whose status was
 * written for that peer this cycle, so the page and the loginserver agree. An
 * empty list replaces the last one; a list the peer says it could not read
 * leaves the last one to expire on its own.
 */
function cachePeerLive(sourceNodeId: number, accepted: Array<Record<string, unknown>>, known: boolean | undefined): void {
  if (known === false) return;
  // An older peer sends [] also when it could not read its own list: an
  // empty list from it is not taken as "nothing is up".
  if (known === undefined && accepted.length === 0) return;
  federatedLiveCache.set(sourceNodeId, { data: accepted, expires: Date.now() + LIVE_CACHE_TTL_MS });
}

/**
 * A peer that says its list is complete (live_servers_known: true) and no
 * longer lists a world it reported before: that world is shown as down at
 * once, for the loginserver as for the page, instead of after
 * LIVE_STATUS_MAX_AGE_MINUTES. Rows and profiles stay.
 */
async function markUnlistedDown(
  conn: Pick<PoolConnection, "execute">,
  sourceNodeId: number,
  acceptedIds: number[],
  known: boolean | undefined
): Promise<void> {
  if (known !== true) return;
  const keep = acceptedIds.length > 0 ? acceptedIds : [0];
  let res: { affectedRows: number };
  try {
    [res] = await conn.execute(
      `UPDATE federation_server_status fss
         JOIN login_world_servers lws ON lws.id = fss.world_server_id
          SET fss.server_status = -1, fss.players_online = 0, fss.zones_booted = 0, fss.updated_at = fss.updated_at
        WHERE lws.federation_source_node_id = ?
          AND fss.world_server_id NOT IN (${keep.map(() => "?").join(",")})
          AND (fss.server_status <> -1 OR fss.players_online <> 0 OR fss.zones_booted <> 0)`,
      [sourceNodeId, ...keep]
    ) as unknown as [{ affectedRows: number }];
  } catch (err) {
    // Only a display of status: the 10-minute rule still applies.
    console.error(`[sync_data] marking worlds node ${sourceNodeId} no longer reports as down failed:`, err);
    return;
  }
  if (res.affectedRows > 0) {
    console.log(`[sync_data] node ${sourceNodeId} no longer reports ${res.affectedRows} world(s) as live; they are shown as down`);
  }
}

/** How long a world's status from another node counts without being repeated. */
const LIVE_STATUS_MAX_AGE_MINUTES = 10;

/** Worlds a node stopped listing are reported when the list changes, not on every apply. */
const lastUnlistedWorlds = new Map<number, string>();
function reportUnlistedWorlds(sourceNodeId: number, shortNames: string[]): void {
  const key = shortNames.slice().sort().join("|");
  if ((lastUnlistedWorlds.get(sourceNodeId) || "") === key) return;
  lastUnlistedWorlds.set(sourceNodeId, key);
  if (shortNames.length === 0) return;
  console.warn(
    `[sync_data] node ${sourceNodeId} no longer lists ${shortNames.length} world(s) this node has a copy of: `
    + `${shortNames.slice(0, 20).join(", ")}. The rows and their profiles are kept; they are no longer offered as up.`
  );
}

/** How long the master's account copies matched here are remembered (re-written every full apply). */
const SEEN_ADMIN_NAMES_TTL_SECONDS = 400 * 24 * 3600;

/** Said when the list changes, not every minute. */
const lastReports = new Map<string, string>();
function reportOnChange(topic: string, items: string[], say: (items: string[]) => string): void {
  const key = items.slice().sort().join("|");
  if ((lastReports.get(topic) || "") === key) return;
  lastReports.set(topic, key);
  if (items.length > 0) console.warn(say(items));
}

/** Waiting profiles nobody can match are reported when the list changes, not every minute. */
let lastUnclearProfiles = "";
function reportUnclearProfiles(unclear: Array<{ profileId: number; adminId: number; reason: string }>): void {
  const key = unclear.map((u) => `${u.profileId}:${u.reason}`).join("|");
  if (key === lastUnclearProfiles) return;
  lastUnclearProfiles = key;
  if (unclear.length === 0) return;
  console.warn(
    `[housekeeping] ${unclear.length} server profile(s) wait for a world and were left alone: `
    + unclear.slice(0, 10).map((u) => `profile ${u.profileId} of world server account ${u.adminId} (${u.reason})`).join("; ")
  );
}

/**
 * Last-applied sync_data hashes per peer. Kept in Redis (in-memory fallback via
 * lib/redis) so a web restart does not force a full re-apply of every row.
 * The stable hash is computed locally from the received payload, so this works
 * against 1.5.x/1.6.x exporters whose `data_hash` still includes volatile columns.
 */
const SYNC_HASH_TTL_SECONDS = 7 * 24 * 3600;
/** How often volatile columns (last_login_date, ...) are refreshed when only they changed. */
const VOLATILE_REFRESH_MS = 10 * 60 * 1000;
const knownHashPeers = new Set<number>();
const stableKey = (id: number) => `fed:sync_hash:stable:${id}`;
const volatileKey = (id: number) => `fed:sync_hash:volatile:${id}`;
const volatileAtKey = (id: number) => `fed:sync_hash:volatile_at:${id}`;

/** Clear cached sync data hashes — call after admin edits to synced tables
 *  so the next sync cycle forces a full re-apply even if the peer's hash hasn't changed. */
export async function clearSyncDataHash(sourceNodeId?: number): Promise<void> {
  let ids: number[];
  if (sourceNodeId !== undefined) {
    ids = [sourceNodeId];
  } else {
    ids = Array.from(knownHashPeers);
    try {
      const [rows] = await pool.execute(`SELECT id FROM federation_nodes WHERE is_self = 0`) as unknown as [Array<{ id: number }>];
      rows.forEach((r) => ids.push(r.id));
    } catch { /* best effort */ }
  }
  const keys: string[] = [];
  for (const id of Array.from(new Set(ids))) keys.push(stableKey(id), volatileKey(id), volatileAtKey(id));
  await cacheDel(...keys);
}

/**
 * Condition for a conditional sync_data pull, or null for a plain full pull.
 * Mirrors the skip logic in applyFullDataSync: the volatile hash is only sent
 * when a volatile refresh is due, so a login-only change still arrives in full
 * every VOLATILE_REFRESH_MS. With no cached hash we always pull everything.
 */
async function buildSyncCondition(peerId: number): Promise<SyncCondition | null> {
  const [prevStable, prevVolatile, prevVolatileAt] = await Promise.all([
    cacheGet(stableKey(peerId)),
    cacheGet(volatileKey(peerId)),
    cacheGet(volatileAtKey(peerId)),
  ]);
  if (!prevStable || !/^[0-9a-f]{32}$/.test(prevStable)) return null;
  let volatile: string | null = null;
  if (Date.now() - Number(prevVolatileAt || 0) >= VOLATILE_REFRESH_MS) {
    if (!prevVolatile || !/^[0-9a-f]{32}$/.test(prevVolatile)) return null;
    volatile = prevVolatile;
  }
  return { stable: prevStable, volatile, nonce: randomBytes(16).toString("hex") };
}

function conditionQuery(cond: SyncCondition): Record<string, string> {
  const q: Record<string, string> = { if_stable: cond.stable, nonce: cond.nonce };
  if (cond.volatile) q.if_volatile = cond.volatile;
  return q;
}

/**
 * Accept an "unchanged" answer only if it echoes our hashes, is signed by the
 * peer's node key over our nonce and public key, and we still hold the same
 * stable hash (an admin edit may have cleared it mid-request to force a re-apply).
 */
async function verifyUnchanged(
  data: SyncDataResponse,
  cond: SyncCondition,
  peerId: number,
  peerPublicKey: string,
  selfPublicKey: string
): Promise<boolean> {
  const { signature, ...rest } = data;
  if (typeof signature !== "string" || !Array.isArray(data.live_servers)) return false;
  if (data.stable_hash !== cond.stable) return false;
  if (cond.volatile !== null && data.volatile_hash !== cond.volatile) return false;
  const message = unchangedSignatureMessage(cond.nonce, selfPublicKey, JSON.stringify(rest));
  if (!(await verifyMessage(peerPublicKey, signature, message))) return false;
  return (await cacheGet(stableKey(peerId))) === cond.stable;
}

/** world_server_admin_links rows mid-correction get login_server_admin_id = base + row id. */
const WS_LINK_PARK_BASE = 2_000_000_000;

/** Per-collection stable hashes of the last apply per peer (diagnostics only). */
const lastCollectionHashes = new Map<number, Record<string, string>>();

/** The hashes live in the persistent Redis volume, so after a database restore
 *  they could make this node skip re-applying peer data it no longer has. The
 *  first sync cycle of each process clears them and does a full re-apply. */
let syncHashesClearedAtStartup = false;

/** Track our own local server list hash to detect when new servers join. */
let lastLocalServerHash: string | null = null;

/** Get cached live servers from all federation peers. */
export function getFederatedLiveServers(): Array<Record<string, unknown>> {
  const now = Date.now();
  const all: Array<Record<string, unknown>> = [];
  federatedLiveCache.forEach((entry, nodeId) => {
    if (now < entry.expires) {
      all.push(...entry.data);
    } else {
      federatedLiveCache.delete(nodeId);
    }
  });
  return all;
}

type SyncCycleResult = { peersChecked: number; changesApplied: number; errors: string[] };

/** The cycle in flight, on globalThis because Next can load this module in more than one bundle. */
const syncState = globalThis as unknown as { __eqemuSyncCycle?: Promise<SyncCycleResult> };

/**
 * Run a single sync cycle: pull changes from all active peers. Callers that
 * arrive while a cycle is running share it; two cycles never overlap, since
 * racing first pulls each inserted the same servers.
 */
export function runSyncCycle(): Promise<SyncCycleResult> {
  if (syncState.__eqemuSyncCycle) return syncState.__eqemuSyncCycle;
  const run = runSyncCycleOnce().finally(() => {
    if (syncState.__eqemuSyncCycle === run) syncState.__eqemuSyncCycle = undefined;
  });
  syncState.__eqemuSyncCycle = run;
  return run;
}

async function runSyncCycleOnce(): Promise<SyncCycleResult> {
  const self = await getSelfNode();
  if (!self) return { peersChecked: 0, changesApplied: 0, errors: ["Not initialized"] };
  if (!syncHashesClearedAtStartup) {
    syncHashesClearedAtStartup = true;
    try { await clearSyncDataHash(); } catch (err) { console.error("[sync] clearing cached sync hashes failed:", err); }
  }

  const peers = await getActivePeers();
  let changesApplied = 0;
  const errors: string[] = [];

  // Keep our own federation_nodes row (is_self = 1) current: version + updater status.
  const status = await import("./status");
  try {
    await status.updateSelfStatus();
  } catch (err) {
    errors.push(`self status update failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Where each world was registered is written down before anything in this
  // cycle changes where it is connected (lib/world-origin.ts).
  try {
    await recordMissingOrigins();
  } catch (err) {
    errors.push(`recording world origins failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Reclaim servers that reconnected to the local loginserver BEFORE syncing,
  // so the loginserver and the play requests see them as connected here.
  reclaimedServers.clear();
  liveHereNow.clear();
  liveHereKnown = false;
  try {
    // null: the list could not be read, which is not the same as no worlds
    // (parseServerList knows the loginserver's empty-list answer).
    const localLiveRead = (await readLocalServerList()) as Array<{ server_short_name: string }> | null;
    liveHereKnown = localLiveRead !== null;
    const localLive = localLiveRead || [];

    if (localLive.length > 0) {
      const liveShortNames = localLive.map((s) => s.server_short_name);
      for (const n of liveShortNames) if (n) liveHereNow.add(n);
      for (const shortName of liveShortNames) {
        try {
          const [rows] = await pool.execute(
            `SELECT id, federation_source_node_id FROM login_world_servers WHERE short_name = ? AND federation_source_node_id > 0 LIMIT 1`,
            [shortName]
          ) as unknown as [Array<{ id: number; federation_source_node_id: number }>];
          if (rows.length > 0) {
            // Routing only. A copy whose origin is on record keeps it: it
            // stays the other node's registration while it is connected
            // here. Nothing is recorded for a row without one.
            await pool.execute(`UPDATE login_world_servers SET federation_source_node_id = NULL WHERE id = ?`, [rows[0].id]);
            await pool.execute(`DELETE FROM federation_server_status WHERE world_server_id = ?`, [rows[0].id]);
            reclaimedServers.add(shortName);
            console.log(`[sync_data] reclaimed server "${shortName}" (id ${rows[0].id}) as local — reconnected directly`);
          }
        } catch {}
      }
    }
  } catch (err) {
    errors.push(`reclaim check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  for (const peer of peers) {
    try {
      // Skip pulling from mesh-tier peers — they are read-only consumers
      if (peer.nodeTier === "mesh") continue;

      // Heartbeat first. Peers known to run >= 1.7.0 get a signed POST that
      // carries our status; older peers get the legacy GET.
      const peerIsCurrent = compareVersions(peer.softwareVersion, RECIPIENT_BINDING_MIN_VERSION) >= 0;
      const recipient = { recipientPublicKey: peer.publicKey, recipientVersion: peer.softwareVersion };
      let hb = peerIsCurrent
        ? await federationPost<HeartbeatResponse>(
            peer.endpointUrl, "/api/federation/heartbeat", await status.buildLocalStatus(), peer.tlsCertHash, recipient)
        : await federationGet<HeartbeatResponse>(
            peer.endpointUrl, "/api/federation/heartbeat", peer.tlsCertHash, recipient);
      let sentStatus = peerIsCurrent && hb.ok;
      if (peerIsCurrent && !hb.ok && (hb.status === 404 || hb.status === 405)) {
        // Peer rolled back (no POST heartbeat / no bound signatures): legacy GET, unbound.
        hb = await federationGet<HeartbeatResponse>(
          peer.endpointUrl, "/api/federation/heartbeat", peer.tlsCertHash,
          { recipientPublicKey: peer.publicKey, recipientVersion: null });
      }

      if (!hb.ok || !hb.data) {
        errors.push(`${peer.name}: heartbeat failed — ${hb.error}`);
        await forgetHeldBackAfterFailure(peer.id);
        continue;
      }

      // Update heartbeat timestamp and peer's reported status
      const { updatePeerHeartbeat } = await import("./node");
      await updatePeerHeartbeat(peer.id);
      await status.storeNodeStatus(peer.id, {
        software_version: hb.data.software_version,
        federation_protocol: hb.data.federation_protocol,
        updater_status: hb.data.updater_status,
        credentials: hb.data.credentials,
      });

      // First contact after the peer upgraded to >= 1.7.0: send our status now
      // instead of waiting a cycle (also teaches it our version, so it starts
      // binding signatures to us).
      if (!sentStatus && compareVersions(hb.data.software_version, RECIPIENT_BINDING_MIN_VERSION) >= 0) {
        const r = await federationPost(
          peer.endpointUrl, "/api/federation/heartbeat", await status.buildLocalStatus(), peer.tlsCertHash,
          { recipientPublicKey: peer.publicKey, recipientVersion: hb.data.software_version });
        sentStatus = r.ok;
      }

      // Desired versions published by the master (advisory; our updater decides)
      if (peer.isMaster && "desired_version_stable" in hb.data) {
        try {
          await status.storeMasterDesired(
            peer.id, hb.data.desired_version_stable, hb.data.desired_version_canary, hb.data.desired_updated_at);
        } catch (err) {
          errors.push(`storing master desired versions failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // The switch for asking login.eqemulator.net, set on the master for
      // every node. Our loginserver reads it from platform_config.
      if (peer.isMaster && (hb.data.upstream_login === "on" || hb.data.upstream_login === "off")) {
        try {
          const { setUpstreamLogin } = await import("../game-login-store");
          if (await setUpstreamLogin(hb.data.upstream_login)) {
            await auditLog(peer.id, "upstream_login_received", { value: hb.data.upstream_login });
          }
        } catch (err) {
          errors.push(`storing the master's upstream switch failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Reconcile peer list: if this peer (typically master) provides an active_peers list,
      // deactivate any local peers that are NOT in that list and NOT self.
      // Trust our own stored is_master flag, never the peer's self-reported one:
      // otherwise any peer could claim mastership and rewrite our peer list.
      if (hb.data.active_peers && peer.isMaster) {
        try {
          const { getSelfNode } = await import("./node");
          const selfNode = await getSelfNode();
          const masterPeerKeys = new Set(hb.data.active_peers.map((p) => p.public_key));
          // Also include the master's own key and our own key
          masterPeerKeys.add(peer.publicKey);
          if (selfNode) masterPeerKeys.add(selfNode.publicKey);

          // Build a lookup of master-reported peers by public key
          const masterEndpoints = new Map(
            hb.data.active_peers!.map((p) => [p.public_key, p])
          );

          // Get ALL local peers (not just active) so we can reactivate unapproved ones
          const [allLocalRows] = await pool.execute(
            `SELECT id, public_key, name, endpoint_url, status, is_approved, node_tier FROM federation_nodes WHERE is_self = 0`
          ) as unknown as [Array<{ id: number; public_key: string; name: string; endpoint_url: string; status: string; is_approved: number; node_tier: string }>];

          const localPeersByKey = new Map(allLocalRows.map(r => [r.public_key, r]));

          // Mirror the tier the master gives us onto our own row, so this node's
          // admin page shows "official" after a promotion instead of the join default.
          const selfEntry = selfNode ? masterEndpoints.get(selfNode.publicKey) : undefined;
          if (selfNode && selfEntry && (selfEntry.node_tier === "official" || selfEntry.node_tier === "mesh")
              && selfEntry.node_tier !== selfNode.nodeTier) {
            await pool.execute(
              `UPDATE federation_nodes SET node_tier = ?, updated_at = NOW() WHERE id = ? AND is_self = 1`,
              [selfEntry.node_tier, selfNode.id]
            );
            console.log(`[federation] own tier set to "${selfEntry.node_tier}" by master`);
          }

          // Deactivate local peers not in master's list, update/approve those that are
          for (const localPeer of allLocalRows) {
            if (!masterPeerKeys.has(localPeer.public_key)) {
              if (localPeer.status === "active" && localPeer.is_approved === 1) {
                await pool.execute(
                  `UPDATE federation_nodes SET status = 'revoked', is_approved = 0, updated_at = NOW() WHERE id = ?`,
                  [localPeer.id]
                );
                console.log(`[federation] deactivated node "${localPeer.name}" (id ${localPeer.id}) — removed from master`);
                await auditLog(localPeer.id, "node_removed_by_master", { name: localPeer.name });
              }
            } else {
              const masterPeer = masterEndpoints.get(localPeer.public_key);
              // Approve/activate if master says it's active but local copy isn't
              if (localPeer.status !== "active" || localPeer.is_approved !== 1) {
                await pool.execute(
                  `UPDATE federation_nodes SET status = 'active', is_approved = 1, node_tier = ?, updated_at = NOW() WHERE id = ?`,
                  [masterPeer?.node_tier || "mesh", localPeer.id]
                );
                console.log(`[federation] approved node "${localPeer.name}" (id ${localPeer.id}) — active on master`);
              } else if (
                masterPeer && (masterPeer.node_tier === "official" || masterPeer.node_tier === "mesh")
                && masterPeer.node_tier !== localPeer.node_tier
              ) {
                // The tier decides who is sent password hashes. It follows
                // the master on every heartbeat, not only when a node is
                // first approved: a node the master has demoted must stop
                // getting them from every other node too.
                await pool.execute(
                  `UPDATE federation_nodes SET node_tier = ?, updated_at = NOW() WHERE id = ? AND is_self = 0 AND is_master = 0`,
                  [masterPeer.node_tier, localPeer.id]
                );
                console.log(`[federation] tier of "${localPeer.name}" (id ${localPeer.id}) set to "${masterPeer.node_tier}" by master`);
                await auditLog(localPeer.id, "node_tier_set_by_master", { name: localPeer.name, tier: masterPeer.node_tier });
              }
              // Update endpoint_url if master reports a different one
              if (masterPeer && masterPeer.endpoint_url !== localPeer.endpoint_url) {
                await pool.execute(
                  `UPDATE federation_nodes SET endpoint_url = ?, updated_at = NOW() WHERE id = ?`,
                  [masterPeer.endpoint_url, localPeer.id]
                );
                console.log(`[federation] updated endpoint for "${localPeer.name}": ${localPeer.endpoint_url} -> ${masterPeer.endpoint_url}`);
              }
            }
          }

          // Create local entries for peers the master reports that we don't have at all
          for (const mp of hb.data.active_peers!) {
            if (mp.public_key === selfNode?.publicKey) continue; // skip self
            if (mp.public_key === peer.publicKey) continue; // skip the master itself
            if (localPeersByKey.has(mp.public_key)) continue; // already handled above
            try {
              await pool.execute(
                `INSERT INTO federation_nodes (name, endpoint_url, public_key, is_self, is_master, is_approved, status, node_tier, created_at, updated_at)
                 VALUES (?, ?, ?, 0, 0, 1, 'active', ?, NOW(), NOW())`,
                [mp.name, mp.endpoint_url, mp.public_key, mp.node_tier || "mesh"]
              );
              console.log(`[federation] created new peer "${mp.name}" from master's active list`);
            } catch (err) {
              console.error(`[federation] failed to create peer "${mp.name}":`, err);
            }
          }

          // Update the master peer's own endpoint if it changed
          const masterSelfEntry = hb.data.active_peers!.find(
            p => p.public_key === peer.publicKey
          );
          if (masterSelfEntry && masterSelfEntry.endpoint_url !== peer.endpointUrl) {
            await pool.execute(
              `UPDATE federation_nodes SET endpoint_url = ?, updated_at = NOW() WHERE id = ?`,
              [masterSelfEntry.endpoint_url, peer.id]
            );
            console.log(`[federation] updated master endpoint: ${peer.endpointUrl} -> ${masterSelfEntry.endpoint_url}`);
          }
        } catch (err) {
          errors.push(`peer reconciliation failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Pull changes since our last known seq for this peer
      const sinceSeq = peer.lastSyncSeq || 0;
      if (hb.data.latest_seq <= sinceSeq) {
        // Even if no changelog changes, still do full data sync
      } else {
        const changesRes = await federationGet<ChangesResponse>(
          peer.endpointUrl,
          `/api/federation/changes?since=${sinceSeq}&limit=500`,
          peer.tlsCertHash
        );

        if (!changesRes.ok || !changesRes.data?.changes) {
          errors.push(`${peer.name}: pull changes failed — ${changesRes.error}`);
        } else {
          let maxSeq = sinceSeq;

          for (const change of changesRes.data.changes) {
            if (!SYNCED_TABLES.has(change.table_name)) continue;

            // Origin authority: only apply inserts from any node,
            // updates/deletes only from the origin node
            if (change.operation !== "insert") {
              const isOrigin = await isOriginNode(change.table_name, change.row_id, change.origin_node_id);
              if (!isOrigin) {
                await auditLog(peer.id, "origin_authority_rejected", {
                  table: change.table_name,
                  rowId: change.row_id,
                  operation: change.operation,
                  originNodeId: change.origin_node_id,
                });
                if (change.id > maxSeq) maxSeq = change.id;
                continue;
              }
            }

            try {
              await applyChange(change);
              changesApplied++;
            } catch (err) {
              errors.push(`${peer.name}: apply ${change.table_name}#${change.row_id} failed — ${err}`);
            }

            if (change.id > maxSeq) maxSeq = change.id;
          }

          // Update our cursor for this peer
          if (maxSeq > sinceSeq) {
            await updatePeerSyncSeq(peer.id, maxSeq);
          }
        }
      }

      // Full loginserver data sync — pull all accounts, servers, admins from this peer
      try {
        // Ask for an "unchanged" answer when we hold this peer's last applied
        // hash. Anything other than a verified "unchanged" (old peer, rejected
        // query, bad signature) falls back to the plain full pull.
        // Without a remembered held-back count (Redis lost it, or it was
        // never written) the master's data is applied in full, which writes
        // it again; an "unchanged" answer would leave the report incomplete.
        try {
          if (await heldBackMissing() && await takesGameLoginsFrom(peer.id)) await clearSyncDataHash(peer.id);
        } catch (err) {
          console.error(`[sync_data] checking the held-back count failed:`, err);
        }
        const cond = await buildSyncCondition(peer.id);
        let syncData = await federationGet<SyncDataResponse>(
          peer.endpointUrl,
          cond ? `/api/federation/sync_data?${new URLSearchParams(conditionQuery(cond))}` : "/api/federation/sync_data",
          peer.tlsCertHash
        );
        let unchanged = false;
        if (cond && syncData.ok && syncData.data?.unchanged) {
          unchanged = await verifyUnchanged(syncData.data, cond, peer.id, peer.publicKey, self.publicKey);
          if (!unchanged) console.warn(`[sync_data] unverifiable "unchanged" answer from ${peer.name}; pulling full data`);
        }
        if (cond && !unchanged && (syncData.data?.unchanged || (syncData.status >= 400 && syncData.status < 500))) {
          syncData = await federationGet<SyncDataResponse>(
            peer.endpointUrl,
            "/api/federation/sync_data",
            peer.tlsCertHash
          );
        }

        if (unchanged && syncData.data) {
          // Same as the "stable hash unchanged" skip in applyFullDataSync.
          await applyLiveServers(syncData.data.live_servers, peer.id, syncData.data.live_servers_known);
        } else if (syncData.ok && syncData.data && !syncData.data.unchanged) {
          const applied = await applyFullDataSync(syncData.data, peer.id);
          changesApplied += applied;
        } else {
          errors.push(`${peer.name}: sync_data failed — ${syncData.error}`);
          await forgetHeldBackAfterFailure(peer.id);
        }
      } catch (err) {
        errors.push(`${peer.name}: sync_data error — ${err instanceof Error ? err.message : String(err)}`);
        // A failed apply was rolled back: whatever it found is not on record.
        await forgetHeldBackAfterFailure(peer.id);
      }

      // Update last sync timestamp
      await updatePeerSyncSeq(peer.id, peer.lastSyncSeq || 0);
    } catch (err) {
      errors.push(`${peer.name}: ${err instanceof Error ? err.message : String(err)}`);
      // A cycle with the master that failed before or around its data pull:
      // the last comparison may no longer hold.
      await forgetHeldBackAfterFailure(peer.id);
    }
  }

  // Prune old changelog entries that all peers have already synced past
  try {
    await pruneChangelog(7); // 7-day minimum retention
  } catch (err) {
    errors.push(`changelog prune failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Prune old audit log entries (90-day retention)
  try {
    await pruneAuditLog(90);
  } catch (err) {
    errors.push(`audit prune failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Self-healing: purge junk records that accumulate from sync bugs
  try {
    // Only rows nothing points at: no world, link or profile.
    const [blankResult] = await pool.execute(
      `DELETE a FROM login_server_admins a
        WHERE (a.account_name = '' OR a.account_name IS NULL)
          AND NOT EXISTS (SELECT 1 FROM login_world_servers w WHERE w.login_server_admin_id = a.id)
          AND NOT EXISTS (SELECT 1 FROM world_server_admin_links l WHERE l.login_server_admin_id = a.id)
          AND NOT EXISTS (SELECT 1 FROM server_profiles p WHERE p.login_server_admin_id = a.id)`
    ) as unknown as [{ affectedRows: number }];
    if (blankResult.affectedRows > 0) {
      console.log(`[housekeeping] purged ${blankResult.affectedRows} blank-name login_server_admins`);
    }
    // Two rows for one world (the same short name, one registered or
    // connected here and one routed through another node) are left as they
    // are. Older versions removed the routed one. Nothing here can tell that
    // it is only a leftover copy and not a world somebody owns, so it is
    // reported for an admin to look at and never removed by the sync.
    try {
      const [dupRows] = await pool.execute(
        `SELECT fed.id, fed.short_name
           FROM login_world_servers fed
           JOIN login_world_servers loc ON loc.short_name = fed.short_name AND loc.id <> fed.id
            AND (loc.federation_source_node_id IS NULL OR loc.federation_source_node_id = 0)
          WHERE fed.federation_source_node_id > 0
          ORDER BY fed.id`
      ) as unknown as [Array<{ id: number; short_name: string }>];
      reportOnChange("duplicate-worlds", dupRows.map((r) => `${r.short_name} (id ${r.id})`), (items) =>
        `[housekeeping] ${items.length} world row(s) routed through another node have the same short name as a world connected here: `
        + `${items.slice(0, 20).join(", ")}. Both rows are kept; nothing removes them automatically.`
      );
      // Worlds from before origins were recorded, routed through another
      // node and never connected here: nobody is assumed to own them, so no
      // node can change them until an admin records where they came from.
      const unknown = await worldsWithoutOrigin();
      reportOnChange("worlds-without-origin", unknown.map((w) => `${w.shortName} (id ${w.id}, through node ${w.routedThrough})`), (items) =>
        `[housekeeping] ${items.length} world(s) have no origin on record and are protected from changes by other nodes: `
        + `${items.slice(0, 20).join(", ")}. See docs/game-logins.md, "Worlds without an origin".`
      );
    } catch (err) {
      errors.push(`looking for duplicate and unplaced worlds failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // What another node said about a world stops counting when that node has
    // not repeated it for LIVE_STATUS_MAX_AGE_MINUTES: the world is shown as
    // down, and a world registered here goes back to being connected nowhere
    // so that any node can report it next. No world and no profile is removed.
    const [downResult] = await pool.execute(
      `UPDATE federation_server_status
          SET server_status = -1, players_online = 0, zones_booted = 0, updated_at = updated_at
        WHERE updated_at < NOW() - INTERVAL ${LIVE_STATUS_MAX_AGE_MINUTES} MINUTE
          AND (server_status <> -1 OR players_online <> 0 OR zones_booted <> 0)`
    ) as unknown as [{ affectedRows: number }];
    if (downResult.affectedRows > 0) {
      console.log(`[housekeeping] ${downResult.affectedRows} world(s) not reported by their node for ${LIVE_STATUS_MAX_AGE_MINUTES} minutes are shown as down`);
    }
    const [homeRows] = await pool.execute(
      `SELECT lws.id, lws.short_name
         FROM login_world_servers lws
         JOIN world_server_origins o ON o.world_server_id = lws.id AND o.origin_node_id = 0
         LEFT JOIN federation_server_status fss ON fss.world_server_id = lws.id
        WHERE lws.federation_source_node_id > 0
          AND (fss.world_server_id IS NULL OR fss.updated_at < NOW() - INTERVAL ${LIVE_STATUS_MAX_AGE_MINUTES} MINUTE)`
    ) as unknown as [Array<{ id: number; short_name: string }>];
    for (const row of homeRows) {
      await pool.execute(
        `UPDATE login_world_servers SET federation_source_node_id = NULL WHERE id = ? AND federation_source_node_id > 0`, [row.id]
      );
      await pool.execute(`DELETE FROM federation_server_status WHERE world_server_id = ?`, [row.id]);
      console.log(`[housekeeping] "${row.short_name}" (id ${row.id}) is no longer reported by another node; it is connected nowhere now`);
    }
    // A row routed through another node with no status row at all is taken
    // as up by the loginserver (it reads a missing status as 0). Nothing has
    // reported it, so it is written as down, dated in the past; a report
    // from its node replaces it.
    const [noStatus] = await pool.execute(
      `INSERT IGNORE INTO federation_server_status (world_server_id, remote_ip, players_online, server_status, zones_booted, updated_at)
       SELECT lws.id, '', 0, -1, 0, NOW() - INTERVAL 1 DAY
         FROM login_world_servers lws
         LEFT JOIN federation_server_status fss ON fss.world_server_id = lws.id
        WHERE lws.federation_source_node_id > 0 AND fss.world_server_id IS NULL`
    ) as unknown as [{ affectedRows: number }];
    if (noStatus.affectedRows > 0) {
      console.log(`[housekeeping] ${noStatus.affectedRows} world(s) routed through another node had no status yet and are shown as down until reported`);
    }

    // A profile naming a world row that is gone is parked before anything
    // else, so a new world can never take over its number; then profiles
    // written before their world connected are attached when the match is
    // certain. Nothing is deleted (server-profile-store.ts).
    await parkOrphanedProfiles();
    const tidied = await attachWaitingProfiles();
    if (tidied.attached > 0) {
      console.log(`[housekeeping] server profiles: ${tidied.attached} attached to their world`);
    }
    reportUnclearProfiles(tidied.unclear);
  } catch (err) {
    errors.push(`housekeeping cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Check if our own local data changed (e.g. new world server connected).
  // If so, broadcast notify_sync to all peers so they pull fresh data immediately.
  try {
    const { db } = await import("@/lib/db");
    const { loginWorldServers } = await import("@/db/schema");
    const { sql } = await import("drizzle-orm");
    const localServers = await db
      .select({ id: loginWorldServers.id, shortName: loginWorldServers.shortName })
      .from(loginWorldServers)
      .where(sql`federation_source_node_id IS NULL OR federation_source_node_id = 0`);

    const crypto = await import("crypto");
    const currentHash = crypto
      .createHash("sha256")
      .update(JSON.stringify(localServers))
      .digest("hex")
      .slice(0, 16);

    if (lastLocalServerHash !== null && currentHash !== lastLocalServerHash) {
      console.log("[federation] local server list changed, notifying peers");
      const { broadcastSyncNotification } = await import("./client");
      await broadcastSyncNotification("server_list_changed");
    }
    lastLocalServerHash = currentHash;
  } catch (err) {
    errors.push(`local hash check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return { peersChecked: peers.length, changesApplied, errors };
}

/** Convert ISO 8601 string or Date to MySQL datetime format (YYYY-MM-DD HH:MM:SS) */
function toMySQLDatetime(val: unknown): string {
  if (!val) return new Date().toISOString().slice(0, 19).replace("T", " ");
  const d = new Date(val as string);
  if (isNaN(d.getTime())) return new Date().toISOString().slice(0, 19).replace("T", " ");
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/** Apply full loginserver data from a peer — upsert accounts, servers, admins. */
/** Id conflicts are logged on every apply and written to the audit log once an hour. */
let lastIdConflictAuditAt = 0;

async function applyFullDataSync(data: SyncDataResponse, sourceNodeId: number): Promise<number> {
  knownHashPeers.add(sourceNodeId);
  let rowErrors = 0;
  const collections = {
    accounts: data.accounts, servers: data.servers, admins: data.admins, profiles: data.profiles,
    platform_accounts: data.platform_accounts, oauth_links: data.oauth_links, login_links: data.login_links,
    ws_admin_links: data.ws_admin_links, platform_admins: data.platform_admins,
  };
  const stableHash = computeStableHash(collections);
  const volatileHash = computeVolatileHash(collections);
  const [prevStable, prevVolatile, prevVolatileAt] = await Promise.all([
    cacheGet(stableKey(sourceNodeId)),
    cacheGet(volatileKey(sourceNodeId)),
    cacheGet(volatileAtKey(sourceNodeId)),
  ]);

  // Skip processing if identity/credential data hasn't changed — still update live servers
  if (prevStable === stableHash) {
    // Volatile-only change (logins): refresh timestamps on a slow cadence.
    // Not counted as "changes applied".
    if (prevVolatile !== volatileHash && Date.now() - Number(prevVolatileAt || 0) >= VOLATILE_REFRESH_MS) {
      try {
        await applyVolatileRefresh(data, sourceNodeId, await takesGameLoginsFrom(sourceNodeId));
        await cacheSet(volatileKey(sourceNodeId), volatileHash, SYNC_HASH_TTL_SECONDS);
        await cacheSet(volatileAtKey(sourceNodeId), String(Date.now()), SYNC_HASH_TTL_SECONDS);
      } catch (err) {
        rowErrors++;
        console.error(`[sync_data] volatile refresh from node ${sourceNodeId} failed:`, err);
      }
    }
    await applyLiveServers(data.live_servers, sourceNodeId, data.live_servers_known);
    return 0;
  }

  // Say which collections changed since the last apply in this process, so a
  // payload that never stops changing can be traced to its source.
  const collectionHashes = computeStableCollectionHashes(collections);
  const prevCollections = lastCollectionHashes.get(sourceNodeId);
  if (prevCollections) {
    const changed = Object.keys(collectionHashes).filter((k) => prevCollections[k] !== collectionHashes[k]);
    console.log(`[sync_data] stable data from node ${sourceNodeId} changed: ${changed.join(", ") || "none (hash cache was empty)"}`);
  }

  const conn = await pool.getConnection();
  let applied = 0;
  // Rows deliberately not applied (duplicates on the source, ids with no local
  // match). Logged, but unlike rowErrors they do not block hash caching: they
  // would be skipped the same way on every retry.
  let skipped = 0;
  let aiFloor = 0;
  let heldBackToNote: number | null = null;
  // The master's account copies matched this cycle, written down once the
  // transaction has committed (see the clean-up of copies below).
  let copiesToRemember: { key: string; ids: Set<number> } | null = null;

  try {
    await conn.beginTransaction();

    // Platform tables flow one-way (master -> peers).
    const selfNode = await getSelfNode();
    const isMasterNode = selfNode?.isMaster ?? false;

    // Upsert login_accounts — preserve master's ID so federated play auth works.
    // The EQ client gets its account_id at login time from the local login_accounts.id.
    // The world server's account table stores lsaccount_id from previous logins.
    // If the mesh has a different ID for the same account, auth will fail.

    // Game logins and their links belong to the master (sync-accounts.ts).
    // One decision, made before anything is written, covers every path
    // below that touches them: rows, timestamps, links and link removals.
    const [senderRows] = await conn.execute(
      `SELECT is_master, node_tier FROM federation_nodes WHERE id = ? LIMIT 1`, [sourceNodeId]
    ) as unknown as [Array<{ is_master: number; node_tier: string | null }>];
    const senderIsMaster = senderRows.length > 0 && Number(senderRows[0].is_master) === 1;
    const takesLogins = acceptsGameLogins({
      selfIsMaster: selfNode ? isMasterNode : null,
      senderIsMaster,
      senderTier: senderRows.length > 0 ? senderRows[0].node_tier : null,
    });
    // The logins this node now holds under the master's id and identity.
    // Only their links are taken further down.
    const reconciledLogins = new Set<number>();
    let heldBack = 0;
    let unnumberedRefused = 0;
    let badRevs = 0;
    // Logins from the master that were not compared with the one here at
    // all (refused, or left alone for another reason). While there are any,
    // the held-back count below would leave them out, so it is not given.
    let notCompared = 0;

    const conflicts: Array<{ id: number; incoming: string; held: string }> = [];
    const claimHeld: string[] = [];
    let disabledHere = 0;
    const rowErrorsBeforeAccounts = rowErrors;
    for (const acct of takesLogins ? data.accounts : []) {
      try {
        const parsed = parseSyncedAccount(acct);
        if (!parsed) {
          skipped++;
          notCompared++;
          continue;
        }
        const { id: incomingId, name, source: srcLs } = parsed;
        // credential_rev counts the master's password changes. A master too
        // old to count sends none. A value that is there and is not a
        // number is neither: the row is refused, not treated as an old one.
        const sentRev = readRev(acct.credential_rev);
        if (sentRev.state === "invalid") {
          badRevs++;
          skipped++;
          notCompared++;
          continue;
        }
        const rev = sentRev.state === "numbered" ? sentRev.rev : null;
        const incomingManaged = managedFlag(acct.password_managed);
        const mode = accountApplyMode({ senderIsMaster, receiverIsMaster: isMasterNode, incomingManaged });
        if (mode === "skip") {
          skipped++;
          notCompared++;
          continue;
        }
        // "full" also carries the flag, "legacy" leaves the local flag alone.
        const flag = mode === "full" ? (incomingManaged ? 1 : 0) : null;

        const [byIdentity] = await conn.execute(
          `SELECT id FROM login_accounts WHERE account_name = ? AND source_loginserver = ? LIMIT 1`,
          [name, srcLs]
        ) as unknown as [Array<{ id: number }>];
        const [byId] = await conn.execute(
          `SELECT account_name, source_loginserver FROM login_accounts WHERE id = ? LIMIT 1`,
          [incomingId]
        ) as unknown as [Array<{ account_name: string; source_loginserver: string | null }>];
        const localIdForIdentity = byIdentity.length > 0 ? Number(byIdentity[0].id) : null;
        const idHeldByOther = byId.length > 0
          && accountKey(byId[0].source_loginserver, byId[0].account_name) !== accountKey(srcLs, name);

        const plan = planAccountWrite({ incomingId, localIdForIdentity, idHeldByOther });
        if (plan === "conflict") {
          conflicts.push({
            id: incomingId,
            incoming: `${name} (${srcLs})`,
            held: `${byId[0].account_name} (${byId[0].source_loginserver || "local"})`,
          });
          skipped++;
          notCompared++;
          continue;
        }

        if (plan === "remap" && localIdForIdentity !== null) {
          // server_claims has a login_account_id column that no code reads
          // or writes any more, and its old rows do not say whether it held
          // a game login or a website account. A login that a claim names,
          // under either id, keeps its id here and is reported.
          const [claimRefs] = await conn.execute(
            `SELECT id FROM server_claims WHERE login_account_id IN (?, ?) LIMIT 5`, [incomingId, localIdForIdentity]
          ) as unknown as [Array<{ id: number }>];
          if (claimRefs.length > 0) {
            claimHeld.push(`${name} (login ${localIdForIdentity}, master id ${incomingId}, claim ${claimRefs.map((c) => c.id).join("/")})`);
            skipped++;
            notCompared++;
            continue;
          }
          // The row takes the master's id, with its link, or not at all.
          await conn.query(`SAVEPOINT login_remap`);
          try {
            // No login holds the master's id here (that would be a conflict),
            // so a link that points at it points at nothing. It goes, so the
            // login's own link can follow the login; the master's link for
            // this login is applied with the links below.
            const [dangling] = await conn.execute(
              `DELETE FROM account_login_links WHERE login_account_id = ?`, [incomingId]
            ) as unknown as [{ affectedRows: number }];
            if (dangling.affectedRows > 0) {
              console.log(`[sync_data] removed ${dangling.affectedRows} link(s) that pointed at login id ${incomingId}, which no login held here`);
            }
            await conn.execute(`UPDATE account_login_links SET login_account_id = ? WHERE login_account_id = ?`, [incomingId, localIdForIdentity]);
            await conn.execute(`UPDATE login_accounts SET id = ? WHERE id = ?`, [incomingId, localIdForIdentity]);
            await conn.query(`RELEASE SAVEPOINT login_remap`);
          } catch (err) {
            await conn.query(`ROLLBACK TO SAVEPOINT login_remap`);
            throw err;
          }
          console.log(`[sync_data] ${name} (${srcLs}) takes the master's id: ${localIdForIdentity} -> ${incomingId}`);
        }

        let affected = 0;
        if (plan === "insert") {
          const [res] = await conn.execute(
            `INSERT INTO login_accounts (id, account_name, account_password, account_email, source_loginserver, password_managed, credential_rev, last_login_date, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              incomingId, name, acct.account_password, acct.account_email || "",
              srcLs,
              flag ?? 0,
              rev ?? 0,
              toMySQLDatetime(acct.last_login_date),
              toMySQLDatetime(acct.created_at),
              toMySQLDatetime(acct.updated_at),
            ] as (string | number | null)[]
          ) as unknown as [{ affectedRows: number }];
          affected = res.affectedRows;
        } else {
          // The row has to be the login the master means, id and name both,
          // and this node must not already hold a newer password for it (a
          // push that overtook this copy on its way here). A copy with no
          // number, from a master too old to count, is taken only for a
          // login held here without a number, not set on the website and
          // not switched off: it never replaces a numbered password and
          // never switches a login back on (revAllows in sync-accounts.ts).
          const [res] = await conn.execute(
            `UPDATE login_accounts
                SET account_password = ?, account_email = ?,
                    password_managed = COALESCE(?, password_managed),
                    credential_rev = COALESCE(?, credential_rev),
                    last_login_date = ?, updated_at = ?
              WHERE id = ? AND account_name = ? AND source_loginserver = ?
                AND ((? IS NOT NULL AND credential_rev <= ?)
                  OR (? IS NULL AND credential_rev = 0 AND password_managed = 0 AND account_password <> ?))`,
            [
              acct.account_password as string, (acct.account_email as string) || "",
              flag,
              rev,
              toMySQLDatetime(acct.last_login_date),
              toMySQLDatetime(acct.updated_at),
              incomingId, name, srcLs,
              rev, rev, rev, DISABLED_PASSWORD,
            ] as (string | number | null)[]
          ) as unknown as [{ affectedRows: number }];
          affected = res.affectedRows;
          if (affected === 0) {
            if (rev === null) unnumberedRefused++;
            else heldBack++;
          }
        }
        // Under the master's id and identity now, whether or not this copy
        // was the newest: its link may be taken.
        reconciledLogins.add(incomingId);
        if (affected > 0) applied++;
        if (acct.account_password === DISABLED_PASSWORD) disabledHere++;
      } catch (err) {
        rowErrors++;
        console.error(`[sync_data] account upsert error for ${acct.account_name}:`, err);
      }
    }
    if (!takesLogins && data.accounts.length > 0) skipped += data.accounts.length;
    if (heldBack > 0) {
      skipped += heldBack;
      console.log(`[sync_data] ${heldBack} login(s) kept as they are: this node already holds a newer password than the copy that arrived`);
    }
    if (unnumberedRefused > 0) {
      skipped += unnumberedRefused;
      console.warn(`[sync_data] ${unnumberedRefused} login(s) kept as they are: the copy that arrived has no number (a master on an older version) and the login here is numbered, set on the website or switched off`);
    }
    if (badRevs > 0) {
      console.warn(`[sync_data] ${badRevs} login(s) from node ${sourceNodeId} refused: credential_rev is not a number`);
    }
    if (takesLogins) {
      // Reported to the master with the next heartbeat: a standby that holds
      // newer passwords than the master is what a restore of the master's
      // database from a backup looks like (credential-order.ts).
      // Written once the transaction has committed (below), and only when
      // the master sent its game logins in full (an older master, which
      // says nothing, always sends them) and every row it sent was compared
      // with the login here: none failed, none was refused and none was
      // left alone for another reason (an id held by another login, a claim).
      // Otherwise the count is forgotten and reported as unknown.
      const accountsComplete = Array.isArray(data.complete) ? data.complete.includes("accounts") : true;
      // -1: forgotten, the next sync applies in full (something failed or
      // was not sent). -2: gone through, with logins that could not be
      // compared; unknown in the report until a later full apply looks again.
      heldBackToNote = !accountsComplete || rowErrors !== rowErrorsBeforeAccounts
        ? -1
        : notCompared > 0 ? -2 : heldBack + unnumberedRefused;
      reportOnChange("logins-not-compared", notCompared > 0 ? [String(notCompared)] : [], (items) =>
        `[sync_data] ${items[0]} login(s) from the master were not compared with the logins here (refused or kept apart, see above), so this node reports its newer-password count as unknown`
      );
    }
    if (conflicts.length > 0) {
      // Not an error that a retry would fix, so it does not hold the rest
      // back; it is written where an admin will see it, every time the
      // master's data is applied, until the two logins are sorted out.
      console.warn(
        `[sync_data] ${conflicts.length} login(s) from the master not taken, their id is held by another login here: `
        + conflicts.slice(0, 10).map((c) => `id ${c.id} is ${c.held} here, ${c.incoming} on the master`).join("; ")
      );
      if (Date.now() - lastIdConflictAuditAt > 60 * 60 * 1000) {
        lastIdConflictAuditAt = Date.now();
        try {
          await auditLog(sourceNodeId, "login_id_conflict", { count: conflicts.length, logins: conflicts.slice(0, 20) });
        } catch (err) {
          console.error("[sync_data] recording the id conflicts failed:", err);
        }
      }
    }
    reportOnChange("login-claim-held", claimHeld, (items) =>
      `[sync_data] ${items.length} login(s) kept their id here because a server claim names it: ${items.slice(0, 10).join("; ")}. `
      + `Look at those server_claims rows before moving the login by hand.`
    );
    if (disabledHere > 0) {
      // A login the master has switched off keeps no link here either.
      await conn.execute(
        `DELETE l FROM account_login_links l JOIN login_accounts la ON la.id = l.login_account_id WHERE la.account_password = ?`,
        [DISABLED_PASSWORD]
      );
    }

    // Upsert admins — match on (account_name, federation_source_node_id).
    // Done before servers: a peer gives these rows its own ids, so the source's
    // login_server_admin_id values are translated through adminIdMap below.
    // Skip blank account names — these are junk records that cause duplication loops
    //
    // World server accounts are passwords, so they follow the rule for game
    // logins: only the master's are written here. From any other node the
    // copies already held are used to translate its world rows' owners, and
    // nothing is added, changed or removed. A copy that another node sent
    // could otherwise be the row the loginserver finds first for that name.
    const syncedAdminNames = new Set<string>();
    const adminPairs: Array<{ sourceId: unknown; localId: number }> = [];
    const adminsNotTaken: string[] = [];
    const ownAdminsKept: string[] = [];
    const adminsTwice: string[] = [];
    const adminsNameClash: string[] = [];
    const adminsUnclear: string[] = [];
    // World server accounts here that a name could not be settled to: links
    // here that point at them are left exactly as they are (planWsAdminLinks).
    const keepAdminIds = new Set<number>();
    // Set when an account could not be looked at: which accounts must be
    // kept is then not known for certain, and no link is written this cycle.
    let adminsIncomplete = false;
    // Copies of the master's accounts matched to one of its accounts for
    // certain this cycle (one copy, not a name settled some other way).
    const resolvedCopyIds = new Set<number>();
    // A name the sender holds more than once (its own account and a copy of
    // another node's, or two copies): one row stands for the account, rows
    // with the same hash map to the same row here, and a name that cannot be
    // settled is not used or written (pickAdminPrimaries).
    const sentAdmins = pickAdminPrimaries(data.admins as Array<Record<string, unknown>>);
    for (const a of sentAdmins.unclear) {
      adminsUnclear.push(`${a.account_name} (listed more than once by node ${sourceNodeId}, with different passwords)`);
      try {
        const [rows] = await conn.execute(
          `SELECT id FROM login_server_admins WHERE account_name = ?`, [String(a.account_name ?? "")]
        ) as unknown as [Array<{ id: number }>];
        for (const r of rows) keepAdminIds.add(Number(r.id));
      } catch (err) {
        rowErrors++;
        adminsIncomplete = true;
        console.error(`[sync_data] reading world server account ${a.account_name} failed:`, err);
      }
    }
    // Every name the sender lists, whatever happens to it below. Only these
    // decide which copies the sender no longer lists.
    for (const a of data.admins) {
      if (typeof a.account_name === "string" && a.account_name.trim() !== "") {
        syncedAdminNames.add(serverNameKey(a.account_name));
      }
    }
    for (const adm of data.admins) {
      try {
        if (!adm.account_name || (adm.account_name as string).trim() === "") continue;
        if (!sentAdmins.primaries.has(adm)) continue;
        const [existingRows] = await conn.execute(
          `SELECT id FROM login_server_admins WHERE account_name = ? AND federation_source_node_id = ? ORDER BY id`,
          [adm.account_name, sourceNodeId] as (string | number)[]
        ) as unknown as [Array<{ id: number }>];
        const [ownRows] = await conn.execute(
          `SELECT id, account_password FROM login_server_admins
            WHERE account_name = ? AND (federation_source_node_id IS NULL OR federation_source_node_id = 0)
            ORDER BY id`,
          [adm.account_name] as string[]
        ) as unknown as [Array<{ id: number; account_password: string | null }>];
        if (ownRows.length > 1) {
          // This node holds the name as its own more than once (older
          // versions): which row is the account is not certain, so none is
          // used or changed.
          adminsUnclear.push(`${adm.account_name} (own rows ${ownRows.map((r) => r.id).join(", ")} here)`);
          for (const r of [...ownRows, ...existingRows]) keepAdminIds.add(Number(r.id));
          continue;
        }
        if (existingRows.length > 1) {
          // Two or more copies of the sender's account here (older
          // versions). Worlds, links and profiles here may point at any of
          // them, so none is picked: nothing is linked or changed for the
          // name, and what points at each copy stays as it is.
          adminsUnclear.push(`${adm.account_name} (copies ${existingRows.map((r) => r.id).join(", ")} of node ${sourceNodeId}'s account here)`);
          for (const r of [...ownRows, ...existingRows]) keepAdminIds.add(Number(r.id));
          continue;
        }
        const existingAdm = existingRows;
        const ownSameName = ownRows;

        if (!takesLogins) {
          if (existingAdm.length > 0 && ownSameName.length > 0) {
            // This node's own account and a copy of the sender's under one
            // name: which one the sender's worlds mean is not certain.
            adminsTwice.push(`${adm.account_name} (own id ${ownSameName[0].id}, copy id ${existingAdm[0].id} of node ${sourceNodeId})`);
            keepAdminIds.add(Number(ownSameName[0].id));
            keepAdminIds.add(Number(existingAdm[0].id));
            continue;
          }
          if (existingAdm.length > 0) {
            adminPairs.push({ sourceId: adm.id, localId: existingAdm[0].id });
            continue;
          }
          // The sender may hold this node's own account as its copy (an
          // account made here, used by a world that registered there).
          // Matched for translating owners only; nothing is written. When
          // the sender sends the hash it has to be this account's.
          if (ownSameName.length > 0) {
            const sentHash = typeof adm.account_password === "string" ? adm.account_password : "";
            if (sentHash !== "" && !sameAdminHash(ownSameName[0].account_password, sentHash)) {
              adminsNameClash.push(`${adm.account_name} (own id ${ownSameName[0].id}, from node ${sourceNodeId})`);
              keepAdminIds.add(Number(ownSameName[0].id));
              continue;
            }
            adminPairs.push({ sourceId: adm.id, localId: ownSameName[0].id });
          } else {
            adminsNotTaken.push(String(adm.account_name));
          }
          continue;
        }

        // This node's own account under the same name (made here before world
        // server accounts were master-only; the master's copy of it is what
        // arrives now). It is taken as the same account only when the master's
        // copy carries exactly the same password hash: a name alone does not
        // prove that (two sites could each have let someone pick it while
        // they were apart). Then it is used for the master's worlds and links,
        // not copied a second time, and left exactly as it is. With a
        // different hash nothing is linked or written, and it is reported.
        if (existingAdm.length === 0 && ownSameName.length > 0) {
          if (!sameAdminHash(ownSameName[0].account_password, adm.account_password)) {
            adminsNameClash.push(`${adm.account_name} (own id ${ownSameName[0].id})`);
            keepAdminIds.add(Number(ownSameName[0].id));
            continue;
          }
          adminPairs.push({ sourceId: adm.id, localId: ownSameName[0].id });
          ownAdminsKept.push(`${adm.account_name} (id ${ownSameName[0].id})`);
          continue;
        }
        if (existingAdm.length > 0 && ownSameName.length > 0) {
          // Written by an older version. Both rows stay exactly as they are,
          // and neither is used for the master's worlds or links: the
          // master's worlds owned by this name keep their owner here. Which
          // row a world signs in with is up to the loginserver, so it is
          // reported for the operator to sort out by hand.
          adminsTwice.push(`${adm.account_name} (own id ${ownSameName[0].id}, copy id ${existingAdm[0].id})`);
          keepAdminIds.add(Number(ownSameName[0].id));
          keepAdminIds.add(Number(existingAdm[0].id));
          continue;
        }

        let localAdminId: number;
        if (existingAdm.length > 0) {
          await conn.execute(
            `UPDATE login_server_admins SET account_password = ?, first_name = ?, last_name = ?, email = ?, registration_date = ? WHERE id = ?`,
            [
              adm.account_password || "", adm.first_name || "",
              adm.last_name || "", adm.email || "",
              toMySQLDatetime(adm.registration_date), existingAdm[0].id,
            ] as (string | number)[]
          );
          localAdminId = existingAdm[0].id;
          resolvedCopyIds.add(localAdminId);
        } else {
          const [ins] = await conn.execute(
            `INSERT INTO login_server_admins (account_name, account_password, first_name, last_name, email, registration_date, registration_ip_address, federation_source_node_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              adm.account_name, adm.account_password || "",
              adm.first_name || "", adm.last_name || "", adm.email || "",
              toMySQLDatetime(adm.registration_date), "", sourceNodeId,
            ] as (string | number)[]
          ) as unknown as [{ insertId: number }];
          localAdminId = Number(ins.insertId);
          resolvedCopyIds.add(localAdminId);
        }
        adminPairs.push({ sourceId: adm.id, localId: localAdminId });
        const [admResult] = await conn.execute(`SELECT ROW_COUNT() as c`) as unknown as [Array<{ c: number }>];
        if (admResult[0].c > 0) applied++;
      } catch (err) {
        rowErrors++;
        adminsIncomplete = true;
        console.error(`[sync_data] admin upsert error for ${adm.account_name}:`, err);
      }
    }

    reportOnChange(`admins-own-kept:${sourceNodeId}`, ownAdminsKept, (items) =>
      `[sync_data] ${items.length} world server account(s) the master sends are this node's own, made here before; they are used as they are and not copied again: `
      + `${items.slice(0, 20).join(", ")}`
    );
    skipped += adminsTwice.length;
    reportOnChange(`admins-twice:${sourceNodeId}`, adminsTwice, (items) =>
      `[sync_data] ${items.length} world server account name(s) are here twice, as this node's own and as a copy of node ${sourceNodeId}'s: `
      + `${items.slice(0, 20).join(", ")}. Both are kept as they are and neither is used for that node's worlds or links; see "World server accounts on more than one node" in docs/game-logins.md.`
    );
    // The sender's other rows for an account taken above, with the same hash.
    sentAdmins.followers.forEach((primary, follower) => {
      const pair = adminPairs.find((p) => p.sourceId === primary.id);
      if (pair) adminPairs.push({ sourceId: follower.id, localId: pair.localId });
    });
    skipped += adminsUnclear.length;
    reportOnChange(`admins-unclear:${sourceNodeId}`, adminsUnclear, (items) =>
      `[sync_data] ${items.length} world server account name(s) could not be matched to one account for certain, so nothing was linked or changed for them: `
      + `${items.slice(0, 20).join(", ")}. Their worlds keep their owner here; see "World server accounts on more than one node" in docs/game-logins.md.`
    );
    skipped += adminsNameClash.length;
    reportOnChange(`admins-name-clash:${sourceNodeId}`, adminsNameClash, (items) =>
      `[sync_data] ${items.length} world server account name(s) node ${sourceNodeId} sends are also this node's own account with a DIFFERENT password, so they may be two different people: `
      + `${items.slice(0, 20).join(", ")}. Nothing is linked or changed for them, and that node's worlds owned by them keep their owner here as it is; see "World server accounts on more than one node" in docs/game-logins.md.`
    );
    skipped += adminsNotTaken.length;
    reportOnChange(`admins-not-taken:${sourceNodeId}`, adminsNotTaken, (items) =>
      `[sync_data] node ${sourceNodeId} is not the master, so its ${items.length} world server account(s) without a copy here were not taken: `
      + `${items.slice(0, 20).join(", ")}. World server accounts are made on the master.`
    );

    // A world server account this node has as the sender's copy, which the
    // sender no longer lists, is removed only when nothing here points at
    // it: no world, no link to a website account and no profile. One that
    // is still in use stays, with whatever hangs on it, and is reported.
    // The statement checks that itself, against the rows as they are.
    // Only the master's list is followed this way: the copies held of any
    // other node's accounts were never written by this version, and are left
    // as they are.
    //
    // And only a copy this node matched for certain to one of the master's
    // accounts at an earlier sync since this version started (its row id is
    // remembered): a copy from before, or one whose name could not be
    // settled, which the master does not list, is kept and reported. So the
    // first sync after an upgrade removes nothing that was never matched.
    // A newer master says whether it sent its accounts at all
    // (admins_sent), so an empty list from it is a real empty list.
    const adminListComplete = syncedAdminNames.size > 0 || data.admins_sent === true;
    if (takesLogins && adminListComplete) {
      const seenKey = `fed:admin-copies-matched:${sourceNodeId}`;
      const matchedBefore = readIdSet(await cacheGet(seenKey));
      const [existingAdmins] = await conn.execute(
        `SELECT id, account_name FROM login_server_admins WHERE federation_source_node_id = ?`,
        [sourceNodeId]
      ) as unknown as [Array<{ id: number; account_name: string }>];
      const keptInUse: string[] = [];
      const keptNeverMatched: string[] = [];
      const removedIds = new Set<number>();
      for (const row of existingAdmins) {
        const key = serverNameKey(String(row.account_name));
        if (syncedAdminNames.has(key)) continue;
        if (!matchedBefore.has(Number(row.id))) {
          keptNeverMatched.push(`${row.account_name} (id ${row.id})`);
          continue;
        }
        const [gone] = await conn.execute(
          `DELETE a FROM login_server_admins a
            WHERE a.id = ? AND a.federation_source_node_id = ?
              AND NOT EXISTS (SELECT 1 FROM login_world_servers w WHERE w.login_server_admin_id = a.id)
              AND NOT EXISTS (SELECT 1 FROM world_server_admin_links l WHERE l.login_server_admin_id = a.id)
              AND NOT EXISTS (SELECT 1 FROM server_profiles p WHERE p.login_server_admin_id = a.id)`,
          [row.id, sourceNodeId]
        ) as unknown as [{ affectedRows: number }];
        if (gone.affectedRows === 0) keptInUse.push(`${row.account_name} (id ${row.id})`);
        else removedIds.add(Number(row.id));
      }
      // Remembered: what was matched before and is still here, and what was
      // matched now. Written after the commit.
      const stillHere = new Set(existingAdmins.map((r) => Number(r.id)));
      const remember = new Set<number>();
      matchedBefore.forEach((id) => { if (stillHere.has(id) && !removedIds.has(id)) remember.add(id); });
      resolvedCopyIds.forEach((id) => remember.add(id));
      copiesToRemember = { key: seenKey, ids: remember };
      reportOnChange(`admins-never-matched:${sourceNodeId}`, keptNeverMatched, (items) =>
        `[sync_data] ${items.length} copy(ies) of node ${sourceNodeId}'s world server accounts are here but not on its list, and were not matched to one of its accounts since this version started: `
        + `${items.slice(0, 20).join(", ")}. They are kept; remove one by hand once it is certain it is not needed.`
      );
      reportOnChange(`admins-kept:${sourceNodeId}`, keptInUse, (items) =>
        `[sync_data] node ${sourceNodeId} no longer lists ${items.length} world server account(s) that a world, a link or a profile here still points at: `
        + `${items.slice(0, 20).join(", ")}. They are kept.`
      );
    }

    // Source admin id -> local admin id. Re-applied on every full apply, so rows
    // written with the source's ids by older versions are corrected in place
    // (the first cycle after a restart always does a full apply, see
    // syncHashesClearedAtStartup).
    const adminIdMap = buildAdminIdMap(adminPairs);
    const unmappedAdmins = new Set<string>();
    // On every node, the master included: the number on a peer's row is the
    // peer's own id for that account. Written here unchanged it would name
    // whichever local account happens to have the same number.
    const localAdminId = (sourceId: unknown, what: string): number | null => {
      const id = remapAdminId(adminIdMap, sourceId);
      if (id === null) {
        skipped++;
        unmappedAdmins.add(`${sourceId} (${what})`);
      }
      return id;
    };

    // Upsert servers — match on (short_name, federation_source_node_id) to preserve stable IDs
    // The source can hold duplicate rows for one short_name; keep its lowest id
    // so peers do not flip between them, and count the rest as skips.
    const syncedShortNames = new Set<string>();
    let keptOwnWorlds = 0;
    const { winners: serverRows, skipped: dupServers } = pickServerWinners(data.servers);
    if (dupServers.length > 0) {
      skipped += dupServers.length;
      console.log(`[sync_data] node ${sourceNodeId} sent ${dupServers.length} duplicate server row(s) (${Array.from(new Set(dupServers.map((d) => d.short_name))).join(", ")}); using the lowest id of each`);
    }
    // The sender's world id -> the row written for it here this cycle, with
    // the short name it was written under. Profiles are applied through this.
    // Two of the sender's ids that land on one row here (names the database
    // takes as the same) leave that row's profile alone, and are reported.
    const acceptedWorlds = new Map<number, { localId: number; shortName: string }>();
    const senderIdOfLocal = new Map<number, number>();
    const ambiguousLocal = new Set<number>();
    const acceptWorld = (sourceId: unknown, localId: number, shortName: unknown) => {
      const n = Number(sourceId);
      if (!Number.isInteger(n) || n <= 0) return;
      const prev = senderIdOfLocal.get(localId);
      if (prev !== undefined && prev !== n) ambiguousLocal.add(localId);
      senderIdOfLocal.set(localId, n);
      acceptedWorlds.set(n, { localId, shortName: String(shortName ?? "") });
    };
    const worldsAmbiguous: string[] = [];
    const ownerUncertain = new Set<number>();
    // Worlds whose owner was set from an account matched this cycle: only
    // their profile's operator follows the world's owner. Others keep the
    // operator their profile has.
    const ownerResolved = new Set<number>();
    // New world rows that found an old profile on their number: the sender's
    // profile is not applied over it.
    const newWorldOldProfile = new Set<number>();
    // A profile naming a world row that is gone is parked first, so a world
    // inserted below cannot take over its number.
    await parkOrphanedProfiles(conn);
    // Whether the sender sent its world server accounts at all. A newer
    // sender says so; for an older one, an empty list is taken to mean this
    // node is not given them (a sender with owned worlds has accounts).
    const adminsSent = typeof data.admins_sent === "boolean"
      ? data.admins_sent
      : Array.isArray(data.admins) && data.admins.length > 0;
    for (const srv of serverRows) {
      try {
        // The sender's copy: a row routed to the sender, or, while the world
        // is connected here (routing cleared), a row whose recorded origin is
        // the sender. Every candidate is looked at; a change is made only
        // when exactly one of them may be changed on the sender's word.
        const { candidates, eligible } = await senderWorldCandidates(conn, String(srv.short_name), sourceNodeId);
        const existingSrv = eligible.length === 1 ? eligible : candidates.slice(0, 1);

        if (candidates.length > 0) {
          if (eligible.length === 0) {
            // Connected through this node, but not its world: it was
            // registered here (or came from a third node). Its name, owner
            // and trust are not this node's to set.
            syncedShortNames.add(srv.short_name as string);
            keptOwnWorlds++;
            continue;
          }
          if (eligible.length > 1) {
            // More than one row here could be the sender's copy: none is
            // changed, and the rows are reported.
            syncedShortNames.add(srv.short_name as string);
            worldsAmbiguous.push(`${srv.short_name} (rows ${eligible.map((c) => c.id).join(", ")})`);
            skipped++;
            continue;
          }
          // A copy of the sender's world: update it. The owner is set only to
          // an account found here for certain. Without one (the sender's
          // owner is not matched here, or the sender has no owner on its row)
          // the owner here stays as it is: a sync never clears an owner.
          // When that leaves an owner here that the sender did not name, or
          // the world's profile here names an operator, the profile is not
          // replaced this cycle either, so a profile tied to an operator here
          // is never swapped for one the sender holds under nobody, or under
          // an account this node cannot match.
          // A node that is not sent world server accounts at all (a mesh
          // node) can match no owner: it still takes the public profile, and
          // keeps the owner it has.
          const mapped = Number(srv.login_server_admin_id || 0) > 0
            ? localAdminId(srv.login_server_admin_id, `server ${srv.short_name}`)
            : null;
          const srvAdminId = mapped !== null && mapped > 0 ? mapped : null;
          const ownerHere = Number(existingSrv[0].owner || 0);
          const profileOwnerHere = Number(existingSrv[0].profile_owner || 0);
          if (profileWaitsForOwner({ adminsSent, mappedOwner: srvAdminId, ownerHere, profileOwnerHere })) ownerUncertain.add(existingSrv[0].id);
          if (srvAdminId !== null) ownerResolved.add(existingSrv[0].id);
          await conn.execute(
            `UPDATE login_world_servers SET long_name = ?, tag_description = ?, login_server_list_type_id = ?, last_login_date = ?,${srvAdminId === null ? "" : " login_server_admin_id = ?,"} is_server_trusted = ?, note = ? WHERE id = ?`,
            [
              // As the sender has them: an empty note stays empty and a list
              // type of 0 stays 0 (the release lists compare them exactly).
              srv.long_name, srv.tag_description ?? "",
              srv.login_server_list_type_id ?? 1, toMySQLDatetime(srv.last_login_date),
              ...(srvAdminId === null ? [] : [srvAdminId]), srv.is_server_trusted ?? 0,
              srv.note ?? null, existingSrv[0].id,
            ] as (string | number | null)[]
          );
          acceptWorld(srv.id, existingSrv[0].id, srv.short_name);
        } else {
          // Skip if this server already exists locally — local copy is authoritative
          const [localSrv] = await conn.execute(
            `SELECT id FROM login_world_servers WHERE short_name = ? AND (federation_source_node_id IS NULL OR federation_source_node_id = 0) LIMIT 1`,
            [srv.short_name] as string[]
          ) as unknown as [Array<{ id: number }>];

          if (localSrv.length > 0) {
            // Local server takes precedence — don't create a federated duplicate
            syncedShortNames.add(srv.short_name as string);
            continue;
          }

          // Also skip if it already exists from a different federation source
          const [otherSrv] = await conn.execute(
            `SELECT id FROM login_world_servers WHERE short_name = ? AND federation_source_node_id IS NOT NULL AND federation_source_node_id != ? LIMIT 1`,
            [srv.short_name, sourceNodeId] as (string | number)[]
          ) as unknown as [Array<{ id: number }>];

          if (otherSrv.length > 0) {
            // Already exists from another node — skip duplicate
            syncedShortNames.add(srv.short_name as string);
            continue;
          }

          // New federated server — insert (admin 0 until it can be mapped)
          const srvAdminId = localAdminId(srv.login_server_admin_id, `server ${srv.short_name}`);
          const [ins] = await conn.execute(
            `INSERT INTO login_world_servers (long_name, short_name, tag_description, login_server_list_type_id, last_login_date, login_server_admin_id, is_server_trusted, note, federation_source_node_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              srv.long_name, srv.short_name, srv.tag_description ?? "",
              srv.login_server_list_type_id ?? 1, toMySQLDatetime(srv.last_login_date),
              srvAdminId ?? 0, srv.is_server_trusted ?? 0,
              srv.note ?? null, sourceNodeId,
            ] as (string | number | null)[]
          ) as unknown as [{ insertId: number; affectedRows: number }];
          // It is this node's copy of the sender's world, for good.
          await recordWorldOrigin(conn, Number(ins.insertId), sourceNodeId);
          if (srvAdminId !== null && srvAdminId > 0) ownerResolved.add(Number(ins.insertId));
          // Profiles naming a world that is gone were parked before this
          // loop, so a new row has none. If one is there all the same, it is
          // not this world's: it stays as it is and the sender's is not
          // applied over it.
          const [already] = await conn.execute(
            `SELECT id FROM server_profiles WHERE world_server_id = ? LIMIT 1`, [Number(ins.insertId)]
          ) as unknown as [Array<{ id: number }>];
          if (already.length > 0) {
            newWorldOldProfile.add(Number(ins.insertId));
            console.warn(`[sync_data] new world row ${ins.insertId} (${srv.short_name}) already has profile ${already[0].id}, left as it is; park it by hand (docs/game-logins.md)`);
          }
          // A new copy has no operator here yet: its public profile is taken
          // even when the owner cannot be matched (it stays 0 until it can).
          acceptWorld(srv.id, Number(ins.insertId), srv.short_name);
          syncedShortNames.add(srv.short_name as string);
          if (ins.affectedRows > 0) applied++;
          continue;
        }
        syncedShortNames.add(srv.short_name as string);
        const [srvResult] = await conn.execute(`SELECT ROW_COUNT() as c`) as unknown as [Array<{ c: number }>];
        if (srvResult[0].c > 0) applied++;
      } catch (err) {
        rowErrors++;
        console.error(`[sync_data] server upsert error for ${srv.short_name}:`, err);
      }
    }

    // A world this node has as the sender's copy, which the sender no longer
    // lists and does not report as connected: its row and its profile stay.
    // Only what the sender last said about it being up is dropped, so the
    // loginserver stops offering it. Nothing here removes a world: a row is
    // never deleted because of where it is, or is no longer, connected.
    const liveShortNames = new Set<string>(
      (data.live_servers || []).map((ls: Record<string, unknown>) => ls.server_short_name as string).filter(Boolean)
    );
    if (keptOwnWorlds > 0) skipped += keptOwnWorlds;
    reportOnChange(`worlds-ambiguous:${sourceNodeId}`, worldsAmbiguous, (items) =>
      `[sync_data] ${items.length} world(s) from node ${sourceNodeId} match more than one row here that could be its copy, so none of them was changed: `
      + `${items.slice(0, 20).join(", ")}. An admin decides which row is the copy (docs/game-logins.md, "Worlds without an origin").`
    );
    if (syncedShortNames.size > 0 || liveShortNames.size > 0) {
      const [existingRows] = await conn.execute(
        `SELECT lws.id, lws.short_name
           FROM login_world_servers lws
           JOIN world_server_origins o ON o.world_server_id = lws.id AND o.origin_node_id = ?
          WHERE lws.federation_source_node_id = ?`,
        [sourceNodeId, sourceNodeId]
      ) as unknown as [Array<{ id: number; short_name: string }>];
      const listedKeys = new Set<string>(Array.from(syncedShortNames).concat(Array.from(liveShortNames)).map((n) => serverNameKey(String(n))));
      const unlisted = existingRows.filter((row) => !listedKeys.has(serverNameKey(String(row.short_name))));
      // Written as down rather than deleted: the loginserver takes a copy
      // without a status row as up.
      for (const row of unlisted) {
        await conn.execute(
          `INSERT INTO federation_server_status (world_server_id, remote_ip, players_online, server_status, zones_booted, updated_at)
           VALUES (?, '', 0, -1, 0, NOW())
           ON DUPLICATE KEY UPDATE server_status = -1, players_online = 0, zones_booted = 0, updated_at = updated_at`,
          [row.id]
        );
      }
      reportUnlistedWorlds(sourceNodeId, unlisted.map((r) => r.short_name));
    }

    // Upsert server profiles — match by short_name to find local server ID
    const profileCount = data.profiles?.length || 0;
    // The sender's world ids that were taken above (one per short name). A
    // profile that names another of the sender's rows with the same short
    // name is not applied: it belongs to a world this node does not follow.
    const profilesOfOtherRows: string[] = [];
    const profilesOwnerUnclear: string[] = [];
    if (data.profiles && data.profiles.length > 0) {
      for (const prof of data.profiles) {
        try {
          // Skip malformed profiles (e.g. from old export bug)
          if (!prof.short_name) continue;
          // A newer sender names its world: the profile goes to the row
          // written for that world this cycle, and only when the names agree.
          let target: { localId: number };
          if (prof.world_id !== undefined && prof.world_id !== null) {
            const accepted = acceptedWorlds.get(Number(prof.world_id));
            const sameName = (a: unknown) => serverNameKey(String(a ?? "")) === serverNameKey(String(prof.short_name));
            if (accepted && ambiguousLocal.has(accepted.localId)) {
              profilesOfOtherRows.push(`${prof.short_name} (world ${prof.world_id}, more than one of the sender's worlds is this row here)`);
              skipped++;
              continue;
            }
            if (!accepted || !sameName(accepted.shortName)) {
              // A world this node does not follow from the sender (its own,
              // or a third node's) is skipped as before; a profile of another
              // row under the name, or under a different name, is reported.
              const winner = serverRows.find((r) => Number(r.id) === Number(prof.world_id));
              if (!winner || !sameName(winner.short_name)) profilesOfOtherRows.push(`${prof.short_name} (world ${prof.world_id})`);
              skipped++;
              continue;
            }
            target = accepted;
          } else {
            // An older sender names no world. Its profile is applied only
            // when that is certain: the sender listed one world under the
            // name, and exactly that one was taken here this cycle.
            const key = serverNameKey(String(prof.short_name));
            const sentUnderName = (data.servers || []).filter(
              (r: Record<string, unknown>) => typeof r.short_name === "string" && serverNameKey(r.short_name) === key
            ).length;
            const takenUnderName = Array.from(acceptedWorlds.values()).filter((a) => serverNameKey(a.shortName) === key);
            const localIds = Array.from(new Set(takenUnderName.map((a) => a.localId)));
            if (sentUnderName !== 1 || localIds.length !== 1 || ambiguousLocal.has(localIds[0])) {
              if (sentUnderName > 1 || localIds.length > 1) {
                profilesOfOtherRows.push(`${prof.short_name} (no world id, and the name is not one world on both sides)`);
              }
              skipped++;
              continue;
            }
            target = { localId: localIds[0] };
          }

          if (newWorldOldProfile.has(target.localId)) {
            skipped++;
            continue;
          }
          // A world whose owner could not be matched here this cycle keeps
          // its profile until it can.
          if (ownerUncertain.has(target.localId)) {
            profilesOwnerUnclear.push(String(prof.short_name));
            skipped++;
            continue;
          }

          // The local row written above for that world.
          const [rows] = await conn.execute(
            `SELECT lws.id, lws.login_server_admin_id, o.origin_node_id AS origin
               FROM login_world_servers lws
               LEFT JOIN world_server_origins o ON o.world_server_id = lws.id
              WHERE lws.id = ?
              LIMIT 1`,
            [target.localId]
          ) as unknown as [Array<{ id: number; login_server_admin_id: number; origin: number | null }>];

          // The sender's copy of a profile replaces this node's only for a
          // world that is the sender's. A world registered here keeps the
          // profile its operator wrote here, wherever it is connected.
          if (rows.length > 0 && !mayBeChangedBy(rows[0].origin, sourceNodeId)) {
            skipped++;
            continue;
          }

          if (rows.length > 0) {
            const localServerId = rows[0].id;
            // The account panel finds profiles by admin id: use the server's
            // (already translated) admin. NULL keeps the current value.
            // Only when that owner was matched this cycle: otherwise (a mesh
            // node, an owner not matched) the profile keeps its operator.
            const profAdminId = ownerResolved.has(localServerId) && rows[0].login_server_admin_id > 0
              ? rows[0].login_server_admin_id
              : null;
            await conn.execute(
              `INSERT INTO server_profiles (world_server_id, login_server_admin_id, description, website_url, discord_url, banner_image_url, expansion_era, custom_ruleset, tags, display_tier, show_player_count, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
               ON DUPLICATE KEY UPDATE
                 login_server_admin_id = COALESCE(VALUES(login_server_admin_id), login_server_admin_id),
                 description = VALUES(description),
                 website_url = VALUES(website_url),
                 discord_url = VALUES(discord_url),
                 banner_image_url = VALUES(banner_image_url),
                 expansion_era = VALUES(expansion_era),
                 custom_ruleset = VALUES(custom_ruleset),
                 tags = VALUES(tags),
                 display_tier = VALUES(display_tier),
                 show_player_count = VALUES(show_player_count),
                 updated_at = NOW()`,
              [
                localServerId,
                profAdminId,
                prof.description ?? null,
                prof.website_url ?? null,
                prof.discord_url ?? null,
                prof.banner_image_url ?? null,
                prof.expansion_era ?? null,
                prof.custom_ruleset ?? null,
                normalizeProfileTags(prof.tags),
                prof.display_tier ?? null,
                prof.show_player_count ?? 1,
              ] as (string | number | null)[]
            );
            const [profResult] = await conn.execute(`SELECT ROW_COUNT() as c`) as unknown as [Array<{ c: number }>];
            if (profResult[0].c > 0) applied++;
          }
        } catch (err) {
          rowErrors++;
          console.error(`[sync_data] profile upsert error for ${prof.short_name}:`, err);
        }
      }
    }
    reportOnChange(`profiles-owner-unclear:${sourceNodeId}`, profilesOwnerUnclear, (items) =>
      `[sync_data] ${items.length} profile(s) from node ${sourceNodeId} were not applied because the world has an operator here (its owner, or the operator on its profile) and node ${sourceNodeId} does not name an owner for certain (it has none there, or one this node cannot match): `
      + `${items.slice(0, 20).join(", ")}. The world's owner and profile here stay as they are; see "World server accounts on more than one node" in docs/game-logins.md.`
    );
    reportOnChange(`profiles-other-rows:${sourceNodeId}`, profilesOfOtherRows, (items) =>
      `[sync_data] node ${sourceNodeId} sent ${items.length} profile(s) whose world id and short name do not match the world row this node follows (a row it holds twice under one name, or a renamed world): `
      + `${items.slice(0, 20).join(", ")}. They were not applied.`
    );

    // Platform tables (platform_accounts, oauth_links, login_links, platform_admins)
    // flow one-way: master → peers. The master never imports these from peers.

    const blockedAccounts = new Set<number>();
    const blocked = (accountId: unknown): boolean => {
      if (!blockedAccounts.has(Number(accountId))) return false;
      skipped++;
      return true;
    };

    // Upsert platform_accounts (identity anchors) — with ID conflict resolution.
    // Mesh nodes may have locally-created accounts whose IDs collide with the
    // master's IDs. Before upserting, detect and relocate any conflicting local
    // account to a high ID, then update all FK references.
    if (takesLogins && data.platform_accounts && data.platform_accounts.length > 0) {
      for (const pa of data.platform_accounts) {
        try {
          if (pa.id) {
            // Check if this ID is occupied by a DIFFERENT local account
            const [existing] = await conn.execute(
              `SELECT id, username, email FROM platform_accounts WHERE id = ? LIMIT 1`,
              [pa.id] as number[]
            ) as unknown as [Array<{ id: number; username: string; email: string }>];

            if (existing.length > 0 && existing[0].email !== pa.email) {
              // ID collision — relocate the local account (and everything that
              // references it) to a high ID. Throws on failure, which skips the
              // upsert below so the local account is never overwritten.
              await relocatePlatformAccount(conn, Number(pa.id), existing[0].username);
            }
            await freeUsername(conn, Number(pa.id), String(pa.username ?? ""));
          }

          await conn.execute(
            `INSERT INTO platform_accounts (id, username, email, email_verified, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               username = VALUES(username),
               email = VALUES(email),
               email_verified = VALUES(email_verified),
               updated_at = VALUES(updated_at)`,
            [
              pa.id, pa.username, pa.email, pa.email_verified || 0,
              toMySQLDatetime(pa.created_at),
              toMySQLDatetime(pa.updated_at),
            ] as (string | number)[]
          );
          const [r] = await conn.execute(`SELECT ROW_COUNT() as c`) as unknown as [Array<{ c: number }>];
          if (r[0].c > 0) applied++;
        } catch (err) {
          rowErrors++;
          // Without the master's account at this id (a local one may still sit
          // there), its child rows below would attach to the wrong account.
          if (pa.id) blockedAccounts.add(Number(pa.id));
          console.error(`[sync_data] platform_accounts upsert error for id ${pa.id}:`, err);
        }
      }

      // Bump AUTO_INCREMENT on platform tables (after commit, see below) so
      // locally-created records never collide with synced master IDs.
      aiFloor = Math.max(...data.platform_accounts.map((p) => (p.id as number) || 0)) + 100000;
    }

    // Upsert platform_oauth_links
    if (takesLogins && data.oauth_links && data.oauth_links.length > 0) {
      for (const ol of data.oauth_links) {
        try {
          if (blocked(ol.platform_account_id)) continue;
          await moveForeignHolder(conn, "platform_oauth_links", "platform_account_id", ol.id, ol.platform_account_id);
          const [sameLogin] = await conn.execute(
            `SELECT id, platform_account_id FROM platform_oauth_links WHERE provider = ? AND provider_user_id = ? AND id != ? AND platform_account_id != ? LIMIT 1`,
            [ol.provider, ol.provider_user_id, ol.id, ol.platform_account_id] as (string | number)[]
          ) as unknown as [Array<{ id: number; platform_account_id: number }>];
          if (sameLogin.length > 0) {
            console.warn(`[sync_data] ${ol.provider} login on local oauth row ${sameLogin[0].id} moves from platform account ${sameLogin[0].platform_account_id} to master account ${ol.platform_account_id}`);
          }
          await conn.execute(
            `INSERT INTO platform_oauth_links (id, platform_account_id, provider, provider_user_id, provider_email, created_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               platform_account_id = VALUES(platform_account_id),
               provider_email = VALUES(provider_email)`,
            [
              ol.id, ol.platform_account_id, ol.provider,
              ol.provider_user_id, ol.provider_email || null,
              toMySQLDatetime(ol.created_at),
            ] as (string | number | null)[]
          );
          const [r] = await conn.execute(`SELECT ROW_COUNT() as c`) as unknown as [Array<{ c: number }>];
          if (r[0].c > 0) applied++;
        } catch (err) {
          rowErrors++;
          console.error(`[sync_data] oauth_links upsert error for id ${ol.id}:`, err);
        }
      }
    }

    // Links between website accounts and game logins. They are the master's
    // to say, like the logins themselves, and only for a login this node
    // holds under the master's id and identity: the link of a login that is
    // in conflict here would tie a website account to a different login.
    if (takesLogins && Array.isArray(data.login_links)) {
      let linksHeld = 0;
      const masterLinkIds: number[] = [];
      // Logins with a link on the master's list that this node did not
      // store in this pass. The link this node already has for such a login
      // is not removed further down (removableLinks).
      const loginsWaiting = new Set<number>();
      for (const ll of data.login_links) {
        let inLinkSavepoint = false;
        const loginId = Number(ll.login_account_id);
        try {
          const linkId = Number(ll.id);
          const ownerId = Number(ll.platform_account_id);
          if (![linkId, ownerId, loginId].every((n) => Number.isInteger(n) && n > 0)) {
            skipped++;
            continue;
          }
          // On the master's list, whether or not it can be stored here now.
          masterLinkIds.push(linkId);
          if (blocked(ownerId)) {
            loginsWaiting.add(loginId);
            continue;
          }
          if (!reconciledLogins.has(loginId)) {
            linksHeld++;
            loginsWaiting.add(loginId);
            continue;
          }

          // One link per login and one row per id: both are looked at
          // before anything is written (planLinkApply in sync-accounts.ts).
          const [near] = await conn.execute(
            `SELECT id, platform_account_id, login_account_id, received_from_node_id
               FROM account_login_links WHERE id = ? OR login_account_id = ?`,
            [linkId, loginId]
          ) as unknown as [Array<{ id: number; platform_account_id: number; login_account_id: number; received_from_node_id: number | null }>];
          const asLocal = (r: (typeof near)[number] | undefined): LocalLink | null => r ? {
            id: Number(r.id),
            platformAccountId: Number(r.platform_account_id),
            loginAccountId: Number(r.login_account_id),
            receivedFrom: r.received_from_node_id === null ? null : Number(r.received_from_node_id),
          } : null;
          const plan = planLinkApply({
            master: { id: linkId, platformAccountId: ownerId, loginAccountId: loginId },
            byId: asLocal(near.find((r) => Number(r.id) === linkId)),
            byLogin: asLocal(near.find((r) => Number(r.login_account_id) === loginId)),
            masterNodeId: sourceNodeId,
          });
          // Replacing a link takes more than one statement (remove the old
          // row, move one out of the way, write the master's). They happen
          // together or not at all.
          await conn.query(`SAVEPOINT link_apply`);
          inLinkSavepoint = true;
          for (const id of plan.remove) {
            await conn.execute(`DELETE FROM account_login_links WHERE id = ?`, [id]);
          }
          for (const id of plan.move) {
            await moveRowToFreshId(conn, "account_login_links", id, `made on this node; the master uses id ${linkId} for login ${loginId}`);
          }

          // proven_at says the owner has proved the login's password. It is
          // the master's value, or none. Only a row that already names the
          // same owner keeps its own, and only when the master is too old to
          // send one: a new owner never inherits the last owner's proof.
          const sentProof = Object.prototype.hasOwnProperty.call(ll, "proven_at");
          const provenAt = ll.proven_at ? toMySQLDatetime(ll.proven_at) : null;
          if (plan.write === "insert") {
            await conn.execute(
              `INSERT INTO account_login_links (id, platform_account_id, login_account_id, linked_at, proven_at, received_from_node_id)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [linkId, ownerId, loginId, toMySQLDatetime(ll.linked_at), provenAt, sourceNodeId] as (string | number | null)[]
            );
          } else if (plan.sameOwner && !sentProof) {
            await conn.execute(
              `UPDATE account_login_links SET received_from_node_id = ? WHERE id = ? AND login_account_id = ?`,
              [sourceNodeId, linkId, loginId]
            );
          } else {
            await conn.execute(
              `UPDATE account_login_links
                  SET platform_account_id = ?, proven_at = ?, received_from_node_id = ?
                WHERE id = ? AND login_account_id = ?`,
              [ownerId, provenAt, sourceNodeId, linkId, loginId] as (string | number | null)[]
            );
          }
          await conn.query(`RELEASE SAVEPOINT link_apply`);
          inLinkSavepoint = false;
          for (const id of plan.remove) {
            console.log(`[sync_data] link ${id} replaced by the master's link ${linkId} for login ${loginId}`);
          }
          applied++;
        } catch (err) {
          if (inLinkSavepoint) {
            try {
              await conn.query(`ROLLBACK TO SAVEPOINT link_apply`);
            } catch (undoErr) {
              console.error(`[sync_data] undoing the half-applied link ${ll.id} failed:`, undoErr);
            }
          }
          rowErrors++;
          if (Number.isInteger(loginId) && loginId > 0) loginsWaiting.add(loginId);
          console.error(`[sync_data] login_links error for id ${ll.id}, left as it was:`, err);
        }
      }
      if (linksHeld > 0) {
        skipped += linksHeld;
        console.warn(`[sync_data] ${linksHeld} link(s) from the master not taken: this node does not hold their login as the master does`);
      }

      // A link the master has removed is removed here too, but only when
      // that is known and not guessed: the master said this is its whole
      // list, and the row is one this node took from the master. A link made
      // on this node is never removed here.
      if (Array.isArray(data.complete) && data.complete.includes("login_links")) {
        try {
          const [received] = await conn.execute(
            `SELECT id, login_account_id FROM account_login_links WHERE received_from_node_id = ?`, [sourceNodeId]
          ) as unknown as [Array<{ id: number; login_account_id: number }>];
          const gone = removableLinks(
            masterLinkIds,
            received.map((r) => ({ id: Number(r.id), loginAccountId: Number(r.login_account_id) })),
            loginsWaiting
          );
          if (gone.waiting > 0) {
            console.log(`[sync_data] ${gone.waiting} link(s) the master has replaced are kept for now: the master's new link for their login is not stored here yet`);
          }
          if (gone.refused) {
            console.warn(`[sync_data] ${gone.ids.length} link(s) taken from the master are no longer on its list, too many to remove at once; left alone`);
          } else {
            for (let k = 0; k < gone.ids.length; k += 500) {
              const chunk = gone.ids.slice(k, k + 500);
              await conn.execute(
                `DELETE FROM account_login_links WHERE received_from_node_id = ? AND id IN (${chunk.map(() => "?").join(",")})`,
                [sourceNodeId, ...chunk]
              );
            }
            if (gone.ids.length > 0) {
              console.log(`[sync_data] removed ${gone.ids.length} link(s) the master no longer has`);
            }
          }
        } catch (err) {
          rowErrors++;
          console.error(`[sync_data] removing links the master no longer has failed:`, err);
        }
      }
    }

    // Upsert platform_admins — handle unique constraint on login_account_id
    if (takesLogins && data.platform_admins && data.platform_admins.length > 0) {
      for (const pa of data.platform_admins) {
        try {
          if (blocked(pa.login_account_id)) continue;
          // A local row holding this id for another account moves to a fresh id
          await moveForeignHolder(conn, "platform_admins", "login_account_id", pa.id, pa.login_account_id);
          // The same account already has a row under another id (unique
          // login_account_id): give that row the master's id instead of
          // deleting it; the upsert then applies the master's role.
          if (pa.login_account_id) {
            const [existing] = await conn.execute(
              `SELECT id FROM platform_admins WHERE login_account_id = ? AND id != ? LIMIT 1`,
              [pa.login_account_id, pa.id] as number[]
            ) as unknown as [Array<{ id: number }>];
            if (existing.length > 0) {
              await conn.execute(`UPDATE platform_admins SET id = ? WHERE id = ?`, [pa.id, existing[0].id] as number[]);
              console.log(`[sync_data] platform_admins row id ${existing[0].id} (login_account_id ${pa.login_account_id}) renumbered to master id ${pa.id}`);
            }
          }

          await conn.execute(
            `INSERT INTO platform_admins (id, login_account_id, role, created_at)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               login_account_id = VALUES(login_account_id),
               role = VALUES(role)`,
            [
              pa.id, pa.login_account_id, pa.role,
              toMySQLDatetime(pa.created_at),
            ] as (string | number)[]
          );
          const [r] = await conn.execute(`SELECT ROW_COUNT() as c`) as unknown as [Array<{ c: number }>];
          if (r[0].c > 0) applied++;
        } catch (err) {
          rowErrors++;
          console.error(`[sync_data] platform_admins upsert error for id ${pa.id}:`, err);
        }
      }
    }

    // Links between website accounts and world server accounts, from the
    // master. A world server account can be linked once (unique key), and
    // rows written by older versions hold the master's own account ids, so
    // bringing these over can mean moving several rows at once. All of it
    // is decided first (planWsAdminLinks in sync-remap.ts): a link whose
    // account is held by a row that will not give it up is left out before
    // anything is touched. What remains is applied inside a savepoint and
    // undone as a whole if any step fails, so a row is never left pointing
    // at no account.
    if (takesLogins && adminsIncomplete && data.ws_admin_links && data.ws_admin_links.length > 0) {
      skipped += data.ws_admin_links.length;
      console.warn(`[sync_data] world server account links from node ${sourceNodeId} were not brought over this cycle: an account could not be looked at, so which links must stay is not known for certain`);
    }
    if (takesLogins && !adminsIncomplete && data.ws_admin_links && data.ws_admin_links.length > 0) {
      const wanted: Array<WantedWsLink & { sourceAdminId: number; linkedAt: unknown }> = [];
      for (const wl of data.ws_admin_links) {
        if (!wl.id || blocked(wl.platform_account_id)) continue;
        const target = localAdminId(wl.login_server_admin_id, `ws_admin_link ${wl.id}`);
        if (!target) continue;
        wanted.push({
          id: Number(wl.id),
          owner: Number(wl.platform_account_id),
          adminId: target,
          sourceAdminId: Number(wl.login_server_admin_id),
          linkedAt: wl.linked_at,
        });
      }
      try {
        const [localRows] = await conn.execute(
          `SELECT l.id, l.platform_account_id AS owner, l.login_server_admin_id AS admin_id,
                  a.id AS admin_row, a.federation_source_node_id AS admin_src
             FROM world_server_admin_links l
             LEFT JOIN login_server_admins a ON a.id = l.login_server_admin_id`
        ) as unknown as [Array<{ id: number; owner: number; admin_id: number; admin_row: number | null; admin_src: number | null }>];
        const wantedById = new Map(wanted.map((w) => [w.id, w]));
        const local: LocalWsLink[] = localRows.map((r) => {
          const w = wantedById.get(Number(r.id));
          // A local row under an id the master uses for another link keeps
          // its owner and its account and only gets a new row id: one of
          // another website account, or one pointing at a world server
          // account made on this node (rows from older versions hold the
          // master's raw account id, never a different local account's).
          const localAdmin = !!w && r.admin_row !== null && !(Number(r.admin_src) > 0)
            && Number(r.admin_id) !== w.sourceAdminId && Number(r.admin_id) !== w.adminId;
          return {
            id: Number(r.id),
            owner: Number(r.owner),
            adminId: Number(r.admin_id),
            displaced: !!w && (isForeignOwner(r.owner, w.owner) || localAdmin),
          };
        });
        const plan = planWsAdminLinks(wanted, local, keepAdminIds);
        if (plan.skipped.length > 0) skipped += plan.skipped.length;
        reportOnChange(`ws-links-skipped:${sourceNodeId}`, plan.skipped.map((k) => `link ${k.id}: ${k.reason}`), (items) =>
          `[sync_data] ${items.length} world server account link(s) from the master left as they are: ${items.slice(0, 20).join("; ")}`
        );

        await conn.query(`SAVEPOINT ws_links`);
        const corrected: string[] = [];
        try {
          for (const a of plan.apply) {
            if (!a.displaces) continue;
            await moveRowToFreshId(conn, "world_server_admin_links", a.id, `the master uses row ${a.id} for website account ${a.owner}`);
          }
          // Rows whose account is about to change are first put on a value
          // no account has, so two corrections cannot block each other (two
          // links swapping accounts). The savepoint makes sure none stays there.
          for (const a of plan.apply) {
            if (a.currentAdminId === null || a.currentAdminId === a.adminId) continue;
            await conn.execute(
              `UPDATE world_server_admin_links SET login_server_admin_id = ? WHERE id = ?`,
              [WS_LINK_PARK_BASE + a.id, a.id]
            );
            corrected.push(`${a.id} -> local admin ${a.adminId}`);
          }
          // A plain UPDATE of the row or a plain INSERT, never "insert or
          // update": if the rows changed since they were read and a unique
          // key is in the way, the statement fails and everything above is
          // undone, where an upsert would rewrite whichever row holds the key.
          let wsChanged = 0;
          for (const a of plan.apply) {
            const w = wantedById.get(a.id)!;
            if (a.currentAdminId === null) {
              await conn.execute(
                `INSERT INTO world_server_admin_links (id, platform_account_id, login_server_admin_id, linked_at)
                 VALUES (?, ?, ?, ?)`,
                [a.id, a.owner, a.adminId, toMySQLDatetime(w.linkedAt)] as (string | number | null)[]
              );
              wsChanged++;
              continue;
            }
            const [res] = await conn.execute(
              `UPDATE world_server_admin_links SET platform_account_id = ?, login_server_admin_id = ? WHERE id = ?`,
              [a.owner, a.adminId, a.id]
            ) as unknown as [{ affectedRows: number }];
            if (res.affectedRows === 0) throw new Error(`link ${a.id} is no longer there`);
            if (a.currentAdminId !== a.adminId) wsChanged++;
          }
          await conn.query(`RELEASE SAVEPOINT ws_links`);
          applied += wsChanged;
          if (corrected.length > 0) {
            console.log(`[sync_data] ws_admin_links: login_server_admin_id corrected for link ${corrected.join(", link ")}`);
          }
        } catch (err) {
          await conn.query(`ROLLBACK TO SAVEPOINT ws_links`);
          rowErrors++;
          console.error(`[sync_data] bringing over world server account links failed, none of them was changed:`, err);
        }
      } catch (err) {
        rowErrors++;
        console.error(`[sync_data] reading world server account links failed:`, err);
      }
    }

    if (unmappedAdmins.size > 0) {
      console.warn(`[sync_data] no local admin for source admin id(s) from node ${sourceNodeId}, left unchanged: ${Array.from(unmappedAdmins).join(", ")}`);
    }

    // Attach profiles that wait for their world, when the match is certain.
    // Nothing is deleted (server-profile-store.ts).
    try {
      reportUnclearProfiles((await attachWaitingProfiles(conn)).unclear);
    } catch (err) {
      rowErrors++;
      console.error(`[sync_data] attaching waiting profiles failed:`, err);
    }

    // Live data. The servers API cache is set after the commit from the
    // entries written here.
    const acceptedLive: Array<Record<string, unknown>> = [];
    const acceptedLiveIds: number[] = [];
    if (data.live_servers && data.live_servers.length > 0) {
      // Write live data to federation_server_status for the loginserver binary.
      // Also adopt local servers that are live on a peer (LB routing case):
      // set their federation_source_node_id so the C++ loginserver shows them.
      for (const ls of data.live_servers) {
        try {
          const shortName = ls.server_short_name as string;
          if (!shortName) continue;
          // Skip servers reclaimed as local earlier in this sync cycle (A-5 race
          // fix), and any world connected here: a peer's report for it is not used.
          if (reclaimedServers.has(shortName) || liveHereNow.has(shortName)) continue;

          // First try: match by (short_name, federation_source_node_id)
          let [rows] = await conn.execute(
            `SELECT id FROM login_world_servers WHERE short_name = ? AND federation_source_node_id = ? ORDER BY id LIMIT 1`,
            [shortName, sourceNodeId] as (string | number)[]
          ) as unknown as [Array<{ id: number }>];

          // Second try: match a local server with NULL federation_source_node_id.
          // This handles LB routing — server registered here but connected to peer.
          if (rows.length === 0) {
            const [localRows] = await conn.execute(
              `SELECT id FROM login_world_servers WHERE short_name = ? AND (federation_source_node_id IS NULL OR federation_source_node_id = 0) LIMIT 1`,
              [shortName] as string[]
            ) as unknown as [Array<{ id: number }>];

            if (localRows.length > 0) {
              // Adopt as federated so the C++ loginserver binary includes it
              if (await adoptLocalWorld(conn, localRows[0].id, shortName, sourceNodeId)) rows = localRows;
            }
          }

          if (rows.length === 0) continue;

          await conn.execute(
            `INSERT INTO federation_server_status (world_server_id, remote_ip, players_online, server_status, zones_booted, updated_at)
             VALUES (?, ?, ?, ?, ?, NOW())
             ON DUPLICATE KEY UPDATE
               remote_ip = VALUES(remote_ip),
               players_online = VALUES(players_online),
               server_status = VALUES(server_status),
               zones_booted = VALUES(zones_booted),
               updated_at = NOW()`,
            [
              rows[0].id,
              (ls.remote_ip as string) || '',
              (ls.players_online as number) || 0,
              (ls.server_status as number) || 0,
              (ls.zones_booted as number) || 0,
            ] as (string | number)[]
          );
          // The row it was written to here, so the page matches by id, not name.
          acceptedLive.push({ ...ls, local_world_id: rows[0].id });
          acceptedLiveIds.push(rows[0].id);
        } catch (err) {
          console.error(`[sync_data] federation_server_status upsert error:`, err);
        }
      }
    }

    if (Array.isArray(data.live_servers)) await markUnlistedDown(conn, sourceNodeId, acceptedLiveIds, data.live_servers_known);
    await conn.commit();
    if (copiesToRemember) {
      await cacheSet(copiesToRemember.key, JSON.stringify(Array.from(copiesToRemember.ids)), SEEN_ADMIN_NAMES_TTL_SECONDS);
    }
    if (heldBackToNote !== null) {
      try {
        if (heldBackToNote === -2) await noteHeldBackUnresolved();
        else if (heldBackToNote < 0) await forgetHeldBack();
        else await noteHeldBack(heldBackToNote);
      } catch (err) {
        console.error("[sync_data] noting the logins that were kept back failed:", err);
      }
    }
    if (Array.isArray(data.live_servers)) cachePeerLive(sourceNodeId, acceptedLive, data.live_servers_known);

    // ALTER TABLE commits implicitly, so it runs only once the transaction is
    // done. Uses max(synced ID) + 100000 as the floor, only if the current
    // AUTO_INCREMENT is lower.
    if (aiFloor > 0) {
      try {
        for (const tbl of ['platform_accounts', 'platform_oauth_links', 'account_login_links', 'platform_admins', 'world_server_admin_links']) {
          const [curAi] = await conn.execute(
            `SELECT AUTO_INCREMENT as ai FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
            [tbl] as string[]
          ) as unknown as [Array<{ ai: number }>];
          if (curAi.length > 0 && curAi[0].ai < aiFloor) {
            await conn.execute(`ALTER TABLE \`${tbl}\` AUTO_INCREMENT = ${aiFloor}`);
            console.log(`[sync_data] bumped ${tbl} AUTO_INCREMENT to ${aiFloor}`);
          }
        }
      } catch (err) {
        rowErrors++;
        console.error(`[sync_data] AUTO_INCREMENT bump error:`, err);
      }
    }

    // Cache the hashes for future skip detection (after commit, so a rolled-back
    // apply is retried next cycle). Row errors are swallowed above so one bad
    // row cannot block the rest; if any happened, do not cache, so the whole
    // set is re-applied next cycle instead of being skipped for days.
    if (rowErrors > 0) {
      console.warn(`[sync_data] ${rowErrors} row error(s) applying data from node ${sourceNodeId}; will re-apply next cycle${skipped > 0 ? ` (${skipped} rows skipped)` : ""}`);
      return applied;
    }
    await cacheSet(stableKey(sourceNodeId), stableHash, SYNC_HASH_TTL_SECONDS);
    await cacheSet(volatileKey(sourceNodeId), volatileHash, SYNC_HASH_TTL_SECONDS);
    await cacheSet(volatileAtKey(sourceNodeId), String(Date.now()), SYNC_HASH_TTL_SECONDS);
    lastCollectionHashes.set(sourceNodeId, collectionHashes);

    // "applied" counts rows the upserts matched: mysql2 connects with
    // CLIENT_FOUND_ROWS, so ROW_COUNT() is 1 for an unchanged row too.
    if (applied > 0) {
      console.log(`[sync_data] Applied ${applied} changes from node ${sourceNodeId}: ${data.accounts.length} accounts, ${data.servers.length} servers, ${data.admins.length} admins, ${profileCount} profiles, ${data.live_servers?.length || 0} live${skipped > 0 ? `, ${skipped} skipped` : ""}`);
    }
  } catch (txErr) {
    try { await conn.rollback(); } catch {}
    throw txErr;
  } finally {
    conn.release();
  }

  return applied;
}

type Conn = Awaited<ReturnType<typeof pool.getConnection>>;

/**
 * Move a local platform account off an id the master owns, along with every
 * row that references it. platform_oauth_links has an FK with no ON UPDATE,
 * so neither order works with FK checks on: they are off for the moves and
 * restored in finally, inside a savepoint so a failure leaves nothing half
 * moved. Every row pointing at the old id moves: from now on the account is
 * always moved before any master row for that id is written, so they are the
 * local account's. (Master rows attached by older versions' failed attempts
 * move too; the upserts that follow give the master's account its own rows
 * back by id or unique key, and moveForeignHolder keeps the local copies.)
 */
async function relocatePlatformAccount(conn: Conn, oldId: number, username: string): Promise<number> {
  const [maxRow] = await conn.execute(
    `SELECT COALESCE(MAX(id), 0) + 1 as next_id FROM platform_accounts WHERE id >= 100000`
  ) as unknown as [Array<{ next_id: number }>];
  const newId = Math.max(Number(maxRow[0].next_id), 100000);
  // server_claims.login_account_id is never rewritten: no code uses it and its
  // old rows do not say what kind of id they hold. While a claim names this
  // id, the account is not moved at all (the master's account at this id is
  // then not taken, and the error is logged), so whatever the claim meant
  // still holds. An admin looks at the claim first.
  const [claims] = await conn.execute(
    `SELECT id FROM server_claims WHERE login_account_id = ? LIMIT 10`, [oldId]
  ) as unknown as [Array<{ id: number }>];
  if (claims.length > 0) {
    throw new Error(
      `local account "${username}" (id ${oldId}) is not moved, because server claim(s) ${claims.map((c) => c.id).join(", ")} name that id; `
      + `look at those server_claims rows (docs/game-logins.md, "Server claims")`
    );
  }
  // Every column that holds a platform account id (platform_admins.login_account_id included).
  // platform_sessions is a table no code uses; it is left alone.
  const refs: Array<[string, string]> = [
    ["world_server_admin_links", "platform_account_id"],
    ["account_login_links", "platform_account_id"],
    ["platform_oauth_links", "platform_account_id"],
    ["platform_admins", "login_account_id"],
    ["game_login_access", "platform_account_id"],
    ["game_login_access", "granted_by"],
    ["game_login_invites", "created_by"],
  ];
  await conn.query(`SAVEPOINT relocate_platform_account`);
  try {
    await conn.query(`SET FOREIGN_KEY_CHECKS = 0`);
    try {
      for (const [table, col] of refs) {
        const [res] = await conn.execute(
          `UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`, [newId, oldId]
        ) as unknown as [{ affectedRows: number }];
        if (res.affectedRows > 0) console.log(`[sync_data] moved ${res.affectedRows} ${table} row(s) of "${username}" to platform account ${newId}`);
      }
      await conn.execute(`UPDATE platform_accounts SET id = ? WHERE id = ?`, [newId, oldId]);
    } finally {
      await conn.query(`SET FOREIGN_KEY_CHECKS = 1`);
    }
    await conn.query(`RELEASE SAVEPOINT relocate_platform_account`);
  } catch (err) {
    try { await conn.query(`ROLLBACK TO SAVEPOINT relocate_platform_account`); } catch (e) { console.error(`[sync_data] savepoint rollback failed:`, e); }
    console.error(`[sync_data] relocating local platform_account "${username}" off id ${oldId} failed:`, err);
    throw err;
  }
  console.log(`[sync_data] relocated local platform_account "${username}" id ${oldId} -> ${newId}`);
  return newId;
}

/**
 * Before a master account is upserted: the name it has may still be held by
 * another row here, because its owner picked it on the main site. Where
 * username carries a unique key, the upsert would otherwise hit that other
 * row and write the master account's email over it; without one, two rows
 * would share a sign-in name. The holder is renamed instead. If it is the
 * master's too, it has a new name in this same data and gets it when its own
 * row is applied.
 */
async function freeUsername(conn: Conn, accountId: number, username: string): Promise<void> {
  if (!username) return;
  const [holders] = await conn.execute(
    `SELECT id, username FROM platform_accounts WHERE username = ? AND id <> ?`, [username, accountId] as (string | number)[]
  ) as unknown as [Array<{ id: number; username: string }>];
  for (const holder of holders) {
    const renamed = displacedUsername(holder.username, Number(holder.id), randomBytes(2).toString("hex"));
    await conn.execute(`UPDATE platform_accounts SET username = ? WHERE id = ?`, [renamed, holder.id] as (string | number)[]);
    console.warn(`[sync_data] platform account ${holder.id} is now "${renamed}": the master's account ${accountId} is called "${username}"`);
  }
}

/**
 * Before a master row is upserted by its id: if a local row already holds that
 * id for a different owner, move the local row to a fresh id instead of
 * overwriting it.
 */
async function moveForeignHolder(conn: Conn, table: string, ownerCol: string, id: unknown, sourceOwner: unknown): Promise<void> {
  if (!id) return;
  const [rows] = await conn.execute(
    `SELECT ${ownerCol} AS owner FROM ${table} WHERE id = ? LIMIT 1`, [id] as number[]
  ) as unknown as [Array<{ owner: number }>];
  if (rows.length === 0 || !isForeignOwner(rows[0].owner, sourceOwner)) return;
  await moveRowToFreshId(conn, table, id, `${ownerCol} ${rows[0].owner}; master row ${id} is ${ownerCol} ${sourceOwner}`);
}

/** Renumber a local row to a fresh id (>= 100000, above anything in the table). */
async function moveRowToFreshId(conn: Conn, table: string, id: unknown, why: string): Promise<void> {
  const [maxRow] = await conn.execute(
    `SELECT COALESCE(MAX(id), 0) + 1 as next_id FROM ${table}`
  ) as unknown as [Array<{ next_id: number }>];
  const newId = Math.max(Number(maxRow[0].next_id), 100000);
  await conn.execute(`UPDATE ${table} SET id = ? WHERE id = ?`, [newId, id] as number[]);
  console.log(`[sync_data] moved local ${table} row ${id} to id ${newId} (${why})`);
}

/**
 * A world registered here is connected to a peer right now. The row is marked
 * with that peer so the loginserver lists it with the peer's address. That
 * mark is routing and nothing else: before it is set, the world is written
 * down as registered here (world-origin.ts), so no later sync from that peer
 * may change its owner, its profile or the row itself.
 */
async function adoptLocalWorld(
  conn: Pick<PoolConnection, "execute">,
  worldServerId: number,
  shortName: string,
  sourceNodeId: number
): Promise<boolean> {
  if (!liveHereKnown) {
    reportOnChange(`live-unknown:${sourceNodeId}`, [shortName], () =>
      `[sync_data] node ${sourceNodeId} reports world "${shortName}" (id ${worldServerId}), registered here, as live on itself; this node's own world list could not be read, so it is not handed over this cycle`
    );
    return false;
  }
  if (liveHereNow.has(shortName) || reclaimedServers.has(shortName)) {
    reportOnChange(`live-here:${sourceNodeId}:${shortName}`, [shortName], () =>
      `[sync_data] node ${sourceNodeId} reports world "${shortName}" (id ${worldServerId}) as live on itself, but it is connected here; the report is ignored`
    );
    return false;
  }
  await recordWorldOrigin(conn, worldServerId, REGISTERED_HERE);
  await conn.execute(
    `UPDATE login_world_servers SET federation_source_node_id = ? WHERE id = ?`,
    [sourceNodeId, worldServerId]
  );
  console.log(`[sync_data] world "${shortName}" (id ${worldServerId}), registered here, is live on node ${sourceNodeId}`);
  return true;
}

/** Update the live server cache and federation_server_status (changes frequently). */
async function applyLiveServers(
  liveServers: Array<Record<string, unknown>> | undefined,
  sourceNodeId: number,
  known?: boolean
): Promise<void> {
  const accepted: Array<Record<string, unknown>> = [];
  const acceptedIds: number[] = [];
  const conn = await pool.getConnection();
  try {
    if (liveServers && liveServers.length > 0) {
      for (const ls of liveServers) {
        const shortName = ls.server_short_name as string;
        if (!shortName) continue;
        // A world connected here: a peer's report for it is not used.
        if (reclaimedServers.has(shortName) || liveHereNow.has(shortName)) continue;

        let [rows] = await conn.execute(
          `SELECT id FROM login_world_servers WHERE short_name = ? AND federation_source_node_id = ? ORDER BY id LIMIT 1`,
          [shortName, sourceNodeId] as (string | number)[]
        ) as unknown as [Array<{ id: number }>];

        // Also check for local servers (LB routing case)
        if (rows.length === 0) {
          const [localRows] = await conn.execute(
            `SELECT id FROM login_world_servers WHERE short_name = ? AND (federation_source_node_id IS NULL OR federation_source_node_id = 0) LIMIT 1`,
            [shortName] as string[]
          ) as unknown as [Array<{ id: number }>];
          if (localRows.length > 0) {
            if (await adoptLocalWorld(conn, localRows[0].id, shortName, sourceNodeId)) rows = localRows;
          }
        }

        if (rows.length === 0) continue;
        await conn.execute(
          `INSERT INTO federation_server_status (world_server_id, remote_ip, players_online, server_status, zones_booted, updated_at)
           VALUES (?, ?, ?, ?, ?, NOW())
           ON DUPLICATE KEY UPDATE
             remote_ip = VALUES(remote_ip),
             players_online = VALUES(players_online),
             server_status = VALUES(server_status),
             zones_booted = VALUES(zones_booted),
             updated_at = NOW()`,
          [
            rows[0].id,
            (ls.remote_ip as string) || '',
            (ls.players_online as number) || 0,
            (ls.server_status as number) || 0,
            (ls.zones_booted as number) || 0,
          ] as (string | number)[]
        );
        accepted.push({ ...ls, local_world_id: rows[0].id });
        acceptedIds.push(rows[0].id);
      }
    }
    if (Array.isArray(liveServers)) await markUnlistedDown(conn, sourceNodeId, acceptedIds, known);
  } finally { conn.release(); }
  if (Array.isArray(liveServers)) cachePeerLive(sourceNodeId, accepted, known);
}

/**
 * Whether this node takes game logins from that peer. The same decision the
 * full apply makes, for the paths that run without it.
 */
/**
 * The held-back count describes the last comparison with the master's game
 * logins. When a pull from the master fails, or its apply is rolled back,
 * that comparison may no longer hold, so the count is reported as unknown
 * until a full apply succeeds again (credential-order.ts).
 */
async function forgetHeldBackAfterFailure(peerId: number): Promise<void> {
  try {
    if (await takesGameLoginsFrom(peerId)) await forgetHeldBack();
  } catch (err) {
    console.error(`[sync_data] forgetting the held-back count failed:`, err);
  }
}

async function takesGameLoginsFrom(sourceNodeId: number): Promise<boolean> {
  const selfNode = await getSelfNode();
  const [senderRows] = await pool.execute(
    `SELECT is_master, node_tier FROM federation_nodes WHERE id = ? LIMIT 1`, [sourceNodeId]
  ) as unknown as [Array<{ is_master: number; node_tier: string | null }>];
  return acceptsGameLogins({
    selfIsMaster: selfNode ? selfNode.isMaster : null,
    senderIsMaster: senderRows.length > 0 && Number(senderRows[0].is_master) === 1,
    senderTier: senderRows.length > 0 ? senderRows[0].node_tier : null,
  });
}

/**
 * Refresh only volatile columns (login timestamps) from a peer's export,
 * without re-running the full upsert/reconcile path.
 *
 * It follows the rules of the full apply. A login's timestamps are taken only
 * where the login itself would be taken, and only for the row that is the
 * same login here (same id, same name, same source), so an id that means a
 * different login on this node is never touched. A world's timestamp is taken
 * only for a copy that came from that peer.
 */
async function applyVolatileRefresh(data: SyncDataResponse, sourceNodeId: number, takesLogins: boolean): Promise<void> {
  const conn = await pool.getConnection();
  try {
    const accts: Array<{ id: number; name: string; source: string; login: string | null; updated: string | null }> = [];
    for (const acct of takesLogins ? data.accounts || [] : []) {
      const parsed = parseSyncedAccount(acct);
      if (!parsed) continue;
      accts.push({
        ...parsed,
        login: toMySQLDatetime(acct.last_login_date),
        updated: toMySQLDatetime(acct.updated_at),
      });
    }
    const CHUNK = 500;
    for (let i = 0; i < accts.length; i += CHUNK) {
      const chunk = accts.slice(i, i + CHUNK);
      const params: (string | number | null)[] = [];
      let caseLogin = "";
      let caseUpdated = "";
      for (const a of chunk) {
        caseLogin += " WHEN ? THEN ?";
        params.push(a.id, a.login);
      }
      for (const a of chunk) {
        caseUpdated += " WHEN ? THEN ?";
        params.push(a.id, a.updated);
      }
      for (const a of chunk) params.push(a.id, a.name, a.source);
      await conn.execute(
        `UPDATE login_accounts SET
           last_login_date = CASE id${caseLogin} ELSE last_login_date END,
           updated_at = CASE id${caseUpdated} ELSE updated_at END
         WHERE (id, account_name, source_loginserver) IN (${chunk.map(() => "(?,?,?)").join(",")})`,
        params
      );
    }
    // The same rows a full apply would change: the sender's lowest id per
    // name, and only when exactly one row here may take the sender's word.
    const { winners } = pickServerWinners(data.servers || []);
    for (const srv of winners) {
      if (!srv.short_name) continue;
      const { eligible } = await senderWorldCandidates(conn, String(srv.short_name), sourceNodeId);
      if (eligible.length !== 1) continue;
      await conn.execute(
        `UPDATE login_world_servers SET last_login_date = ? WHERE id = ?`,
        [toMySQLDatetime(srv.last_login_date), eligible[0].id]
      );
    }
  } finally {
    conn.release();
  }
}

interface WorldCandidate { id: number; owner: number | null; origin: number | null; profile_owner: number | null }

/**
 * The rows here that could be the sender's copy of a world: a row routed to
 * the sender, or, while the world is connected here (routing cleared), a row
 * whose recorded origin is the sender. `eligible` are those the sender may
 * change (mayBeChangedBy).
 */
async function senderWorldCandidates(
  conn: { execute: (sql: string, params: (string | number)[]) => Promise<unknown> },
  shortName: string,
  sourceNodeId: number
): Promise<{
  candidates: Array<WorldCandidate>;
  eligible: Array<WorldCandidate>;
}> {
  const [candidates] = await conn.execute(
    `SELECT lws.id, lws.login_server_admin_id AS owner, o.origin_node_id AS origin,
            p.login_server_admin_id AS profile_owner
       FROM login_world_servers lws
       LEFT JOIN world_server_origins o ON o.world_server_id = lws.id
       LEFT JOIN server_profiles p ON p.world_server_id = lws.id
      WHERE lws.short_name = ?
        AND (lws.federation_source_node_id = ?
             OR (o.origin_node_id = ? AND (lws.federation_source_node_id IS NULL OR lws.federation_source_node_id = 0)))
      ORDER BY lws.id`,
    [shortName, sourceNodeId, sourceNodeId]
  ) as [Array<WorldCandidate>];
  return { candidates, eligible: candidates.filter((c) => mayBeChangedBy(c.origin, sourceNodeId)) };
}

/** Check if a change came from the origin node for a given record. */
async function isOriginNode(
  tableName: string,
  rowId: number,
  claimedOriginNodeId: number
): Promise<boolean> {
  // Primary: check origin map (authoritative, survives changelog pruning)
  const mapRows = await db
    .select({ originNodeId: federationOriginMap.originNodeId })
    .from(federationOriginMap)
    .where(
      and(
        eq(federationOriginMap.tableName, tableName),
        eq(federationOriginMap.rowId, rowId)
      )
    )
    .limit(1);

  if (mapRows.length > 0) {
    return mapRows[0].originNodeId === claimedOriginNodeId;
  }

  // Fallback: check changelog for the original insert
  const logRows = await db
    .select({ originNodeId: federationChangelog.originNodeId })
    .from(federationChangelog)
    .where(
      sql`${federationChangelog.tableName} = ${tableName}
        AND ${federationChangelog.rowId} = ${rowId}
        AND ${federationChangelog.operation} = 'insert'`
    )
    .orderBy(federationChangelog.id)
    .limit(1);

  if (logRows.length > 0) {
    // Backfill origin map for future lookups
    await db.insert(federationOriginMap).values({
      tableName,
      rowId,
      originNodeId: logRows[0].originNodeId,
      createdAt: new Date(),
    }).onDuplicateKeyUpdate({ set: { originNodeId: logRows[0].originNodeId } });
    return logRows[0].originNodeId === claimedOriginNodeId;
  }

  // Last resort: assume local ownership for records with no provenance
  const self = await getSelfNode();
  if (claimedOriginNodeId === self?.id) return true;

  // Record is unknown — reject the claim to be safe
  return false;
}

/** Record origin ownership for a row. Called on inserts. */
async function recordOrigin(tableName: string, rowId: number, originNodeId: number) {
  await db.insert(federationOriginMap).values({
    tableName,
    rowId,
    originNodeId,
    createdAt: new Date(),
  }).onDuplicateKeyUpdate({ set: { originNodeId } });
}

/** Apply a single change to the local database. */
async function applyChange(change: ChangeEntry) {
  const { table_name, row_id, operation, payload, origin_node_id } = change;

  // Defense-in-depth: re-check table whitelist
  if (!SYNCED_TABLES.has(table_name)) {
    throw new Error(`Table ${table_name} not in sync whitelist`);
  }

  // Sanitize payload columns against per-table whitelist
  const safePayload = sanitizePayload(table_name, payload);

  switch (operation) {
    case "insert":
      await applyInsert(table_name, row_id, safePayload);
      // Record origin ownership so future updates/deletes can be verified
      await recordOrigin(table_name, row_id, origin_node_id);
      break;
    case "update":
      await applyUpdate(table_name, row_id, safePayload);
      break;
    case "delete":
      // Deletes are NOT applied from remote nodes (origin authority).
      // This is a safety net — we already filter in the caller.
      break;
  }

  // NOTE: We no longer re-log applied remote changes into the local changelog.
  // This was causing exponential changelog growth — every change from a peer
  // got echoed back, creating 137K+ duplicate entries.
}

async function applyInsert(tableName: string, rowId: number, payload: Record<string, unknown>) {
  const conn = await pool.getConnection();
  try {
    const columns = Object.keys(payload);
    const placeholders = columns.map(() => "?").join(", ");
    const values = columns.map((c) => payload[c]);
    const colNames = columns.map((c) => `\`${c}\``).join(", ");

    await conn.execute(
      `INSERT IGNORE INTO \`${tableName}\` (${colNames}) VALUES (${placeholders})`,
      values as (string | number | null)[]
    );
  } finally {
    conn.release();
  }
}

async function applyUpdate(tableName: string, rowId: number, payload: Record<string, unknown>) {
  const conn = await pool.getConnection();
  try {
    const columns = Object.keys(payload).filter((c) => c !== "id");
    if (columns.length === 0) return;

    const setClause = columns.map((c) => `\`${c}\` = ?`).join(", ");
    const values = columns.map((c) => payload[c]);
    values.push(rowId);

    await conn.execute(
      `UPDATE \`${tableName}\` SET ${setClause} WHERE id = ?`,
      values as (string | number | null)[]
    );
  } finally {
    conn.release();
  }
}
