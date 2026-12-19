/**
 * Where a world server was registered, kept apart from where it is connected.
 *
 * login_world_servers.federation_source_node_id says which node a world is
 * connected through right now: the loginserver lists every row that has one
 * as a world reachable through another node. It used to stand for "this row
 * is that node's" as well. So a world registered here that connected through
 * a standby for a while looked like the standby's world, and the standby's
 * next server list could change its owner or remove it together with its
 * profile.
 *
 * world_server_origins holds the other half, written once per world and
 * never changed: 0 when the world was registered on this node, otherwise the
 * node its copy first came from. A node changes a world on another node's
 * word only when that node is the world's origin. Everything else another
 * node says about it is routing: where it is connected, and whether it is up.
 */
import type { PoolConnection } from "mysql2/promise";
import { pool } from "@/lib/db";

import { REGISTERED_HERE } from "./world-origin-rule";

type Exec = Pick<PoolConnection, "execute">;

export { mayBeChangedBy, REGISTERED_HERE } from "./world-origin-rule";

/** Writes a world's origin if it has none yet. An origin on record is never changed. */
export async function recordWorldOrigin(exec: Exec, worldServerId: number, originNodeId: number): Promise<void> {
  if (!Number.isInteger(worldServerId) || worldServerId <= 0) return;
  await exec.execute(
    `INSERT IGNORE INTO world_server_origins (world_server_id, origin_node_id) VALUES (?, ?)`,
    [worldServerId, Number.isInteger(originNodeId) && originNodeId > 0 ? originNodeId : REGISTERED_HERE]
  );
}

/**
 * Gives a world row that has no origin yet the one that is certain, and
 * only that one: a row connected here (or nowhere), and a row this node's
 * own loginserver has written to at some time (only it fills
 * last_ip_address), was registered here.
 *
 * A row that is routed through another node and has never connected here is
 * left without an origin. It may be that node's copy, or a world of this
 * node that has only ever connected over there; nothing in the row says
 * which, and what hangs on it (a profile, a claim, an owner) does not say
 * either. So it is not guessed. Without an origin a row is protected exactly
 * like a world registered here: no other node can change it, its profile or
 * its owner. An admin who knows the node's history can record the origin by
 * hand (docs/game-logins.md). A copy the sync inserts gets its origin in the
 * same transaction (sync.ts), so this only concerns rows from before.
 */
export async function recordMissingOrigins(exec: Exec = pool): Promise<number> {
  const [res] = await exec.execute(
    `INSERT IGNORE INTO world_server_origins (world_server_id, origin_node_id)
     SELECT lws.id, ${REGISTERED_HERE}
       FROM login_world_servers lws
       LEFT JOIN world_server_origins o ON o.world_server_id = lws.id
      WHERE o.world_server_id IS NULL
        AND (lws.federation_source_node_id IS NULL OR lws.federation_source_node_id = 0
             OR COALESCE(lws.last_ip_address, '') <> '')`
  ) as unknown as [{ affectedRows: number }];
  return res.affectedRows;
}

/** The worlds that have no origin on record: routed through another node, never connected here. */
export async function worldsWithoutOrigin(exec: Exec = pool): Promise<Array<{ id: number; shortName: string; routedThrough: number }>> {
  const [rows] = await exec.execute(
    `SELECT lws.id, lws.short_name, lws.federation_source_node_id AS node
       FROM login_world_servers lws
       LEFT JOIN world_server_origins o ON o.world_server_id = lws.id
      WHERE o.world_server_id IS NULL
      ORDER BY lws.id`
  ) as unknown as [Array<{ id: number; short_name: string; node: number | null }>];
  return rows.map((r) => ({ id: Number(r.id), shortName: r.short_name, routedThrough: Number(r.node ?? 0) }));
}

/**
 * A world of this world server account (owned by it, or the world its
 * profile belongs to) whose origin is another node, with that node's address
 * when known. Its profile and banner follow that node's copy, so an edit made
 * here would be replaced by the next sync: such edits are made there.
 */
export async function profileKeptElsewhere(
  adminId: number,
  exec: Exec = pool
): Promise<{ shortName: string; originNodeId: number; endpoint: string | null } | null> {
  const [rows] = await exec.execute(
    `SELECT lws.short_name, o.origin_node_id, fn.endpoint_url
       FROM login_world_servers lws
       JOIN world_server_origins o ON o.world_server_id = lws.id AND o.origin_node_id > 0
       LEFT JOIN federation_nodes fn ON fn.id = o.origin_node_id
      WHERE lws.login_server_admin_id = ?
         OR lws.id IN (SELECT sp.world_server_id FROM server_profiles sp
                        WHERE sp.login_server_admin_id = ? AND sp.world_server_id > 0)
      ORDER BY lws.id LIMIT 1`,
    [adminId, adminId]
  ) as unknown as [Array<{ short_name: string; origin_node_id: number; endpoint_url: string | null }>];
  if (rows.length === 0) return null;
  return { shortName: rows[0].short_name, originNodeId: Number(rows[0].origin_node_id), endpoint: rows[0].endpoint_url || null };
}

/** The refusal shown when profileKeptElsewhere found a world. */
export function profileKeptElsewhereMessage(w: { shortName: string; originNodeId: number; endpoint: string | null }): string {
  let site = "";
  if (w.endpoint) {
    try { site = ` (${new URL(w.endpoint).host})`; } catch { site = ""; }
  }
  return `"${w.shortName}" was registered on another node${site}, and its profile is kept there. `
    + `Make this change on that site; it is copied here from there.`;
}
