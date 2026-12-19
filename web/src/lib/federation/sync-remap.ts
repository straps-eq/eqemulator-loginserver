/**
 * Pure helpers for applyFullDataSync (no DB access, so they can be unit tested).
 *
 * A peer stores the source node's login_server_admins under its own local ids
 * (matched by account_name + federation_source_node_id), so every column that
 * holds a source admin id has to be translated before it is written locally.
 */

/** Source admin id -> local admin id, from the admin rows applied in the same sync. */
export function buildAdminIdMap(pairs: Array<{ sourceId: unknown; localId: number }>): Map<number, number> {
  const map = new Map<number, number>();
  for (const p of pairs) {
    const src = Number(p.sourceId);
    if (Number.isInteger(src) && src > 0 && p.localId > 0) map.set(src, p.localId);
  }
  return map;
}

/**
 * Translate a source admin id. 0/empty means "no admin" and stays 0; an id we
 * cannot map returns null so the caller leaves the column alone instead of
 * writing an id that points at someone else's admin row.
 */
export function remapAdminId(map: Map<number, number>, sourceId: unknown): number | null {
  const src = Number(sourceId || 0);
  if (!Number.isFinite(src) || src <= 0) return 0;
  return map.get(src) ?? null;
}

/**
 * The source may hold several rows with the same short_name (it has duplicates
 * of its own). Peers keep one row per (short_name, source), so pick a stable
 * winner, the lowest source id, instead of letting the last row overwrite the
 * others every cycle. Rows without a short_name pass through untouched.
 */
export function pickServerWinners<T extends Record<string, unknown>>(servers: T[]): { winners: T[]; skipped: T[] } {
  const best = new Map<string, T>();
  for (const s of servers) {
    const name = s.short_name;
    if (typeof name !== "string" || name === "") continue;
    const key = serverNameKey(name);
    const cur = best.get(key);
    if (!cur || idOf(s) < idOf(cur)) best.set(key, s);
  }
  const winners: T[] = [];
  const skipped: T[] = [];
  for (const s of servers) {
    const name = s.short_name;
    if (typeof name !== "string" || name === "" || best.get(serverNameKey(name)) === s) winners.push(s);
    else skipped.push(s);
  }
  return { winners, skipped };
}

/**
 * The key two short names share when the database takes them as the same
 * name: its comparison ignores case and trailing spaces ("Ascendant" and
 * "ascendant " find the same row).
 */
export function serverNameKey(name: string): string {
  return name.replace(/ +$/, "").toLowerCase();
}

/**
 * True when a master's copy of a world server account carries exactly the
 * hash of this node's own account with the same name. An empty hash on
 * either side proves nothing.
 */
export function sameAdminHash(own: unknown, master: unknown): boolean {
  return typeof own === "string" && typeof master === "string" && own !== "" && own === master;
}

function idOf(row: Record<string, unknown>): number {
  const id = Number(row.id);
  return Number.isFinite(id) && id > 0 ? id : Number.MAX_SAFE_INTEGER;
}

/** True when a local row holding a source row's id belongs to a different owner. */
export function isForeignOwner(localOwner: unknown, sourceOwner: unknown): boolean {
  return Number(localOwner) !== Number(sourceOwner);
}

/** One of the master's links between a website account and a world server account, with that account's id on this node. */
export interface WantedWsLink {
  id: number;
  owner: number;
  adminId: number;
}

/**
 * A link row on this node. A `displaced` row is one that holds an id the
 * master uses for a different link: it keeps its owner and its account and
 * only gets a new row id.
 */
export interface LocalWsLink {
  id: number;
  owner: number;
  adminId: number;
  displaced?: boolean;
}

export interface WsLinkPlan {
  /** The master's links to write. `currentAdminId` is what the row holds now, null when there is none. */
  apply: Array<WantedWsLink & { currentAdminId: number | null; displaces: boolean }>;
  /** The master's links that are left out, and why. Nothing is changed for them. */
  skipped: Array<{ id: number; reason: string }>;
}

/**
 * Decides, before anything is written, which of the master's world server
 * account links can be brought over. A world server account can be linked
 * once (unique key), so a link is left out when the account it points at is
 * held by a row that is not going to give it up. Leaving one out can make
 * another impossible, so this is repeated until nothing changes. What is
 * left can be applied as a whole: every account it needs is free, or is
 * given up by a row in the same plan (two links swapping accounts).
 *
 * `keep` are world server accounts here that could not be matched to one of
 * the master's for certain: a link here that points at one of them stays
 * exactly as it is (row id, owner and account), so the master's link that
 * uses the same row id is left out.
 */
export function planWsAdminLinks(wanted: WantedWsLink[], local: LocalWsLink[], keep: Set<number> = new Set()): WsLinkPlan {
  const skipped: Array<{ id: number; reason: string }> = [];
  const byId = new Map<number, WantedWsLink>();
  const byAdmin = new Map<number, number>();
  const whole = (n: number) => Number.isInteger(n) && n > 0;
  for (const w of wanted) {
    if (!whole(w.id) || !whole(w.owner) || !whole(w.adminId)) continue;
    if (byId.has(w.id)) continue;
    const kept = local.find((l) => l.id === w.id && keep.has(l.adminId) && l.adminId !== w.adminId);
    if (kept) {
      skipped.push({ id: w.id, reason: `row ${w.id} here links world server account ${kept.adminId}, which could not be matched for certain, and stays as it is` });
      continue;
    }
    if (keep.has(w.adminId)) {
      skipped.push({ id: w.id, reason: `world server account ${w.adminId} could not be matched for certain` });
      continue;
    }
    const other = byAdmin.get(w.adminId);
    if (other !== undefined) {
      skipped.push({ id: w.id, reason: `the master's link ${other} points at the same world server account (${w.adminId})` });
      continue;
    }
    byId.set(w.id, w);
    byAdmin.set(w.adminId, w.id);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const w of Array.from(byId.values())) {
      const holder = local.find((l) => l.adminId === w.adminId && !(l.id === w.id && !l.displaced));
      if (!holder) continue;
      const holderMovesTo = holder.displaced ? undefined : byId.get(holder.id);
      if (holderMovesTo && holderMovesTo.adminId !== holder.adminId) continue;
      byId.delete(w.id);
      skipped.push({
        id: w.id,
        reason: `world server account ${w.adminId} is linked here by row ${holder.id} (website account ${holder.owner})`,
      });
      changed = true;
    }
  }

  const apply = Array.from(byId.values()).map((w) => {
    const current = local.find((l) => l.id === w.id && !l.displaced);
    return {
      ...w,
      currentAdminId: current ? current.adminId : null,
      displaces: local.some((l) => l.id === w.id && l.displaced === true),
    };
  });
  return { apply, skipped };
}

/**
 * A sender can list one world server account name more than once: its own
 * account and a copy it holds of another node's (older versions took
 * those), or two copies. Per name this picks the row that stands for the
 * account (`primary`), the rows that are certainly the same account (same
 * hash) and so map to the same row here (`followers`), and names that
 * cannot be settled (`unclear`: nothing for them is used or written).
 * Rows of a name that are neither are left unmapped. Names compare as the
 * database compares them (serverNameKey).
 */
export function pickAdminPrimaries<T extends { id?: unknown; account_name?: unknown; account_password?: unknown; own?: unknown }>(
  admins: T[]
): { primaries: Set<T>; followers: Map<T, T>; unclear: T[] } {
  const groups = new Map<string, T[]>();
  for (const a of admins) {
    if (typeof a.account_name !== "string" || a.account_name.trim() === "") continue;
    const k = serverNameKey(a.account_name);
    const g = groups.get(k);
    if (g) g.push(a); else groups.set(k, [a]);
  }
  const primaries = new Set<T>();
  const followers = new Map<T, T>();
  const unclear: T[] = [];
  const hashOf = (a: T) => (typeof a.account_password === "string" ? a.account_password : "");
  groups.forEach((g) => {
    if (g.length === 1) { primaries.add(g[0]); return; }
    const byId = [...g].sort((x, y) => idOf(x as Record<string, unknown>) - idOf(y as Record<string, unknown>));
    let primary: T | null = null;
    const own = byId.filter((a) => a.own === true);
    if (own.length > 1) { unclear.push(...byId); return; }
    if (own.length === 1) {
      primary = own[0];
    } else {
      const h = hashOf(byId[0]);
      if (h !== "" && byId.every((a) => hashOf(a) === h)) primary = byId[0];
    }
    if (!primary) { unclear.push(...byId); return; }
    primaries.add(primary);
    for (const a of byId) {
      if (a !== primary && sameAdminHash(hashOf(primary), hashOf(a))) followers.set(a, primary);
    }
  });
  return { primaries, followers, unclear };
}

/**
 * Whether a sender's profile for a world copy waits this cycle because of
 * its owner. It waits when the sender does not name an owner matched here
 * for certain (it has none, or one not matched here) and the world here has
 * an operator: an owner on the world row, or an operator on its profile (a
 * world that lost its owner while its profile kept it). So a profile tied
 * to an operator here is not swapped for one the sender holds under nobody
 * or under an unmatched account. A node that is not sent world server
 * accounts (a mesh node) matches no owner and still takes the public profile.
 */
export function profileWaitsForOwner(opts: {
  adminsSent: boolean;
  mappedOwner: number | null;
  ownerHere: number;
  profileOwnerHere?: number;
}): boolean {
  if (!opts.adminsSent) return false;
  if (opts.mappedOwner !== null && opts.mappedOwner > 0) return false;
  return opts.ownerHere > 0 || (opts.profileOwnerHere ?? 0) > 0;
}

/**
 * A profile's tags as they are stored (JSON text), from what a sender sent.
 * Senders read the column as text, so it usually arrives as JSON text
 * already: that is kept exactly as it is, not encoded a second time. The one
 * change: JSON text holding JSON text of an array or object (encoded twice
 * by an earlier version) is unwrapped once. Any other JSON value is kept as
 * it is, and text that is not JSON is stored as a JSON string, so nothing a
 * sender had is dropped. An array or object value is encoded.
 */
export function normalizeProfileTags(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return JSON.stringify(value);
    }
    if (typeof parsed === "string") {
      try {
        const inner = JSON.parse(parsed);
        if (inner !== null && typeof inner === "object") return JSON.stringify(inner);
      } catch {
        // Not encoded twice: kept as it is.
      }
    }
    return value;
  }
  return JSON.stringify(value);
}

/** A remembered set of row ids (JSON array text); empty when missing or unreadable. */
export function readIdSet(raw: string | null): Set<number> {
  if (!raw) return new Set();
  try {
    const v = JSON.parse(raw);
    return new Set(Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x) && x > 0) : []);
  } catch {
    return new Set();
  }
}
