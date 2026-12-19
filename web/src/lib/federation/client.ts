/**
 * Federation HTTP client — makes signed requests to peer nodes.
 * Supports optional TLS certificate pinning per peer.
 */
import https from "https";
import crypto from "crypto";
import { signRequest } from "./crypto";
import { getSelfNode, getActivePeers, auditLog } from "./node";
import { passwordSyncRecipients } from "./sync-export";
import { pool } from "@/lib/db";
import { compareVersions } from "@/lib/version";

/** First version whose verifier understands recipient-bound signatures (security M1). */
export const RECIPIENT_BINDING_MIN_VERSION = "1.7.0";

export interface FederationRequestOptions {
  /** Recipient's Ed25519 public key (hex). Looked up by endpoint URL if omitted. */
  recipientPublicKey?: string | null;
  /** Recipient's last reported software version. Looked up with the key if omitted. */
  recipientVersion?: string | null;
}

const recipientCache = new Map<string, { publicKey: string | null; version: string | null; expires: number }>();
const RECIPIENT_CACHE_TTL_MS = 60_000;

/** Resolve the recipient node (public key + reported version) for an endpoint URL. */
async function resolveRecipient(endpointUrl: string): Promise<{ publicKey: string | null; version: string | null }> {
  const norm = endpointUrl.replace(/\/+$/, "");
  const cached = recipientCache.get(norm);
  if (cached && cached.expires > Date.now()) return cached;
  let publicKey: string | null = null;
  let version: string | null = null;
  try {
    const [rows] = await pool.execute(
      `SELECT public_key, software_version FROM federation_nodes
        WHERE is_self = 0 AND TRIM(TRAILING '/' FROM endpoint_url) = ?
        ORDER BY (status = 'active') DESC, id DESC LIMIT 1`,
      [norm]
    ) as unknown as [Array<{ public_key: string; software_version: string | null }>];
    if (rows.length > 0 && /^[0-9a-f]{64}$/i.test(rows[0].public_key)) {
      publicKey = rows[0].public_key;
      version = rows[0].software_version;
    }
  } catch { /* fall back to unbound signing */ }
  const entry = { publicKey, version, expires: Date.now() + RECIPIENT_CACHE_TTL_MS };
  recipientCache.set(norm, entry);
  return entry;
}

/**
 * Bind the signature to the recipient only when the recipient is known to
 * verify bound signatures (reports >= 1.7.0). Older peers verify the legacy
 * message and would reject a bound one.
 */
function shouldBind(publicKey: string | null | undefined, version: string | null | undefined): boolean {
  return !!publicKey && !!version && compareVersions(version, RECIPIENT_BINDING_MIN_VERSION) >= 0;
}

/**
 * Create a custom HTTPS agent that pins the server certificate to a known SHA-256 hash.
 * If pinnedHash is null/undefined, returns undefined (no pinning).
 */
function createPinnedAgent(pinnedHash: string | null | undefined): https.Agent | undefined {
  if (!pinnedHash) return undefined;
  return new https.Agent({
    checkServerIdentity: (_host, cert) => {
      const fingerprint = crypto
        .createHash("sha256")
        .update(cert.raw)
        .digest("hex");
      if (fingerprint !== pinnedHash.toLowerCase()) {
        return new Error(
          `TLS certificate mismatch: expected ${pinnedHash}, got ${fingerprint}`
        );
      }
      return undefined;
    },
  });
}

interface FederationResponse<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
}

/** Make a signed GET request to a peer node. */
export async function federationGet<T = unknown>(
  endpointUrl: string,
  path: string,
  tlsCertHash?: string | null,
  opts?: FederationRequestOptions
): Promise<FederationResponse<T>> {
  return federationFetch<T>(endpointUrl, path, "GET", undefined, tlsCertHash, opts);
}

/** Make a signed POST request to a peer node. */
export async function federationPost<T = unknown>(
  endpointUrl: string,
  path: string,
  body: unknown,
  tlsCertHash?: string | null,
  opts?: FederationRequestOptions
): Promise<FederationResponse<T>> {
  return federationFetch<T>(endpointUrl, path, "POST", body, tlsCertHash, opts);
}

async function federationFetch<T>(
  endpointUrl: string,
  path: string,
  method: string,
  body?: unknown,
  tlsCertHash?: string | null,
  opts?: FederationRequestOptions
): Promise<FederationResponse<T>> {
  const self = await getSelfNode();
  if (!self) {
    return { ok: false, status: 0, data: null, error: "Federation not initialized" };
  }

  const timestamp = Date.now().toString();
  const bodyStr = body ? JSON.stringify(body) : "";

  let recipientKey = opts?.recipientPublicKey ?? null;
  let recipientVersion = opts?.recipientVersion ?? null;
  if (!recipientKey || opts?.recipientVersion === undefined) {
    const r = await resolveRecipient(endpointUrl);
    recipientKey = recipientKey || r.publicKey;
    if (opts?.recipientVersion === undefined) recipientVersion = r.version;
  }
  const bind = shouldBind(recipientKey, recipientVersion);

  const signature = await signRequest(
    self.privateKey,
    timestamp,
    method,
    path,
    bodyStr,
    bind ? recipientKey : null
  );

  const url = `${endpointUrl.replace(/\/$/, "")}${path}`;

  const agent = createPinnedAgent(tlsCertHash);

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Federation-PublicKey": self.publicKey,
      "X-Federation-Timestamp": timestamp,
      "X-Federation-Signature": signature,
    };
    if (bind && recipientKey) headers["X-Federation-Recipient"] = recipientKey.toLowerCase();

    // When TLS cert pinning is active, use https.request (which supports
    // custom agents) instead of fetch (which silently ignores the agent).
    let status: number;
    let responseBody: string;

    if (agent) {
      const parsed = new URL(url);
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const timer = setTimeout(() => { req.destroy(); reject(new Error("Request timed out (15s)")); }, 15_000);
        const req = https.request(
          {
            hostname: parsed.hostname,
            port: parsed.port || 443,
            path: parsed.pathname + parsed.search,
            method,
            headers,
            agent,
          },
          (res) => {
            let data = "";
            res.on("data", (chunk: Buffer) => { data += chunk.toString(); });
            res.on("end", () => { clearTimeout(timer); resolve({ status: res.statusCode || 0, body: data }); });
          }
        );
        req.on("error", (err) => { clearTimeout(timer); reject(err); });
        if (method !== "GET" && bodyStr) req.write(bodyStr);
        req.end();
      });
      status = result.status;
      responseBody = result.body;
    } else {
      const res = await fetch(url, {
        method,
        headers,
        body: method !== "GET" ? bodyStr : undefined,
        signal: AbortSignal.timeout(15_000),
      });
      status = res.status;
      responseBody = await res.text();
    }

    const ok = status >= 200 && status < 300;
    let data: T | null = null;
    try {
      data = JSON.parse(responseBody);
    } catch {
      // non-JSON response
    }

    return { ok, status, data, error: ok ? null : `HTTP ${status}` };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : "Fetch failed",
    };
  }
}

/**
 * Broadcast a sync notification to all active peers, telling them to
 * pull fresh data immediately (instead of waiting for their next 60s cycle).
 * Called when local data changes — e.g. a new world server connects.
 */
export async function broadcastSyncNotification(
  reason: string = "data_changed"
): Promise<{ notified: number; errors: string[] }> {
  const self = await getSelfNode();
  if (!self) return { notified: 0, errors: ["Not initialized"] };

  const peers = await getActivePeers();
  let notified = 0;
  const errors: string[] = [];

  for (const peer of peers) {
    try {
      const res = await federationPost(
        peer.endpointUrl,
        "/api/federation/notify_sync",
        { reason },
        peer.tlsCertHash
      );
      if (res.ok) {
        notified++;
      } else {
        errors.push(`${peer.name}: ${res.error}`);
      }
    } catch (err) {
      errors.push(`${peer.name}: ${err instanceof Error ? err.message : "failed"}`);
    }
  }

  if (notified > 0) {
    console.log(`[federation] broadcast sync notification (${reason}) to ${notified} peer(s)`);
  }
  return { notified, errors };
}

// Only scrypt ($7$) and argon2id ($argon2id$) hashes are allowed across the federation.
const STRONG_HASH_PREFIXES = ["$7$", "$argon2id$"];

/**
 * Sends a game login's new password hash to the nodes that hold password
 * hashes at all: the official ones (see sync-export.ts). A mesh node never
 * gets one, here or in sync_data.
 * Uses the dedicated password_sync endpoint (Ed25519 authenticated), over the
 * peer's pinned certificate. The login is named by id, name and source, and
 * the receiver changes it only when all three match.
 * Refuses to broadcast weak hashes (md5, sha) — only scrypt/argon2 allowed.
 */
export async function broadcastPasswordChange(
  login: { id: number; accountName: string; source: string | null },
  passwordHash: string,
  /** The password was set on this site: peers mark the login as managed here too. */
  managed = false,
  /**
   * The login's credential_rev after this change. A peer takes the password
   * only when this is higher than the number it holds, so pushes that arrive
   * out of order cannot put an older password back.
   */
  rev: number | null = null
): Promise<{ sent: number; errors: string[]; notApplied: string[]; notSent: string[] }> {
  const self = await getSelfNode();
  if (!self) return { sent: 0, errors: ["Not initialized"], notApplied: [], notSent: [] };
  const table = "login_accounts";
  const rowId = login.id;

  // Refuse to broadcast weak hashes
  if (!STRONG_HASH_PREFIXES.some((p) => passwordHash.startsWith(p))) {
    await auditLog(self.id, "password_sync_blocked_weak_hash", { table, rowId });
    return { sent: 0, errors: ["Hash algorithm too weak for federation sync (need scrypt or argon2)"], notApplied: [], notSent: [] };
  }
  // Passwords are set on the master only; no other node pushes them.
  if (!self.isMaster) return { sent: 0, errors: [], notApplied: [], notSent: [] };

  // The push goes to the nodes that also get game logins in sync_data:
  // official, and on a version that has reported in the last few minutes
  // that it keeps the rules a password comes with. A node on an older
  // version changes a password by id alone and knows nothing of
  // credential_rev, so it is sent none (sync-export.ts).
  const allPeers = await getActivePeers();
  const reported = new Map<number, { protocol: number | null; age: number | null }>();
  try {
    const [rows] = await pool.execute(
      `SELECT id, federation_protocol, TIMESTAMPDIFF(SECOND, last_status_at, NOW()) AS age FROM federation_nodes WHERE is_self = 0`
    ) as unknown as [Array<{ id: number; federation_protocol: number | null; age: number | null }>];
    for (const r of rows) {
      reported.set(Number(r.id), {
        protocol: r.federation_protocol === null ? null : Number(r.federation_protocol),
        age: r.age === null ? null : Number(r.age),
      });
    }
  } catch (err) {
    console.error("[federation] reading what the nodes last reported failed, no password is pushed:", err);
  }
  const candidates = allPeers.map((p) => ({
    ...p,
    federationProtocol: reported.get(p.id)?.protocol ?? null,
    reportedSecondsAgo: reported.get(p.id)?.age ?? null,
  }));
  const peers = passwordSyncRecipients(self.isMaster, candidates);
  // Official nodes that were left out: they take the password with their
  // sync once they are on this version and reporting.
  const notSent = candidates
    .filter((p) => p.nodeTier === "official" && !peers.some((q) => q.id === p.id))
    .map((p) => p.name);
  let sent = 0;
  const errors: string[] = [];
  // Peers that answered but changed nothing: they do not have the login yet
  // (it arrives with their next sync, password included), already hold this
  // change or a later one, or are too old to understand the push.
  const notApplied: string[] = [];

  for (const peer of peers) {
    try {
      const res = await federationPost<{ applied: number }>(
        peer.endpointUrl,
        "/api/federation/password_sync",
        {
          updates: [{
            table,
            row_id: rowId,
            account_name: login.accountName,
            source_loginserver: login.source || "local",
            password_hash: passwordHash,
            ...(managed ? { managed: true } : {}),
            ...(rev !== null ? { rev } : {}),
          }],
        },
        peer.tlsCertHash
      );
      if (res.ok) {
        sent++;
        if (!(Number(res.data?.applied) > 0)) notApplied.push(peer.name);
      } else {
        errors.push(`${peer.name}: ${res.error}`);
      }
    } catch (err) {
      errors.push(`${peer.name}: ${err instanceof Error ? err.message : "failed"}`);
    }
  }

  await auditLog(self.id, "password_sync_broadcast", { table, rowId, peersSent: sent, notApplied, notSent, errors });
  return { sent, errors, notApplied, notSent };
}
