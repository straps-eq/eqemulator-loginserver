"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { USERNAME_MAX, USERNAME_MIN, usernameError } from "@/lib/username";

export function ChangeUsernameButton({ current }: { current: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (open) {
      dialogRef.current?.showModal();
    } else {
      dialogRef.current?.close();
    }
  }, [open]);

  function handleClose() {
    setOpen(false);
    setUsername("");
    setError("");
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const wanted = username.trim();
    const problem = usernameError(wanted);
    if (problem) {
      setError(problem);
      return;
    }

    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/account/username", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: wanted }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "The username could not be changed");
        return;
      }
      handleClose();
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
        aria-labelledby="change-username-title"
        className="backdrop:bg-black/60 bg-transparent p-0 m-auto"
      >
        <div className="w-[24rem] max-w-[calc(100vw-2rem)] rounded-lg border border-frost-400/10 bg-gradient-to-b from-[#2a3350] to-[#222a44] p-6 shadow-2xl">
          <h3 id="change-username-title" className="font-display text-sm font-semibold text-parchment-200 uppercase tracking-wider mb-5">
            Change Username
          </h3>
          <form onSubmit={handleSubmit} className="space-y-4">
            {error && (
              <div role="alert" className="rounded bg-burgundy-600/10 border border-burgundy-600/20 px-3 py-2 text-xs text-burgundy-400">
                {error}
              </div>
            )}
            <div>
              <label htmlFor="new-username" className="block text-xs font-display font-medium text-parchment-400 uppercase tracking-wider mb-1.5">
                New Username
              </label>
              <Input
                id="new-username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={current}
                minLength={USERNAME_MIN}
                maxLength={USERNAME_MAX}
                required
                autoFocus
                autoComplete="off"
                spellCheck={false}
              />
              <p className="mt-1.5 text-[11px] text-parchment-400">
                {USERNAME_MIN} to {USERNAME_MAX} letters, numbers or underscores.
              </p>
            </div>
            <p className="text-xs text-parchment-400">
              This is your name on this site only. Your game logins and characters stay as they are.
              If you sign in here with a password, use the new name from now on. Other devices have to
              sign in again.
            </p>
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
