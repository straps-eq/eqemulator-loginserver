/**
 * True when the database refused a row because a unique key already holds
 * it (ER_DUP_ENTRY, 1062). The driver's error is looked at by its code, bare
 * or wrapped by the query builder (as `cause`), never by its wording.
 */
export function isDuplicateEntry(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; errno?: unknown; cause?: unknown };
  if (e.code === "ER_DUP_ENTRY" || e.errno === 1062) return true;
  const c = e.cause as { code?: unknown; errno?: unknown } | null | undefined;
  return typeof c === "object" && c !== null && (c.code === "ER_DUP_ENTRY" || c.errno === 1062);
}
