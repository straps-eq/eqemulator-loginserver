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
 * Gives every world row that has no origin yet the one that follows from
 * what it is now: a row connected here (or nowhere) was registered by this
 * node's loginserver, and a row routed through another node that has never
 * been touched by this node's loginserver is that node's copy. Rows that were
 * registered here and are routed elsewhere already have their origin: it is
 * written before the routing changes (see adoptLocalWorld in sync.ts), and
 * migration 017 covered the ones from before.
 */
export async function recordMissingOrigins(exec: Exec = pool): Promise<number> {
  const [res] = await exec.execute(
    `INSERT IGNORE INTO world_server_origins (world_server_id, origin_node_id)
     SELECT lws.id,
            IF(lws.federation_source_node_id > 0 AND COALESCE(lws.last_ip_address, '') = '', lws.federation_source_node_id, 0)
       FROM login_world_servers lws
       LEFT JOIN world_server_origins o ON o.world_server_id = lws.id
      WHERE o.world_server_id IS NULL`
  ) as unknown as [{ affectedRows: number }];
  return res.affectedRows;
}
