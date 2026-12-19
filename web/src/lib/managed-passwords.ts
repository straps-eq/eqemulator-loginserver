/**
 * Is every login server ready to keep a password set on the site?
 *
 * A login first seen through login.eqemulator.net (source "eqemu") used to
 * have one password, the upstream one, and an older loginserver still treats
 * it that way: it replaces the stored hash with whatever the upstream
 * accepts. So before the site sets a password on such a login, the
 * loginserver of this node and of every official standby has to be the build
 * that keeps it. Each node asks its own loginserver (GET /v1/own_accounts)
 * and tells the others in its heartbeat: federation protocol 3 when its
 * website and its loginserver both keep site-set passwords, 2 otherwise.
 * That covers the minutes of an upgrade when the new website is already up
 * and the new loginserver is not, and a standby that has not been upgraded.
 * A report counts for a few minutes only: a standby that has gone quiet is
 * treated like one that is not ready, until it reports again or is demoted.
 *
 * Logins made on the site (source "eqdev") need none of this: no
 * loginserver, old or new, asks the upstream about them.
 */
import http from "http";
import { pool } from "@/lib/db";
import { FEDERATION_PROTOCOL, PROTOCOL_KEEPS_SITE_PASSWORDS } from "@/lib/version";
import { sitePasswordReadiness, type SitePasswordReadiness } from "@/lib/game-login";

const API_URL = process.env.LOGINSERVER_API_URL || "http://loginserver:6000";
const API_TOKEN = process.env.LOGINSERVER_API_TOKEN || "";

/** What this node's loginserver says about itself, null when it does not answer or is too old to. */
function askLoginserver(): Promise<{ revision?: unknown; managed_passwords?: unknown } | null> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(`${API_URL}/v1/own_accounts`);
    } catch {
      resolve(null);
      return;
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "GET",
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(data);
            resolve(parsed && typeof parsed === "object" ? parsed : null);
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on("error", () => resolve(null));
    req.setTimeout(3000, () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

let cached: { value: boolean; until: number } | null = null;

/**
 * True when this node's loginserver keeps passwords set on the site: it is
 * the build with that rule and its database has the column the rule reads.
 * A yes is remembered for 30 seconds, a no for 10, for the status this node
 * reports and the admin page. `fresh` asks the loginserver now: a password
 * is only ever set on an answer given for that request.
 */
export async function localLoginserverKeepsPasswords(fresh = false): Promise<boolean> {
  const now = Date.now();
  if (!fresh && cached && now < cached.until) return cached.value;
  const answer = await askLoginserver();
  const value = !!answer && Number(answer.revision) >= 2 && answer.managed_passwords === true;
  cached = { value, until: Date.now() + (value ? 30_000 : 10_000) };
  return value;
}

/** The protocol number this node reports in heartbeats right now. `fresh` asks the loginserver for this answer. */
export async function reportedProtocol(fresh = false): Promise<number> {
  if (FEDERATION_PROTOCOL < PROTOCOL_KEEPS_SITE_PASSWORDS) return FEDERATION_PROTOCOL;
  return (await localLoginserverKeepsPasswords(fresh)) ? FEDERATION_PROTOCOL : PROTOCOL_KEEPS_SITE_PASSWORDS - 1;
}

const ASK_PEER_TIMEOUT_MS = 5000;

/**
 * Sends every official standby a heartbeat now and stores what it answers,
 * as the minute-by-minute heartbeat does. A standby answers a heartbeat by
 * asking its own loginserver at that moment (status.buildLocalStatus with
 * `fresh`). Returns the names of the standbys that did not answer in time.
 */
async function askOfficialPeersNow(): Promise<Set<string>> {
  const { getActivePeers } = await import("@/lib/federation/node");
  const { federationPost } = await import("@/lib/federation/client");
  const status = await import("@/lib/federation/status");
  const peers = (await getActivePeers()).filter((p) => p.nodeTier === "official");
  const silent = new Set<string>();
  if (peers.length === 0) return silent;
  const ours = await status.buildLocalStatus();
  await Promise.all(peers.map(async (peer) => {
    try {
      const answer = await Promise.race([
        federationPost<{ software_version?: unknown; federation_protocol?: unknown; updater_status?: unknown; credentials?: unknown }>(
          peer.endpointUrl, "/api/federation/heartbeat", ours, peer.tlsCertHash,
          { recipientPublicKey: peer.publicKey, recipientVersion: peer.softwareVersion }
        ),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), ASK_PEER_TIMEOUT_MS)),
      ]);
      if (!answer || !answer.ok || !answer.data) {
        silent.add(peer.name);
        return;
      }
      await status.storeNodeStatus(peer.id, {
        software_version: answer.data.software_version,
        federation_protocol: answer.data.federation_protocol,
        updater_status: answer.data.updater_status,
        credentials: answer.data.credentials,
      });
    } catch {
      silent.add(peer.name);
    }
  }));
  return silent;
}

/**
 * Whether the site may set a password on a login that is not one of its own,
 * and who it is waiting for when it may not. A standby counts only while its
 * last report is a few minutes old at most (game-login.ts). The routes that
 * set a password pass `fresh` and call this as the last thing before the
 * write, so the answer is from that moment and not from an earlier request.
 */
export async function getSitePasswordReadiness(options: { fresh?: boolean } = {}): Promise<SitePasswordReadiness> {
  const local = await localLoginserverKeepsPasswords(options.fresh === true);
  // Before a password is set, every official standby is asked now. What it
  // reported a minute ago does not cover a login server that was rolled
  // back since; a standby that does not answer counts as not heard from.
  let silent = new Set<string>();
  if (options.fresh === true && local) {
    try {
      silent = await askOfficialPeersNow();
    } catch (err) {
      console.error("[managed-passwords] asking the standbys failed:", err);
      const unknown = "the other login nodes (they could not be asked)";
      return { ready: false, waitingOn: [unknown], notHeardFrom: [unknown] };
    }
  }
  let peers: Array<{ name: string; protocol: number | null; reportedSecondsAgo: number | null }> = [];
  try {
    const [rows] = await pool.execute(
      `SELECT name, federation_protocol, TIMESTAMPDIFF(SECOND, last_status_at, NOW()) AS age
         FROM federation_nodes
        WHERE is_self = 0 AND status = 'active' AND is_approved = 1 AND node_tier = 'official'`
    ) as unknown as [Array<{ name: string; federation_protocol: number | null; age: number | null }>];
    peers = rows.map((r) => ({
      name: r.name,
      protocol: r.federation_protocol === null ? null : Number(r.federation_protocol),
      reportedSecondsAgo: r.age === null || silent.has(r.name) ? null : Number(r.age),
    }));
  } catch (err) {
    // The status columns are missing (migration 012) or the table cannot be
    // read: nothing is known about the standbys, so nothing is assumed.
    console.error("[managed-passwords] reading the standbys' status failed:", err);
    const unknown = "the other login nodes (their status cannot be read)";
    return { ready: false, waitingOn: [unknown], notHeardFrom: [unknown] };
  }
  return sitePasswordReadiness(local, peers);
}
