/**
 * Reading this node's loginserver API with an end in sight.
 *
 * boundedGet answers null on anything short of a complete answer: an error,
 * a socket that goes quiet, a response cut off before its end, or the
 * overall deadline. It settles exactly once, so a caller awaiting it is
 * never left waiting.
 *
 * readLocalServerList is the list of connected worlds, read once: null when
 * it could not be read in full or parseServerList does not recognise the
 * answer. An empty list is a list.
 */
import http from "http";
import { parseServerList } from "./sync-accounts";

export function boundedGet(
  url: string,
  headers: Record<string, string>,
  opts: { socketMs?: number; deadlineMs?: number } = {}
): Promise<{ statusCode: number | undefined; body: string } | null> {
  const socketMs = opts.socketMs ?? 5000;
  const deadlineMs = opts.deadlineMs ?? 8000;
  return new Promise((resolve) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    const settle = (v: { statusCode: number | undefined; body: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (v === null && req) req.destroy();
      resolve(v);
    };
    const deadline = setTimeout(() => settle(null), deadlineMs);
    try {
      req = http.get(url, { headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => { body += c; });
        res.on("end", () => settle(res.complete ? { statusCode: res.statusCode, body } : null));
        res.on("aborted", () => settle(null));
        res.on("error", () => settle(null));
        // Closed without "end": the answer was cut off.
        res.on("close", () => settle(null));
      });
    } catch {
      settle(null);
      return;
    }
    req.on("error", () => settle(null));
    req.setTimeout(socketMs, () => settle(null));
  });
}

export async function readLocalServerList(): Promise<Array<Record<string, unknown>> | null> {
  const apiUrl = process.env.LOGINSERVER_API_URL || "http://loginserver:6000";
  const token = process.env.LOGINSERVER_API_TOKEN || "";
  const res = await boundedGet(`${apiUrl}/v1/servers/list`, { Authorization: `Bearer ${token}` });
  return res ? parseServerList(res.statusCode, res.body) : null;
}
