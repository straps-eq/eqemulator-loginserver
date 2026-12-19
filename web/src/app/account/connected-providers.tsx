"use client";

import { useState, useEffect } from "react";
import { useSearchParams } from "next/navigation";

interface ProviderLink {
  provider: string;
  providerEmail: string | null;
  createdAt: string | null;
}

const PROVIDER_INFO: Record<string, { label: string; color: string }> = {
  google: { label: "Google", color: "text-parchment-200" },
  discord: { label: "Discord", color: "text-[#8b96f8]" },
  microsoft: { label: "Microsoft", color: "text-parchment-200" },
  yahoo: { label: "Yahoo", color: "text-[#b98cff]" },
};

const PROVIDER_ORDER = ["google", "discord", "microsoft", "yahoo"];

function linkErrorMessage(provider: string, reason: string | null): string {
  const label = PROVIDER_INFO[provider]?.label || "sign-in";
  switch (reason) {
    case "link_session_changed":
      return `${label} was not connected, because a different account was logged in when you started. Press Connect again.`;
    case "has_provider":
      return `This account already has a ${label} account connected. Unlink that one first if you want to connect a different one.`;
    case "already_signed_in":
      return `${label} was not connected. To add it to this account, press Connect next to ${label} below.`;
    default:
      return `That ${label} account is already connected to a different EQEmulator.dev account. Sign out and sign in with it to reach that account.`;
  }
}

export function ConnectedProviders() {
  const searchParams = useSearchParams();
  const linkError = searchParams.get("link_error");
  const linkReason = searchParams.get("link_reason");
  const [providers, setProviders] = useState<ProviderLink[]>([]);
  const [available, setAvailable] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [unlinking, setUnlinking] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [error, setError] = useState(linkError ? linkErrorMessage(linkError, linkReason) : "");

  async function fetchProviders() {
    try {
      const res = await fetch("/api/auth/providers");
      if (res.ok) {
        const data = await res.json();
        setProviders(data.providers || []);
        setAvailable(data.available || []);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchProviders();
  }, []);

  async function handleUnlink(provider: string) {
    setError("");
    setUnlinking(provider);
    try {
      const res = await fetch(`/api/auth/link/${provider}`, { method: "DELETE" });
      if (res.ok) {
        setProviders((prev) => prev.filter((p) => p.provider !== provider));
      } else {
        const data = await res.json();
        setError(data.error || "Failed to unlink provider");
      }
    } catch {
      setError("Network error");
    } finally {
      setUnlinking(null);
    }
  }

  // Connecting is asked for here and nowhere else: the site answers with the
  // provider's address only for the account that is signed in on this page.
  async function handleConnect(provider: string) {
    setError("");
    setConnecting(provider);
    try {
      const res = await fetch(`/api/auth/${provider}`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.url === "string") {
        window.location.assign(data.url);
        return;
      }
      setError(data.error || "Could not start connecting. Try again.");
    } catch {
      setError("Network error");
    }
    setConnecting(null);
  }

  if (loading) {
    return <p className="text-parchment-400 text-sm">Loading...</p>;
  }

  // Everything already connected, plus what this server can connect.
  const linked = new Set(providers.map((p) => p.provider));
  const shown = PROVIDER_ORDER.filter((p) => linked.has(p) || available.includes(p));

  return (
    <div className="space-y-3">
      <p className="text-sm text-parchment-300">
        These are the ways you sign in to this site. Signing in is also how you get back to your game logins,
        so it is worth connecting more than one.
      </p>

      {error && (
        <div className="rounded bg-burgundy-600/10 border border-burgundy-600/20 px-3 py-2 text-sm text-burgundy-400" role="alert">
          {error}
        </div>
      )}

      {shown.map((provider) => {
        const info = PROVIDER_INFO[provider];
        const link = providers.find((p) => p.provider === provider);
        const isLinked = !!link;

        return (
          <div
            key={provider}
            className="flex items-center justify-between rounded-md border border-frost-400/8 bg-[#202842]/40 px-4 py-3"
          >
            <div className="flex items-center gap-3 min-w-0">
              <span className={`text-sm font-medium ${info.color}`}>{info.label}</span>
              {isLinked && link.providerEmail && (
                <span className="text-xs text-parchment-400 truncate">{link.providerEmail}</span>
              )}
            </div>
            <div>
              {isLinked ? (
                <button
                  onClick={() => handleUnlink(provider)}
                  disabled={unlinking === provider || providers.length <= 1}
                  className="text-xs text-red-400/80 hover:text-red-400 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                  title={providers.length <= 1 ? "Cannot unlink your only sign-in method" : "Unlink"}
                >
                  {unlinking === provider ? "Unlinking..." : "Unlink"}
                </button>
              ) : (
                <button
                  onClick={() => handleConnect(provider)}
                  disabled={connecting !== null}
                  className="text-xs text-frost-300 hover:text-frost-200 transition-colors disabled:opacity-50"
                >
                  {connecting === provider ? "Connecting..." : "Connect"}
                </button>
              )}
            </div>
          </div>
        );
      })}

      {providers.length === 0 && (
        <p className="text-xs text-parchment-400">
          Nothing connected yet. Connect one so you can sign in without a password.
        </p>
      )}
    </div>
  );
}
