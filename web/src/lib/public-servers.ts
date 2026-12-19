import { db } from "@/lib/db";
import { loginWorldServers, serverProfiles, platformConfig, federationNodes } from "@/db/schema";
import { inArray, eq } from "drizzle-orm";
import http from "http";
import { dedupeLiveServers } from "@/lib/loginserver-api";
import { getClientSupportSummaries, type ClientSupportSummary } from "@/lib/client-probe/store";
import { activityFor, publicStatus, parseThresholds, DEFAULT_THRESHOLDS, type Activity, type ActivityThresholds } from "@/lib/activity";

/**
 * The public server directory: live worlds from the loginserver, federated
 * worlds from peers, and claimed worlds that are currently offline, enriched
 * with profile settings (tier, trust). Shared by /api/servers, the directory
 * page and the home page so they all render the same list.
 *
 * getServerListWithCounts() keeps exact player counts (admin pages only);
 * getPublicServerList() replaces them with an activity band (lib/activity.ts).
 */

/**
 * The registration row for a live world. The loginserver's world id wins: a
 * renamed world gets a new row with the same short name, and matching by name
 * first would show the old row's details and client badges. Name matching is
 * the fallback for a world still connected as id 0.
 */
function matchDbServer<T extends { id: number; shortName: string | null; longName: string | null }>(
  dbServers: T[],
  live: { world_id?: unknown; server_short_name?: unknown; server_long_name?: unknown }
): T | undefined {
  const id = Number(live.world_id) || 0;
  if (id > 0) {
    const byId = dbServers.find((d) => d.id === id);
    if (byId) return byId;
  }
  return dbServers.find((d) => d.shortName === live.server_short_name || d.longName === live.server_long_name);
}

export interface PublicServer {
  server_long_name: string;
  server_short_name: string;
  server_list_type_id: number;
  server_status: number;
  zones_booted: number;
  /** Exact count: only in getServerListWithCounts(), never in the public list. */
  players_online?: number;
  /** Idle / low / medium / high: what the public site shows instead of a count. */
  activity: Activity;
  world_id: number;
  db_id?: number | null;
  is_trusted?: boolean;
  is_claimed?: boolean;
  tag_description?: string | null;
  display_tier?: string;
  tier_override?: boolean;
  show_player_count?: boolean;
  is_federated?: boolean;
  is_offline?: boolean;
  federation_node_id?: number | null;
  federation_node_name?: string | null;
  /** Clients the world accepts, from the client probe; null = not checked yet. */
  client_support?: ClientSupportSummary | null;
  [key: string]: unknown;
}

/** Map population tier to loginserver list type id (shown in EQ client). */
const tierToListType: Record<string, number> = { high: 1, medium: 2, low: 3 };

/** In-memory response cache to avoid hammering DB on every poll. */
let cachedResponse: { data: any; expires: number } | null = null;
const CACHE_TTL_MS = 10_000; // 10 seconds

/** Throttle list type sync to once per 60s. */
let lastSyncTime = 0;
const SYNC_INTERVAL_MS = 60_000;

async function getLiveServers() {
  const apiUrl = process.env.LOGINSERVER_API_URL || "http://loginserver:6000";
  const token = process.env.LOGINSERVER_API_TOKEN || "";
  return new Promise<any[]>((resolve) => {
    const req = http.get(`${apiUrl}/v1/servers/list`, {
      headers: { Authorization: `Bearer ${token}` },
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => data += chunk);
      res.on("end", () => {
        try {
          const json = JSON.parse(data);
          resolve(dedupeLiveServers(Array.isArray(json) ? json : []));
        } catch { resolve([]); }
      });
    });
    req.on("error", () => resolve([]));
    req.setTimeout(5000, () => { req.destroy(); resolve([]); });
  });
}

/** Activity thresholds from Admin -> tier settings; defaults if unset or unreadable. */
export async function getActivityThresholds(): Promise<ActivityThresholds> {
  try {
    const rows = await db.select().from(platformConfig).where(
      inArray(platformConfig.configKey, ["tier_high_min_players", "tier_medium_min_players"])
    );
    const map = new Map(rows.map((r) => [r.configKey, r.configValue]));
    return parseThresholds(map.get("tier_medium_min_players"), map.get("tier_high_min_players"));
  } catch {
    return DEFAULT_THRESHOLDS;
  }
}

/** In-game list type tier (high/medium/low): the activity band, with Idle shown as Low. */
function autoTier(playersOnline: number, t: ActivityThresholds): string {
  const a = activityFor(playersOnline, t);
  return a === "idle" ? "low" : a;
}

/** The public directory: an activity band per world, never an exact count. */
export async function getPublicServerList(): Promise<PublicServer[]> {
  const list = await getServerListWithCounts();
  return list.map(toPublicServer);
}

/**
 * Drop the exact count and the admin-only tier fields from one entry, and
 * reduce server_status to up / down / locked (a world reports its player
 * count as its status).
 */
export function toPublicServer(s: PublicServer): PublicServer {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { players_online, show_player_count, display_tier, tier_override, ...rest } = s;
  return { ...rest, server_status: publicStatus(s.server_status) } as PublicServer;
}

/** The directory with exact player counts. Admin pages and internal use only. */
export async function getServerListWithCounts(): Promise<PublicServer[]> {
  const now = Date.now();
  if (cachedResponse && now < cachedResponse.expires) {
    return cachedResponse.data;
  }

  const [liveServers, dbServers, profiles, fedNodes, clientSupport] = await Promise.all([
    getLiveServers(),
    db.select().from(loginWorldServers).catch(() => [] as any[]),
    db.select().from(serverProfiles).catch(() => [] as any[]),
    db.select({ id: federationNodes.id, name: federationNodes.name }).from(federationNodes).catch(() => [] as any[]),
    getClientSupportSummaries().catch(() => new Map<number, ClientSupportSummary>()),
  ]);
  const nodeMap = new Map(fedNodes.map((n: any) => [n.id, n.name]));

  const thresholds = await getActivityThresholds();

  const enriched = liveServers.map((live: any) => {
    const dbMatch = matchDbServer(dbServers, live);
    const adminId = dbMatch?.loginServerAdminId || 0;
    const profile = dbMatch
      ? profiles.find((p) => p.worldServerId === dbMatch.id || (adminId > 0 && p.loginServerAdminId === adminId))
      : null;

    const manualTier = profile?.displayTier;
    const effectiveTier = manualTier || autoTier(live.players_online ?? 0, thresholds);
    const showPlayerCount = profile?.showPlayerCount ?? 1;

    // Strip sensitive IPs from live server data
    const { local_ip, remote_ip, ...safeFields } = live;
    return {
      ...safeFields,
      players_online: live.players_online ?? 0,
      activity: activityFor(live.players_online, thresholds),
      db_id: dbMatch?.id ?? null,
      is_trusted: dbMatch?.isServerTrusted ? true : adminId > 0,
      tag_description: dbMatch?.tagDescription || null,
      is_claimed: adminId > 0,
      display_tier: effectiveTier,
      tier_override: manualTier ? true : false,
      show_player_count: !!showPlayerCount,
      federation_node_id: dbMatch?.federationSourceNodeId || null,
      federation_node_name: dbMatch?.federationSourceNodeId ? (nodeMap.get(dbMatch.federationSourceNodeId) || null) : null,
    };
  });

  // Include federated servers — use cached live data from federation sync
  let federatedLive: Array<Record<string, unknown>> = [];
  try {
    const { getFederatedLiveServers } = await import("@/lib/federation/sync");
    federatedLive = getFederatedLiveServers();
  } catch {}

  const liveShortNames = new Set(liveServers.map((l: any) => l.server_short_name));
  const liveNames = new Set(liveServers.map((l: any) => l.server_long_name));
  const federatedServers = dbServers
    .filter((d) => d.federationSourceNodeId && d.federationSourceNodeId > 0)
    .filter((d) => !liveShortNames.has(d.shortName) && !liveNames.has(d.longName))
    .map((d) => {
      const profile = profiles.find(
        (p) => p.worldServerId === d.id || ((d.loginServerAdminId || 0) > 0 && p.loginServerAdminId === d.loginServerAdminId)
      );
      // Match with cached live data from federation: by the row each entry
      // was written to here, and by name only for an entry without one.
      const liveFed = cachedLiveFor(federatedLive, d);
      const manualTier = profile?.displayTier;
      const playersOnline = liveFed?.players_online ?? 0;
      const effectiveTier = manualTier || autoTier(playersOnline, thresholds);
      const showPlayerCount = profile?.showPlayerCount ?? 1;
      return {
        server_long_name: d.longName,
        server_short_name: d.shortName,
        server_list_type_id: d.loginServerListTypeId,
        server_status: liveFed?.server_status ?? -1,
        zones_booted: liveFed?.zones_booted ?? 0,
        players_online: playersOnline,
        activity: activityFor(playersOnline, thresholds),
        world_id: liveFed?.world_id ?? 0,
        db_id: d.id,
        is_trusted: d.isServerTrusted ? true : (d.loginServerAdminId || 0) > 0,
        tag_description: d.tagDescription || null,
        is_claimed: (d.loginServerAdminId || 0) > 0,
        display_tier: effectiveTier,
        tier_override: manualTier ? true : false,
        show_player_count: !!showPlayerCount,
        is_federated: true,
        federation_node_id: d.federationSourceNodeId,
        federation_node_name: nodeMap.get(d.federationSourceNodeId!) || null,
      };
    });

  // Include local DB servers that have profiles but aren't currently live
  // (or are live on a peer loginserver via load-balanced DNS)
  const offlineLocal = dbServers
    .filter((d) => !d.federationSourceNodeId || d.federationSourceNodeId === 0)
    .filter((d) => {
      // Skip servers already in live results
      const isLive = liveServers.some(
        (l: any) => l.server_short_name === d.shortName || l.server_long_name === d.longName
      );
      return !isLive;
    })
    .filter((d) => {
      // Only include servers that have a profile (claimed/configured)
      const adminId = d.loginServerAdminId || 0;
      return profiles.some((p) => p.worldServerId === d.id || (adminId > 0 && p.loginServerAdminId === adminId));
    })
    .map((d) => {
      const adminId = d.loginServerAdminId || 0;
      const profile = profiles.find(
        (p) => p.worldServerId === d.id || (adminId > 0 && p.loginServerAdminId === adminId)
      );
      // Check federated live cache — the server may be connected to a peer
      // loginserver via load-balanced DNS instead of this one
      const liveFed = cachedLiveFor(federatedLive, d);
      const isLiveOnPeer = liveFed && (liveFed.server_status >= 0 || liveFed.zones_booted > 0);
      const playersOnline = liveFed?.players_online ?? 0;
      const manualTier = profile?.displayTier;
      const effectiveTier = manualTier || (isLiveOnPeer ? autoTier(playersOnline, thresholds) : "low");
      const showPlayerCount = profile?.showPlayerCount ?? 1;
      return {
        server_long_name: d.longName,
        server_short_name: d.shortName,
        server_list_type_id: d.loginServerListTypeId,
        server_status: liveFed?.server_status ?? -1,
        zones_booted: liveFed?.zones_booted ?? 0,
        players_online: isLiveOnPeer ? playersOnline : 0,
        activity: activityFor(isLiveOnPeer ? playersOnline : 0, thresholds),
        world_id: liveFed?.world_id ?? 0,
        db_id: d.id,
        is_trusted: d.isServerTrusted ? true : adminId > 0,
        tag_description: d.tagDescription || null,
        is_claimed: adminId > 0,
        display_tier: effectiveTier,
        tier_override: manualTier ? true : false,
        show_player_count: !!showPlayerCount,
        ...(isLiveOnPeer ? {} : { is_offline: true }),
      };
    });

  // Deduplicate by short_name — live entries come first so they take priority
  const seen = new Set<string>();
  const allServers = [...enriched, ...federatedServers, ...offlineLocal].filter((s) => {
    const key = s.server_short_name?.toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((s) => ({
    ...s,
    client_support: s.db_id ? clientSupport.get(s.db_id) ?? null : null,
  }));

  // Cache the response
  cachedResponse = { data: allServers, expires: now + CACHE_TTL_MS };

  // Auto-sync in-game list type (throttled to once per 60s)
  if (now - lastSyncTime > SYNC_INTERVAL_MS) {
    lastSyncTime = now;
    const updates: Promise<unknown>[] = [];
    for (const live of liveServers) {
      const dbMatch = matchDbServer(dbServers, live);
      if (!dbMatch) continue;
      const profile = profiles.find(
        (p) => p.worldServerId === dbMatch.id || ((dbMatch.loginServerAdminId || 0) > 0 && p.loginServerAdminId === dbMatch.loginServerAdminId)
      );
      const manualTier = profile?.displayTier;
      const tier = manualTier || autoTier(live.players_online ?? 0, thresholds);
      const wantListType = tierToListType[tier] ?? 3;
      if (dbMatch.loginServerListTypeId !== wantListType) {
        updates.push(
          db.update(loginWorldServers)
            .set({ loginServerListTypeId: wantListType })
            .where(eq(loginWorldServers.id, dbMatch.id))
        );
      }
    }
    if (updates.length > 0) {
      try {
        await Promise.all(updates);
        console.log('[servers] list type sync: updated', updates.length, 'servers (loginserver restart needed to take effect in EQ client)');
      } catch (e) { console.error("[servers] list type sync error:", e); }
    }
  }

  return allServers;
}

/**
 * A world's entry in the federation live cache: the one written to this
 * world's row here, and by name only for an entry cached without a row id.
 */
function cachedLiveFor(
  cache: Array<Record<string, unknown>>,
  d: { id: number; shortName: string; longName: string }
): Record<string, any> | undefined {
  return (cache.find((l) => Number(l.local_world_id) === d.id)
    ?? cache.find(
      (l) => l.local_world_id === undefined && (l.server_short_name === d.shortName || l.server_long_name === d.longName)
    )) as Record<string, any> | undefined;
}
