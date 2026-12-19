/**
 * The rule of lib/world-origin.ts, on its own so it can be tested without a
 * database: who may change a world server row.
 */

/** origin_node_id of a world registered on this node. */
export const REGISTERED_HERE = 0;

/**
 * May a world row be changed on the word of this node? Only when the row is
 * a copy that first came from it. A row with no origin on record is treated
 * as registered here: nothing is known that would let another node change it.
 */
export function mayBeChangedBy(origin: number | null | undefined, senderNodeId: number): boolean {
  if (origin === null || origin === undefined) return false;
  return Number(origin) !== REGISTERED_HERE && Number(origin) === senderNodeId;
}
