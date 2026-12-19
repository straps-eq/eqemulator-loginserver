/**
 * This node's loginserver's list of connected worlds, read once.
 * Null when it could not be read in full: an error, a timeout, a response cut
 * off before its end, or an answer parseServerList does not recognise. An
 * empty list is a list.
 */
import http from "http";
import { parseServerList } from "./sync-accounts";

const DEADLINE_MS = 8000;

export function readLocalServerList(): Promise<Array<Record<string, unknown>> | null> {
  const apiUrl = process.env.LOGINSERVER_API_URL || "http://loginserver:6000";
  const token = process.env.LOGINSERVER_API_TOKEN || "";
  return new Promise((resolve) => {
    let settled = false;
    const settle = (v: Array<Record<string, unknown>> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(v);
    };
    const deadline = setTimeout(() => { req.destroy(); settle(null); }, DEADLINE_MS);
    const req = http.get(`${apiUrl}/v1/servers/list`, { headers: { Authorization: `Bearer ${token}` } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; });
      res.on("end", () => settle(res.complete ? parseServerList(res.statusCode, body) : null));
      res.on("aborted", () => settle(null));
      res.on("error", () => settle(null));
      // Closed without "end": the answer was cut off.
      res.on("close", () => settle(null));
    });
    req.on("error", () => settle(null));
    req.setTimeout(5000, () => { req.destroy(); settle(null); });
  });
}
