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
 * A yes is remembered for 30 seconds, a no for 10.
 */
export async function localLoginserverKeepsPasswords(): Promise<boolean> {
  const now = Date.now();
  if (cached && now < cached.until) return cached.value;
  const answer = await askLoginserver();
  const value = !!answer && Number(answer.revision) >= 2 && answer.managed_passwords === true;
  cached = { value, until: now + (value ? 30_000 : 10_000) };
  return value;
}

/** The protocol number this node reports in heartbeats right now. */
export async function reportedProtocol(): Promise<number> {
  if (FEDERATION_PROTOCOL < PROTOCOL_KEEPS_SITE_PASSWORDS) return FEDERATION_PROTOCOL;
  return (await localLoginserverKeepsPasswords()) ? FEDERATION_PROTOCOL : PROTOCOL_KEEPS_SITE_PASSWORDS - 1;
}

/**
 * Whether the site may set a password on a login that is not one of its own,
 * and who it is waiting for when it may not.
 */
export async function getSitePasswordReadiness(): Promise<SitePasswordReadiness> {
  const local = await localLoginserverKeepsPasswords();
  let peers: Array<{ name: string; protocol: number | null }> = [];
  try {
    const [rows] = await pool.execute(
      `SELECT name, federation_protocol FROM federation_nodes
        WHERE is_self = 0 AND status = 'active' AND is_approved = 1 AND node_tier = 'official'`
    ) as unknown as [Array<{ name: string; federation_protocol: number | null }>];
    peers = rows.map((r) => ({ name: r.name, protocol: r.federation_protocol === null ? null : Number(r.federation_protocol) }));
  } catch (err) {
    // The status columns are missing (migration 012) or the table cannot be
    // read: nothing is known about the standbys, so nothing is assumed.
    console.error("[managed-passwords] reading the standbys' status failed:", err);
    return { ready: false, waitingOn: ["the other login nodes (their status cannot be read)"] };
  }
  return sitePasswordReadiness(local, peers);
}
