/**
 * Rules for the EQEmulator.dev site username (platform_accounts.username).
 *
 * The username is what the navbar shows and what a password account types to
 * sign in. Sessions carry it, and session.ts logs a cookie out when the row's
 * username no longer matches, so a rename logs out the account's other
 * browsers. It is not a game login name.
 *
 * Pure module: safe to import from client components and unit tests.
 */

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 25;

/** Names nobody may pick, compared without case. Words that read as staff are refused too. */
const RESERVED = new Set([
  "admin", "administrator", "moderator", "mod", "root", "system", "support",
  "staff", "official", "eqemulator", "eqemu", "eqdev", "loginserver", "null", "undefined",
]);
const STAFF_WORDS = ["admin", "moderator", "eqemulator"];

export type UsernameProblem = "length" | "characters" | "reserved";

export function normalizeUsername(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/** null when the name may be used, otherwise why not. */
export function usernameProblem(name: string): UsernameProblem | null {
  if (name.length < USERNAME_MIN || name.length > USERNAME_MAX) return "length";
  if (!/^[A-Za-z0-9_]+$/.test(name)) return "characters";
  const lower = name.toLowerCase();
  if (RESERVED.has(lower) || STAFF_WORDS.some((w) => lower.includes(w))) return "reserved";
  return null;
}

export function usernameProblemText(p: UsernameProblem): string {
  switch (p) {
    case "length": return `Usernames are ${USERNAME_MIN} to ${USERNAME_MAX} characters.`;
    case "characters": return "Use letters, numbers and underscores only.";
    case "reserved": return "That name is reserved. Pick another.";
  }
}

/** platform_accounts.username is VARCHAR(50). */
const COLUMN_MAX = 50;

/**
 * What an account is called on a standby after the main node gave its name
 * to another account. `tag` keeps it from meeting a third one.
 */
export function displacedUsername(name: string, accountId: number, tag: string): string {
  const suffix = `_${accountId}_${tag}`;
  return name.slice(0, COLUMN_MAX - suffix.length) + suffix;
}
