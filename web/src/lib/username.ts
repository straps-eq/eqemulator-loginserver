/**
 * Rules for the name of an EQEmulator.dev account (platform_accounts.username).
 * Kept free of DB imports so they can be unit tested.
 *
 * The name is only a label: everything that belongs to an account points at
 * its id. It is also what an account with a website password types to sign
 * in, so it stays unique.
 */

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 25;

/** platform_accounts.username is VARCHAR(50). */
const COLUMN_MAX = 50;

/** Names that read as if the site itself were speaking. */
const RESERVED = new Set([
  "admin", "administrator", "moderator", "mod", "staff", "support", "help",
  "official", "owner", "root", "system", "security", "webmaster",
  "eqemu", "eqemulator", "eqemulatordev", "eqdev", "loginserver",
]);

/** Why this name cannot be used, or null when it can. */
export function usernameError(name: string): string | null {
  if (name.length < USERNAME_MIN || name.length > USERNAME_MAX) {
    return `A username is ${USERNAME_MIN} to ${USERNAME_MAX} characters long.`;
  }
  if (!/^[A-Za-z0-9_]+$/.test(name)) {
    return "Use only letters, numbers and underscores.";
  }
  if (!/^[A-Za-z]/.test(name)) {
    return "A username starts with a letter.";
  }
  // "Admin_1" and "a_d_m_i_n" read the same as "admin".
  const plain = name.toLowerCase().replace(/_/g, "").replace(/\d+$/, "");
  if (RESERVED.has(plain)) {
    return "That username is reserved.";
  }
  return null;
}

/**
 * What an account is called on a standby after the main node gave its name
 * to another account. `tag` keeps it from meeting a third one.
 */
export function displacedUsername(name: string, accountId: number, tag: string): string {
  const suffix = `_${accountId}_${tag}`;
  return name.slice(0, COLUMN_MAX - suffix.length) + suffix;
}
