"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CodeBlock } from "@/components/ui/code-block";
import { KeyRound, Link2, Plus, ShieldCheck, Swords } from "lucide-react";

interface GameLogin {
  id: number;
  accountName: string;
  source: string;
  /** What to type as the account name in the game. */
  loginAs: string;
  canSetPassword: boolean;
  /** The login's current password is asked for once before a new one is set. */
  needsCurrentPassword?: boolean;
  createdHere: boolean;
}

interface CreateInfo {
  allowed: boolean;
  block: "not_primary" | "paused" | "starting" | "invite_required" | "limit_reached" | null;
  message: string | null;
  count: number;
  limit: number;
}

interface Rules {
  nameMin: number;
  nameMax: number;
  passwordMin: number;
  passwordMax: number;
}

/** Shown once after a login is created or its password is replaced. */
interface Result {
  kind: "created" | "password";
  accountName: string;
  loginAs: string;
  /** Present only when the site made the password. */
  password?: string;
}

type Panel = "none" | "create" | "claim";

const SOURCE_LABEL: Record<string, string> = {
  eqdev: "EQEmulator.dev",
  local: "Local",
};

const labelClass = "block text-xs font-display font-medium text-parchment-400 uppercase tracking-wider mb-1.5";
const boxClass = "rounded bg-frost-400/[0.03] border border-frost-400/8 p-4";

/** "Make one for me" or "I'll choose my own", with the input for the second. */
function PasswordChoice({
  idPrefix,
  own,
  setOwn,
  password,
  setPassword,
  rules,
}: {
  idPrefix: string;
  own: boolean;
  setOwn: (v: boolean) => void;
  password: string;
  setPassword: (v: string) => void;
  rules: Rules;
}) {
  return (
    <fieldset>
      <legend className={labelClass}>Password</legend>
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm text-parchment-200">
          <input type="radio" name={`${idPrefix}-pw`} checked={!own} onChange={() => setOwn(false)} />
          Make one for me
        </label>
        <label className="flex items-center gap-2 text-sm text-parchment-200">
          <input type="radio" name={`${idPrefix}-pw`} checked={own} onChange={() => setOwn(true)} />
          I&apos;ll choose my own
        </label>
        {own && (
          <div className="pt-1">
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={`${rules.passwordMin} to ${rules.passwordMax} characters`}
              maxLength={rules.passwordMax}
              autoComplete="new-password"
              aria-label="New game password"
            />
            <p className="text-xs text-parchment-400 mt-1.5">
              {rules.passwordMin} to {rules.passwordMax} characters, no spaces. Don&apos;t reuse a password from anywhere else.
            </p>
          </div>
        )}
      </div>
    </fieldset>
  );
}

export function GameLogins() {
  const [logins, setLogins] = useState<GameLogin[]>([]);
  const [create, setCreate] = useState<CreateInfo | null>(null);
  const [rules, setRules] = useState<Rules>({ nameMin: 4, nameMax: 15, passwordMin: 8, passwordMax: 15 });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [panel, setPanel] = useState<Panel>("none");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [needsSecondSignIn, setNeedsSecondSignIn] = useState(false);

  // Create form
  const [name, setName] = useState("");
  const [ownPassword, setOwnPassword] = useState(false);
  const [password, setPassword] = useState("");
  // Claim form
  const [claimName, setClaimName] = useState("");
  const [claimPassword, setClaimPassword] = useState("");
  // Invite code
  const [inviteCode, setInviteCode] = useState("");
  // Password change, one login at a time
  const [passwordFor, setPasswordFor] = useState<number | null>(null);
  const [newOwn, setNewOwn] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/account/game-logins");
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      setLogins(data.logins || []);
      setCreate(data.create || null);
      if (data.rules) setRules(data.rules);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    // One sign-in method is one way back in. Suggest a second when the server offers one.
    fetch("/api/auth/providers")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data) return;
        const linked = new Set<string>((data.providers || []).map((p: { provider: string }) => p.provider));
        const canAddAnother = (data.available || []).some((p: string) => !linked.has(p));
        setNeedsSecondSignIn(linked.size < 2 && canAddAnother);
      })
      .catch(() => {});
  }, [load]);

  function reset(next: Panel) {
    setPanel(next);
    setError("");
    setNotice("");
    setName("");
    setPassword("");
    setOwnPassword(false);
    setClaimName("");
    setClaimPassword("");
    setPasswordFor(null);
    setCurrentPassword("");
    setNewOwn(false);
    setNewPassword("");
  }

  async function post(url: string, body: unknown) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const { ok, data } = await post("/api/account/game-logins", {
        name: name.trim(),
        password: ownPassword ? password : undefined,
      });
      if (!ok) {
        setError(data.error || "Could not create the game login");
        return;
      }
      reset("none");
      setResult({ kind: "created", accountName: data.accountName, loginAs: data.loginAs, password: data.password });
      await load();
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleClaim(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const { ok, data } = await post("/api/account/link-loginserver", {
        username: claimName.trim(),
        password: claimPassword,
      });
      if (!ok) {
        setError(data.error || "Could not link that game login");
        return;
      }
      reset("none");
      setResult(null);
      setNotice(`Game login "${data.loginAccountName}" is now linked to your EQEmulator.dev account.`);
      await load();
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const { ok, data } = await post("/api/account/game-logins/invite", { code: inviteCode });
      if (!ok) {
        setError(data.error || "That invite code is not valid");
        return;
      }
      setInviteCode("");
      await load();
      reset("create");
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handlePassword(e: React.FormEvent, login: GameLogin) {
    e.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const { ok, data } = await post(`/api/account/game-logins/${login.id}/password`, {
        password: newOwn ? newPassword : undefined,
        currentPassword: login.needsCurrentPassword ? currentPassword : undefined,
      });
      if (!ok) {
        setError(data.error || "Could not change the password");
        return;
      }
      reset("none");
      await load();
      setResult({ kind: "password", accountName: login.accountName, loginAs: login.loginAs, password: data.password });
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) return <p className="text-parchment-400 text-sm">Loading...</p>;
  if (loadError) {
    return <p className="text-parchment-400 text-sm">Your game logins could not be loaded. Refresh the page to try again.</p>;
  }

  const firstRun = logins.length === 0;
  const canCreate = create?.allowed === true;
  const showCreate = canCreate && (panel === "create" || (firstRun && panel === "none" && !result));

  return (
    <div>
      {firstRun && !result && (
        <div className="mb-5">
          <h3 className="font-display text-base font-semibold text-parchment-100 mb-1.5">
            {canCreate ? "Create your game login" : "No game logins yet"}
          </h3>
          <p className="text-sm text-parchment-300">
            A game login is the account name and password you type into EQ. It is separate from the way you sign in to this site.
          </p>
        </div>
      )}

      {/* Result of the last create or password change. The password is shown this once. */}
      {result && (
        <div className="rounded border border-forest-600/25 bg-forest-600/10 p-4 mb-5" role="status">
          <div className="flex items-center gap-2 mb-3">
            <ShieldCheck className="h-4 w-4 text-forest-400" />
            <h3 className="font-display text-sm font-semibold text-parchment-100">
              {result.kind === "created" ? "Your game login is ready" : `New password set for ${result.accountName}`}
            </h3>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 items-center mb-3">
            <dt className="text-xs font-display text-parchment-400 uppercase tracking-wider">Account name</dt>
            <dd className="text-sm font-mono text-parchment-100">{result.loginAs}</dd>
            {result.password && (
              <>
                <dt className="text-xs font-display text-parchment-400 uppercase tracking-wider">Password</dt>
                <dd><CodeBlock code={result.password} label="game password" className="max-w-xs" /></dd>
              </>
            )}
          </dl>
          {result.password ? (
            <p className="text-sm text-parchment-200">
              Save this password now. We can&apos;t show it again. If you lose it, come back here and set a new one.
            </p>
          ) : (
            <p className="text-sm text-parchment-200">Use the password you just chose.</p>
          )}
          {result.loginAs !== result.accountName && (
            <p className="text-sm text-parchment-200 mt-2">
              In the game, type <span className="font-mono text-parchment-100">{result.loginAs}</span> as the account name, with the{" "}
              <span className="font-mono">{result.loginAs.split(":")[0]}:</span> in front.
            </p>
          )}
          {result.kind === "created" && (
            <p className="text-sm text-parchment-200 mt-2">
              Next: point your game at this login server. See <a href="#client-setup" className="text-frost-300 underline underline-offset-2">EQ Client Setup</a> below.
            </p>
          )}
          {needsSecondSignIn && (
            <p className="text-sm text-parchment-200 mt-2">
              One more thing: <a href="#providers" className="text-frost-300 underline underline-offset-2">add a second way to sign in</a>.
              Signing in here is how you get back to your game logins, so a backup keeps you from being locked out.
            </p>
          )}
          <div className="mt-3">
            <Button type="button" variant="secondary" size="sm" onClick={() => setResult(null)}>Done</Button>
          </div>
        </div>
      )}

      {/* The logins */}
      {!firstRun && (
        <div className="space-y-3 mb-5">
          {logins.map((login) => (
            <div key={login.id} className="rounded border border-frost-400/8 bg-[#202842]/40 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <Swords className="h-4 w-4 shrink-0 text-frost-400/70" />
                  <div className="min-w-0">
                    <span className="text-sm font-display font-semibold text-parchment-100 break-all">{login.accountName}</span>
                    {login.loginAs !== login.accountName && (
                      <span className="block text-xs text-parchment-300">
                        Type <span className="font-mono text-parchment-100">{login.loginAs}</span> in the game
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-[10px] px-2 py-0.5 rounded bg-forest-600/10 text-forest-400 border border-forest-600/20 uppercase tracking-wider font-display">
                    {SOURCE_LABEL[login.source] || login.source}
                  </span>
                  {login.canSetPassword && passwordFor !== login.id && (
                    <button
                      type="button"
                      onClick={() => { reset("none"); setResult(null); setPasswordFor(login.id); }}
                      className="text-xs text-frost-300 hover:text-frost-200 transition-colors"
                    >
                      New password
                    </button>
                  )}
                </div>
              </div>

              {passwordFor === login.id && (
                <form className="mt-4 space-y-4" onSubmit={(e) => handlePassword(e, login)}>
                  {login.needsCurrentPassword && (
                    <div>
                      <label htmlFor={`login-${login.id}-current`} className={labelClass}>Current password</label>
                      <Input
                        id={`login-${login.id}-current`}
                        type="password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        placeholder="The password this game login has now"
                        autoComplete="off"
                        required
                      />
                      <p className="text-xs text-parchment-400 mt-1.5">
                        Asked once for a game login that was linked a while ago. After this you can set a new password here any time, also when you have forgotten the old one.
                      </p>
                    </div>
                  )}
                  <PasswordChoice
                    idPrefix={`login-${login.id}`}
                    own={newOwn}
                    setOwn={setNewOwn}
                    password={newPassword}
                    setPassword={setNewPassword}
                    rules={rules}
                  />
                  <p className="text-xs text-parchment-400">
                    {login.createdHere
                      ? "The old password stops working as soon as you save."
                      : "This sets the password for this login on EQEmulator.dev's login server. The password you used here before stops working as soon as you save."}
                  </p>
                  <div className="flex gap-3">
                    <Button type="submit" size="sm" disabled={submitting}>
                      {submitting ? "Saving..." : "Set new password"}
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => reset("none")}>Cancel</Button>
                  </div>
                </form>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Status messages */}
      {error && (
        <div className="rounded bg-burgundy-600/10 border border-burgundy-600/20 px-4 py-3 text-sm text-burgundy-400 mb-4" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded bg-forest-600/10 border border-forest-600/20 px-4 py-3 text-sm text-forest-400 mb-4" role="status">
          {notice}
        </div>
      )}

      {/* Create form */}
      {showCreate && (
        <form className="space-y-4 mb-5" onSubmit={handleCreate}>
          <div className={`${boxClass} space-y-4`}>
            {!firstRun && (
              <h4 className="font-display text-xs font-semibold text-parchment-200 uppercase tracking-wider">
                Create a game login
              </h4>
            )}
            <div>
              <label htmlFor="game-login-name" className={labelClass}>Account name</label>
              <Input
                id="game-login-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="What you'll type in the game"
                maxLength={rules.nameMax}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                required
              />
              <p className="text-xs text-parchment-400 mt-1.5">
                {rules.nameMin} to {rules.nameMax} letters and numbers, starting with a letter. This is not your character&apos;s name.
              </p>
            </div>
            <PasswordChoice
              idPrefix="create"
              own={ownPassword}
              setOwn={setOwnPassword}
              password={password}
              setPassword={setPassword}
              rules={rules}
            />
          </div>
          <div className="flex gap-3">
            <Button type="submit" size={firstRun ? "md" : "sm"} disabled={submitting}>
              {submitting ? "Creating..." : "Create game login"}
            </Button>
            {!firstRun && (
              <Button type="button" variant="ghost" size="sm" onClick={() => reset("none")}>Cancel</Button>
            )}
          </div>
        </form>
      )}

      {/* Why a new login cannot be created right now */}
      {create && !canCreate && (firstRun || panel === "create") && (
        <div className={`${boxClass} mb-5`}>
          <p className="text-sm text-parchment-200">{create.message}</p>
          {create.block === "invite_required" && (
            <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={handleInvite}>
              <div>
                <label htmlFor="invite-code" className={labelClass}>Invite code</label>
                <Input
                  id="invite-code"
                  type="text"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  placeholder="XXXXX-XXXXX"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-44 font-mono uppercase"
                  required
                />
              </div>
              <Button type="submit" size="sm" disabled={submitting}>
                {submitting ? "Checking..." : "Use code"}
              </Button>
            </form>
          )}
          {create.block === "not_primary" && (
            <p className="mt-2 text-sm">
              <a href="https://eqemulator.dev/account" className="text-frost-300 underline underline-offset-2">Go to eqemulator.dev</a>
            </p>
          )}
          {!firstRun && (
            <div className="mt-3">
              <Button type="button" variant="ghost" size="sm" onClick={() => reset("none")}>Close</Button>
            </div>
          )}
        </div>
      )}

      {/* Claim form */}
      {panel === "claim" && (
        <form className="space-y-4 mb-5" onSubmit={handleClaim}>
          <div className={boxClass}>
            <h4 className="font-display text-xs font-semibold text-parchment-200 uppercase tracking-wider mb-2">
              Protect your game login
            </h4>
            <p className="text-sm text-parchment-300 mb-4">
              Enter the username and password of a game login you already use on this login server to link it to your EQEmulator.dev account.
              Your characters stay exactly where they are.
            </p>
            <div className="space-y-3">
              <div>
                <label htmlFor="claim-name" className={labelClass}>Game login username</label>
                <Input
                  id="claim-name"
                  type="text"
                  name="username"
                  value={claimName}
                  onChange={(e) => setClaimName(e.target.value)}
                  placeholder="Your existing username"
                  autoComplete="off"
                  required
                />
              </div>
              <div>
                <label htmlFor="claim-password" className={labelClass}>Current password</label>
                <Input
                  id="claim-password"
                  type="password"
                  name="password"
                  value={claimPassword}
                  onChange={(e) => setClaimPassword(e.target.value)}
                  placeholder="Your existing password"
                  autoComplete="off"
                  required
                />
              </div>
            </div>
          </div>
          <div className="flex gap-3">
            <Button type="submit" size="sm" disabled={submitting}>
              {submitting ? "Checking..." : "Link this game login"}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => reset("none")}>Cancel</Button>
          </div>
        </form>
      )}

      {/* Actions */}
      {panel === "none" && passwordFor === null && firstRun && !canCreate && (
        <p className="text-sm text-parchment-300 mb-3">
          Already playing here? Link the game login you use now, so it is tied to your account and only you can recover it.
        </p>
      )}
      {panel === "none" && passwordFor === null && (
        <div className="flex flex-wrap items-center gap-3">
          {!firstRun && (
            <Button variant="secondary" size="sm" onClick={() => { reset("create"); setResult(null); }}>
              <Plus className="h-3.5 w-3.5 mr-1.5" />
              Create another
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => { reset("claim"); setResult(null); }}>
            <Link2 className="h-3.5 w-3.5 mr-1.5" />
            {firstRun ? "I already have a game login" : "Link one you already use"}
          </Button>
          {create && !firstRun && (
            <span className="text-xs text-parchment-400">
              <KeyRound className="inline h-3 w-3 mr-1 -mt-0.5" />
              {create.count} of {create.limit} game logins
            </span>
          )}
        </div>
      )}
    </div>
  );
}
