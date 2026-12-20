"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Pencil } from "lucide-react";
import { USERNAME_MAX, normalizeUsername, usernameProblem, usernameProblemText } from "@/lib/username";

export function ChangeUsernameButton({ current }: { current: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState(current);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (open) dialogRef.current?.showModal();
    else dialogRef.current?.close();
  }, [open]);

  function handleClose() {
    setOpen(false);
    setUsername(current);
    setError("");
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    const name = normalizeUsername(username);
    const problem = usernameProblem(name);
    if (problem) {
      setError(usernameProblemText(problem));
      return;
    }
    if (name === current) {
      handleClose();
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/account/username", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: name }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Could not change your username");
        return;
      }
      setOpen(false);
      setError("");
      router.refresh();
    } catch {
      setError("An unexpected error occurred");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <Pencil className="h-3.5 w-3.5 mr-1.5" />
        Change Username
      </Button>

      <dialog
        ref={dialogRef}
        onClose={handleClose}
        className="backdrop:bg-black/60 bg-transparent p-0 m-auto"
      >
        <div className="w-[24rem] max-w-[calc(100vw-2rem)] rounded-lg border border-frost-400/10 bg-gradient-to-b from-[#2a3350] to-[#222a44] p-6 shadow-2xl">
          <h3 className="font-display text-sm font-semibold text-parchment-200 uppercase tracking-wider mb-5">
            Change Username
          </h3>
          <form onSubmit={handleSubmit} className="space-y-4">
            {error && (
              <div className="rounded bg-burgundy-600/10 border border-burgundy-600/20 px-3 py-2 text-xs text-burgundy-400">
                {error}
              </div>
            )}
            <div>
              <label className="block text-xs font-display font-medium text-parchment-400 uppercase tracking-wider mb-1.5">
                New Username
              </label>
              <Input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                autoFocus
                maxLength={USERNAME_MAX}
                autoComplete="username"
              />
              <p className="mt-1.5 text-[11px] text-parchment-400">
                Letters, numbers and underscores. This is your name on this site, not a game login. If you sign in with a password, use the new name next time.
              </p>
            </div>
            <div className="flex gap-3 pt-1">
              <Button type="submit" size="sm" disabled={loading}>
                {loading ? "Saving..." : "Save"}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={handleClose}>
                Cancel
              </Button>
            </div>
          </form>
        </div>
      </dialog>
    </>
  );
}
