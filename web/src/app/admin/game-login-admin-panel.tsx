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

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/game-logins");
      if (res.ok) {
        const d = (await res.json()) as PanelData;
        setData(d);
        setSignupMode(d.settings.signupMode);
        setLimit(String(d.settings.limit));
        setPrefixHint(d.settings.prefixHint);
      }
    } catch {}
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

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
        Tick the <span className="font-mono">eqdev:</span> box only while the loginserver that is running does not yet look plain names up in our own accounts.
      </p>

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
