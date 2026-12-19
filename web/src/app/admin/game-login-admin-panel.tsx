"use client";

import { useCallback, useEffect, useState } from "react";
import { Ticket, RefreshCw } from "lucide-react";

interface Settings {
  signupMode: "invite" | "open";
  limit: number;
  prefixHint: boolean;
}

interface Invite {
  id: number;
  code: string;
  note: string;
  maxUses: number;
  usedCount: number;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string | null;
  createdBy: string | null;
}

interface PanelData {
  settings: Settings;
  upstreamLogin: "on" | "off";
  sitePasswords?: { ready: boolean; waitingOn: string[]; notHeardFrom?: string[] };
  passwordOrder?: {
    ownMaxRev: number;
    recoveryRev?: number | null;
    nodes: Array<{ id: number; name: string; order: "no_newer" | "ahead" | "recovery_pending" | "recovery_reported" | "unknown"; heldBack: number | null; maxRev?: number | null; ownIdMax?: number | null }>;
    leftOut?: Array<{ id: number; name: string }>;
    leftOutUnreadable?: boolean;
  };
  isPrimaryNode: boolean;
  maxLimit: number;
  accountsWithAccess: number;
  ownLogins: number;
  invites: Invite[];
}

const inputClass =
  "rounded-md bg-obsidian-800 border border-frost-400/10 px-3 py-2 text-sm text-parchment-200 placeholder:text-parchment-500 focus:border-frost-400/30 focus:outline-none";
const labelClass = "block text-xs font-display uppercase tracking-wider text-parchment-300 mb-1.5";
const buttonClass =
  "rounded-md bg-frost-400/15 border border-frost-400/30 px-3 py-2 text-xs font-display uppercase tracking-wider text-frost-300 hover:bg-frost-400/25 disabled:opacity-50 transition-colors";

function inviteStatus(invite: Invite): { text: string; className: string } {
  if (invite.revokedAt) return { text: "Revoked", className: "text-red-400" };
  if (invite.expiresAt && new Date(invite.expiresAt).getTime() <= Date.now()) return { text: "Expired", className: "text-parchment-400" };
  if (invite.usedCount >= invite.maxUses) return { text: "Used up", className: "text-parchment-400" };
  return { text: "Active", className: "text-emerald-400" };
}

/** Who may create game logins on this site: the sign-up switch, the per-account limit and invite codes. */
export function GameLoginAdminPanel() {
  const [data, setData] = useState<PanelData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: "success" | "error" } | null>(null);

  const [signupMode, setSignupMode] = useState<"invite" | "open">("invite");
  const [limit, setLimit] = useState("20");
  const [prefixHint, setPrefixHint] = useState(false);

  const [note, setNote] = useState("");
  const [maxUses, setMaxUses] = useState("1");
  const [expiresInDays, setExpiresInDays] = useState("30");
  const [confirmUpstream, setConfirmUpstream] = useState(false);
  const [confirmRecover, setConfirmRecover] = useState(false);
  const [notReporting, setNotReporting] = useState<Array<{ id: number; name: string }>>([]);

  // keepEdits: a background refresh, which leaves the settings fields as the
  // admin may be typing in them.
  const load = useCallback(async (keepEdits = false) => {
    try {
      const res = await fetch("/api/admin/game-logins");
      if (res.ok) {
        const d = (await res.json()) as PanelData;
        setData(d);
        if (!keepEdits) {
          setSignupMode(d.settings.signupMode);
          setLimit(String(d.settings.limit));
          setPrefixHint(d.settings.prefixHint);
        }
      }
    } catch {}
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // While a standby has not reported a restore's number yet, look again
  // every 20 seconds so the page shows when it does. After a restore that
  // includes a node shown as unknown (its sync was paused).
  const waitingOnRestore = !!data?.passwordOrder?.nodes.some(
    (n) => n.order === "recovery_pending" || (!!data?.passwordOrder?.recoveryRev && n.order === "unknown")
  );
  useEffect(() => {
    if (!waitingOnRestore) return;
    const t = setInterval(() => { load(true); }, 20_000);
    return () => clearInterval(t);
  }, [waitingOnRestore, load]);

  async function act(body: Record<string, unknown>) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/game-logins", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await res.json().catch(() => ({}));
      if (body.action === "recover_passwords") {
        setNotReporting(!res.ok && d.code === "nodes_not_reporting" && Array.isArray(d.notCovered) ? d.notCovered : []);
      }
      if (res.ok) {
        setMessage({ text: d.message || "Done", type: "success" });
        await load();
      } else {
        setMessage({ text: d.error || "Action failed", type: "error" });
      }
    } catch {
      setMessage({ text: "Request failed", type: "error" });
    }
    setBusy(false);
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-6">
        <RefreshCw className="h-5 w-5 animate-spin text-frost-400" />
      </div>
    );
  }
  if (!data) return null;

  const locked = !data.isPrimaryNode;

  return (
    <div className="rounded-lg border border-frost-400/8 bg-obsidian-900/40 p-5 space-y-5">
      <div className="flex items-center gap-2">
        <Ticket className="h-4 w-4 text-frost-400" />
        <h2 className="font-display text-sm font-semibold uppercase tracking-wider text-parchment-200">
          Game login sign-up
        </h2>
      </div>

      <p className="text-sm text-parchment-300">
        {data.ownLogins} game login{data.ownLogins === 1 ? "" : "s"} made on this site.{" "}
        {data.accountsWithAccess} account{data.accountsWithAccess === 1 ? " has" : "s have"} used an invite code.
        Linking a game login a player already uses is always open and needs no code.
      </p>

      {locked && (
        <p className="rounded-md bg-amber-500/10 border border-amber-500/20 px-3 py-2 text-sm text-amber-300">
          Game logins are created on the main node, so these settings are changed there.
        </p>
      )}

      {message && (
        <div
          className={`rounded-md px-3 py-2 text-sm ${
            message.type === "success"
              ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
              : "bg-red-500/10 text-red-400 border border-red-500/20"
          }`}
        >
          {message.text}
        </div>
      )}

      {/* Settings */}
      <form
        className="flex flex-wrap items-end gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          act({ action: "save_settings", signupMode, limit: Number(limit), prefixHint });
        }}
      >
        <div>
          <label htmlFor="gl-signup" className={labelClass}>Who can create a game login</label>
          <select
            id="gl-signup"
            value={signupMode}
            onChange={(e) => setSignupMode(e.target.value === "open" ? "open" : "invite")}
            disabled={locked}
            className={inputClass}
          >
            <option value="invite">Invite code only</option>
            <option value="open">Anyone who signs in</option>
          </select>
        </div>
        <div>
          <label htmlFor="gl-limit" className={labelClass}>Game logins per account</label>
          <input
            id="gl-limit"
            type="number"
            min={1}
            max={data.maxLimit}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
            disabled={locked}
            className={`${inputClass} w-28`}
          />
        </div>
        <label className="flex items-center gap-2 text-sm text-parchment-200 pb-2">
          <input type="checkbox" checked={prefixHint} onChange={(e) => setPrefixHint(e.target.checked)} disabled={locked} />
          Tell players to type <span className="font-mono">eqdev:Name</span> in the game
        </label>
        <button type="submit" disabled={busy || locked} className={buttonClass}>Save</button>
      </form>
      <p className="text-xs text-parchment-400">
        Leave the <span className="font-mono">eqdev:</span> box unticked. It is only for a login server older than this
        website, which does not look plain names up in our own accounts. While it is ticked, new names are limited to 9 characters.
      </p>

      {/* login.eqemulator.net */}
      <div className="border-t border-frost-400/8 pt-5 space-y-3">
        <h3 className="font-display text-xs font-semibold uppercase tracking-wider text-parchment-200">
          Checks with login.eqemulator.net:{" "}
          <span className={data.upstreamLogin === "off" ? "text-amber-300" : "text-emerald-400"}>
            {data.upstreamLogin === "off" ? "Off" : "On"}
          </span>
        </h3>
        {data.upstreamLogin === "off" ? (
          <p className="text-sm text-parchment-300">
            Nothing is sent to login.eqemulator.net. Players log in with the password saved on this server, or with a
            game login made on this site. A player this server has never seen, or whose saved password no longer
            matches, cannot log in until they link the login and set a password on their account page.
          </p>
        ) : (
          <p className="text-sm text-parchment-300">
            A name or password this server does not know is checked with login.eqemulator.net, as it always has been.
            If it stops answering, the login server stops asking by itself after 3 tries and tries again later, so
            other players are not held up. Turn this off if it is gone for good, or if nothing should be sent there.
          </p>
        )}
        {data.sitePasswords && !data.sitePasswords.ready && (
          <p className="text-sm text-amber-300" role="status">
            A password can&apos;t be set on this site right now for a login that came from login.eqemulator.net.{" "}
            {(() => {
              const quiet = data.sitePasswords.notHeardFrom ?? [];
              const outdated = data.sitePasswords.waitingOn.filter((n) => !quiet.includes(n));
              return (
                <>
                  {outdated.length > 0 && <>Waiting for an update of: {outdated.join(", ")}. </>}
                  {quiet.length > 0 && (
                    <>
                      No report in the last few minutes from: {quiet.join(", ")}. If a node is gone for good, change it
                      to mesh or remove it under Federation.{" "}
                    </>
                  )}
                </>
              );
            })()}
            An older login server would put the eqemulator.net password back, so every official node has to say what
            it runs. Game logins made on this site are not affected.
          </p>
        )}
        {!locked && !confirmUpstream && (
          <button type="button" disabled={busy} onClick={() => setConfirmUpstream(true)} className={buttonClass}>
            {data.upstreamLogin === "off" ? "Turn on" : "Turn off"}
          </button>
        )}
        {!locked && confirmUpstream && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm text-parchment-200">
              {data.upstreamLogin === "off"
                ? "Ask login.eqemulator.net again?"
                : "Stop asking login.eqemulator.net? New players without a game login here will not get in."}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setConfirmUpstream(false);
                act({ action: "set_upstream_login", value: data.upstreamLogin === "off" ? "on" : "off" });
              }}
              className={buttonClass}
            >
              {data.upstreamLogin === "off" ? "Yes, turn on" : "Yes, turn off"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmUpstream(false)}
              className="text-xs text-parchment-300 hover:text-parchment-200 transition-colors"
            >
              Cancel
            </button>
          </div>
        )}
        <p className="text-xs text-parchment-400">
          Takes effect within 15 seconds, with no restart. Standby nodes follow the main node within a minute.
        </p>
      </div>

      {/* Passwords on the standby nodes */}
      {data.isPrimaryNode && data.passwordOrder && (
        data.passwordOrder.nodes.length > 0
        || data.passwordOrder.recoveryRev
        || (data.passwordOrder.leftOut?.length ?? 0) > 0
        || data.passwordOrder.leftOutUnreadable
      ) && (
        <div className="border-t border-frost-400/8 pt-5 space-y-3">
          <h3 className="font-display text-xs font-semibold uppercase tracking-wider text-parchment-200">
            Game passwords on the standby nodes
          </h3>
          <ul className="text-sm text-parchment-300 space-y-1">
            {data.passwordOrder.nodes.map((n) => (
              <li key={n.id}>
                {n.name} (node {n.id}):{" "}
                {n.order === "no_newer" && <span className="text-emerald-400">no newer passwords than this node reported</span>}
                {n.order === "recovery_reported" && (
                  <span className="text-emerald-400">reports the restore&apos;s number and nothing kept back at its last sync</span>
                )}
                {n.order === "recovery_pending" && <span className="text-amber-300">has not reported the restore&apos;s number yet</span>}
                {n.order === "ahead" && (
                  <span className="text-amber-300">
                    holds newer passwords than this node
                    {n.heldBack ? ` (${n.heldBack} kept back at its last sync)` : ""}
                  </span>
                )}
                {n.order === "unknown" && <span>no complete report in the last few minutes</span>}
                <span className="text-parchment-400">
                  {" "}(highest number {n.maxRev ?? "not reported"}, kept back {n.heldBack ?? "not reported"}, highest site login id {n.ownIdMax ?? "not reported"})
                </span>
              </li>
            ))}
          </ul>
          {data.passwordOrder.leftOut && data.passwordOrder.leftOut.length > 0 && (
            <p className="text-sm text-amber-300" role="status">
              The last restore went ahead without {data.passwordOrder.leftOut.map((n) => `${n.name} (node ${n.id})`).join(", ")}.
            </p>
          )}
          {data.passwordOrder.leftOutUnreadable && (
            <p className="text-sm text-amber-300" role="status">
              The list of nodes the last restore went ahead without could not be read. Look at
              game_login_recovery_left_out in platform_config.
            </p>
          )}
          {data.passwordOrder.nodes.some((n) => n.order === "ahead") && (
            <p className="text-sm text-amber-300" role="status">
              A standby that holds newer passwords than this node usually means this node&apos;s database was restored
              from a backup. Check that before pressing the button: until it is pressed, the standby keeps its newer
              passwords and does not take this node&apos;s.
            </p>
          )}
          <p className="text-xs text-parchment-400">
            Only after restoring this node&apos;s database from a backup: this makes the game logins and passwords
            of this node the current ones on every node. What changed on this node after the backup was taken is
            gone: a password set since (that player sets a new one), a login switched off since (it is on again here),
            a login made since, and a link made since. Nothing is deleted on any node by the button itself.
          </p>
          {notReporting.length > 0 && (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm text-amber-300">Not reporting: {notReporting.map((n) => `${n.name} (node ${n.id})`).join(", ")}.</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => act({ action: "recover_passwords", confirm: true, goAheadWithout: notReporting.map((n) => n.id) })}
                className={buttonClass}
              >
                Go ahead without {notReporting.length === 1 ? "it" : "them"}
              </button>
            </div>
          )}
          {!confirmRecover && (
            <button type="button" disabled={busy} onClick={() => setConfirmRecover(true)} className={buttonClass}>
              This node was restored from a backup
            </button>
          )}
          {confirmRecover && (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm text-parchment-200">
                Make this node&apos;s game passwords the current ones on every node?
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setConfirmRecover(false);
                  act({ action: "recover_passwords", confirm: true });
                }}
                className={buttonClass}
              >
                Yes, do it
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmRecover(false)}
                className="text-xs text-parchment-300 hover:text-parchment-200 transition-colors"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}

      {/* New invite */}
      <form
        className="flex flex-wrap items-end gap-4 border-t border-frost-400/8 pt-5"
        onSubmit={(e) => {
          e.preventDefault();
          act({ action: "create_invite", note, maxUses: Number(maxUses), expiresInDays: Number(expiresInDays) });
          setNote("");
        }}
      >
        <div className="flex-1 min-w-48">
          <label htmlFor="gl-note" className={labelClass}>New invite code: who is it for</label>
          <input
            id="gl-note"
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={255}
            placeholder="A name or a note, only admins see it"
            disabled={locked}
            className={`${inputClass} w-full`}
          />
        </div>
        <div>
          <label htmlFor="gl-uses" className={labelClass}>Accounts it works for</label>
          <input
            id="gl-uses"
            type="number"
            min={1}
            max={1000}
            value={maxUses}
            onChange={(e) => setMaxUses(e.target.value)}
            disabled={locked}
            className={`${inputClass} w-28`}
          />
        </div>
        <div>
          <label htmlFor="gl-days" className={labelClass}>Days it lasts (0 = no end)</label>
          <input
            id="gl-days"
            type="number"
            min={0}
            max={365}
            value={expiresInDays}
            onChange={(e) => setExpiresInDays(e.target.value)}
            disabled={locked}
            className={`${inputClass} w-28`}
          />
        </div>
        <button type="submit" disabled={busy || locked} className={buttonClass}>Create code</button>
      </form>

      {/* Invites */}
      {data.invites.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-frost-400/8">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-frost-400/8 bg-obsidian-900/50">
                {["Code", "For", "Used", "Ends", "Status", ""].map((h) => (
                  <th key={h} className="px-3 py-2.5 text-left text-xs font-display uppercase tracking-wider text-parchment-400">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-frost-400/5">
              {data.invites.map((invite) => {
                const status = inviteStatus(invite);
                return (
                  <tr key={invite.id}>
                    <td className="px-3 py-2 font-mono text-parchment-200">{invite.code}</td>
                    <td className="px-3 py-2 text-parchment-300">
                      {invite.note || "—"}
                      {invite.createdBy && <span className="block text-xs text-parchment-400">by {invite.createdBy}</span>}
                    </td>
                    <td className="px-3 py-2 text-parchment-300">{invite.usedCount} of {invite.maxUses}</td>
                    <td className="px-3 py-2 text-xs text-parchment-300">
                      {invite.expiresAt ? new Date(invite.expiresAt).toLocaleDateString() : "No end"}
                    </td>
                    <td className={`px-3 py-2 text-xs font-medium ${status.className}`}>{status.text}</td>
                    <td className="px-3 py-2 text-right">
                      {status.text === "Active" && !locked && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => act({ action: "revoke_invite", inviteId: invite.id })}
                          className="text-xs text-red-400/80 hover:text-red-400 transition-colors disabled:opacity-50"
                        >
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
