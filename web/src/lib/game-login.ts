/**
 * Rules for game logins created on this site. Kept free of DB and session
 * imports so the rules can be unit tested; the database side is in
 * game-login-store.ts.
 *
 * A game login is a row in login_accounts: the name and password a player
 * types into the EQ client. Ours live under their own source name and in
 * their own id range, because a world identifies a player by the pair
 * (source name, account id):
 *   - "eqemu" rows are logins first seen through login.eqemulator.net and
 *     carry that server's account id.
 *   - "local" is what a world's own private loginserver calls its accounts,
 *     with ids from 1, so we never create "local" accounts.
 */

/** Source name of game logins created here. Permanent: worlds store it. */
export const OWN_SOURCE = "eqdev";

/** Source name of logins first seen through the upstream loginserver. */
export const UPSTREAM_SOURCE = "eqemu";

/**
 * First id of the range reserved for our own logins. login_accounts has one
 * id column shared by every source, so ours start far above any id
 * login.eqemulator.net has handed out.
 */
export const OWN_ID_START = 100_000_000;

/** What a disabled login has in place of a password hash. Nothing verifies against it. */
export const DISABLED_PASSWORD = "*disabled*";

/**
 * May a name and password this site could not verify be sent on to
 * login.eqemulator.net? `rows` are the logins of that name this site holds.
 *
 * - Not when the saved upstream login has its password set on this site:
 *   that password is the only one it has, and what the upstream still
 *   accepts says nothing about who holds the login now.
 * - Not when the only login of that name is one made on this site: a
 *   mistyped password for one of our own logins stays here.
 */
export function mayAskUpstream(rows: Array<{ source: string | null | undefined; managed: boolean }>): boolean {
  const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase() || "local";
  const upstream = rows.filter((r) => norm(r.source) === UPSTREAM_SOURCE);
  if (upstream.some((r) => r.managed)) return false;
  if (upstream.length === 0 && rows.some((r) => norm(r.source) === OWN_SOURCE)) return false;
  return true;
}

export interface SitePasswordReadiness {
  ready: boolean;
  /** Who still runs a loginserver that would undo a password set here, or has not said lately what it runs. */
  waitingOn: string[];
  /** Those of waitingOn that have not reported within the time allowed. */
  notHeardFrom: string[];
}

/**
 * How old a standby's report may be and still count. Nodes report to each
 * other once a minute, so three minutes is two missed reports and some slack.
 */
export const READINESS_MAX_AGE_SECONDS = 180;

/**
 * May the site set a password on a login that came from the upstream
 * loginserver? Only when this node's loginserver and every official standby
 * keep such a password (federation protocol 3 or higher, see
 * lib/managed-passwords.ts), and each standby has said so within the last
 * few minutes. What a node reported yesterday says nothing about the
 * loginserver it runs today: it may have been rolled back, or replaced by an
 * older image, since. A standby that has never reported, or not lately,
 * counts as not ready.
 */
export function sitePasswordReadiness(
  localLoginserverReady: boolean,
  officialPeers: Array<{ name: string; protocol: number | null; reportedSecondsAgo: number | null }>,
  neededProtocol = 3,
  maxAgeSeconds = READINESS_MAX_AGE_SECONDS
): SitePasswordReadiness {
  const waitingOn: string[] = [];
  const notHeardFrom: string[] = [];
  if (!localLoginserverReady) waitingOn.push("the login server of this node");
  for (const p of officialPeers) {
    const age = p.reportedSecondsAgo;
    // A report dated in the future (clocks apart) is as good as none.
    const fresh = age !== null && Number.isFinite(age) && age >= -60 && age <= maxAgeSeconds;
    if (!fresh) {
      waitingOn.push(p.name);
      notHeardFrom.push(p.name);
    } else if (p.protocol === null || !(p.protocol >= neededProtocol)) {
      waitingOn.push(p.name);
    }
  }
  return { ready: waitingOn.length === 0, waitingOn, notHeardFrom };
}

/** True for a login made on this site, however its source name is written. */
export function isOwnSource(source: string | null | undefined): boolean {
  return (source ?? "").trim().toLowerCase() === OWN_SOURCE;
}

/** Game logins one website account may hold before it can create no more. */
export const DEFAULT_LOGIN_LIMIT = 20;
export const MAX_LOGIN_LIMIT = 500;

/**
 * Name and password lengths every supported client can type. The old login
 * screens stop at 15 characters. While players have to type "eqdev:Name"
 * (a loginserver without plain-name lookup), the prefix counts against that
 * limit: see nameMaxFor.
 */
export const NAME_MIN = 4;
export const NAME_MAX = 15;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 15;
export const GENERATED_PASSWORD_LENGTH = 12;

export type SignupMode = "invite" | "open";

/**
 * Whether the loginserver may ask login.eqemulator.net about a name or
 * password it does not know. The loginserver reads this setting itself, and
 * anything but "off" means on, so a missing value changes nothing.
 */
export type UpstreamLogin = "on" | "off";

export function parseUpstreamLogin(value: unknown): UpstreamLogin {
  return value === "off" ? "off" : "on";
}

export function parseSignupMode(value: string | null | undefined): SignupMode {
  return value === "open" ? "open" : "invite";
}

export function parseLoginLimit(value: string | null | undefined): number {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LOGIN_LIMIT;
  return Math.min(n, MAX_LOGIN_LIMIT);
}

/** Returns an error message, or null when the name is acceptable. */
/**
 * Longest name a new login may have. With the prefix required, what the
 * player types is "eqdev:Name", and that whole text has to fit the client.
 */
export function nameMaxFor(prefixRequired: boolean): number {
  return prefixRequired ? NAME_MAX - (OWN_SOURCE.length + 1) : NAME_MAX;
}

export function gameLoginNameError(name: unknown, prefixRequired = false): string | null {
  const max = nameMaxFor(prefixRequired);
  if (typeof name !== "string" || name.length === 0) return "Choose a name for your game login";
  if (name.length < NAME_MIN || name.length > max) {
    return `The name must be ${NAME_MIN} to ${max} characters`;
  }
  // Letters and digits only: the loginserver splits a typed name on ":" and
  // the client sends it as plain ASCII.
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) {
    return "The name must start with a letter and use only letters and numbers";
  }
  return null;
}

/** Returns an error message, or null when the password is acceptable. */
export function gameLoginPasswordError(password: unknown, name?: string): string | null {
  if (typeof password !== "string" || password.length === 0) return "Choose a password";
  if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    return `The password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`;
  }
  // Printable ASCII without spaces: what every client keyboard and the login
  // packet carry unchanged.
  if (!/^[\x21-\x7e]+$/.test(password)) {
    return "The password can use letters, numbers and symbols, without spaces";
  }
  if (name && password.toLowerCase() === name.toLowerCase()) {
    return "The password cannot be the same as the name";
  }
  return null;
}

/** An unbiased random index below `n` (n <= 256), from the platform CSPRNG. */
function randomIndex(n: number): number {
  const limit = 256 - (256 % n);
  const buf = new Uint8Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}

function randomString(alphabet: string, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[randomIndex(alphabet.length)];
  return out;
}

// No 0/O, 1/l/I: the password is read off a web page and typed into a game.
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A random password every client can type, about 69 bits. */
export function generateGamePassword(length = GENERATED_PASSWORD_LENGTH): string {
  return randomString(PASSWORD_ALPHABET, length);
}

const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A new invite code, shown as XXXXX-XXXXX. */
export function generateInviteCode(): string {
  const raw = randomString(INVITE_ALPHABET, 10);
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

/** The stored form of a typed invite code, or null when it cannot be one. */
export function normalizeInviteCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (raw.length !== 10) return null;
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

export interface InviteState {
  maxUses: number;
  usedCount: number;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

/** Why an invite cannot be used, or null when it can. */
export function inviteError(invite: InviteState | null | undefined, now: Date = new Date()): string | null {
  if (!invite) return "That invite code is not valid";
  if (invite.revokedAt) return "That invite code is no longer valid";
  if (invite.expiresAt && invite.expiresAt.getTime() <= now.getTime()) return "That invite code has expired";
  if (invite.usedCount >= invite.maxUses) return "That invite code has been used up";
  return null;
}

export interface CreateAccessInput {
  signupMode: SignupMode;
  /** Federation master, or a node that is not federated at all. */
  isPrimaryNode: boolean;
  isAdmin: boolean;
  hasInviteAccess: boolean;
  /** Game logins already linked to the website account, created or claimed. */
  loginCount: number;
  limit: number;
  /** Creation is held on this node (creationHold in game-login-store.ts). */
  hold?: "paused" | "starting" | null;
}

export type CreateBlock = "not_primary" | "paused" | "starting" | "invite_required" | "limit_reached";

/** Why this website account cannot create a game login now, or null. */
export function createBlock(input: CreateAccessInput): CreateBlock | null {
  // Only one node hands out ids, so two nodes can never issue the same one.
  if (!input.isPrimaryNode) return "not_primary";
  // Held for everyone, admins and invite holders too.
  if (input.hold) return input.hold;
  if (input.signupMode !== "open" && !input.isAdmin && !input.hasInviteAccess) return "invite_required";
  if (input.loginCount >= input.limit) return "limit_reached";
  return null;
}

/** The largest id login_accounts.id can hold (INT UNSIGNED). */
export const OWN_ID_MAX = 4_294_967_295;

/** GAME_LOGIN_CREATION_PAUSED: "1", "true", "yes" or "on" (any case) pauses creation. */
export function creationPausedByEnv(value: string | undefined | null): boolean {
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

/** How long after the website starts it waits for every official node's report before creating logins. */
export const STARTUP_REPORT_WAIT_MS = 10 * 60 * 1000;

/**
 * Whether creation still waits after a start: until every official node has
 * reported since this website process started, for at most
 * STARTUP_REPORT_WAIT_MS. The reports carry the highest site-made id each
 * node holds; a database restored from a backup holds only older ones.
 */
export function waitsForReports(input: { startedAtMs: number; nowMs: number; reportedAtMs: Array<number | null> }): boolean {
  if (input.nowMs - input.startedAtMs >= STARTUP_REPORT_WAIT_MS) return false;
  return input.reportedAtMs.some((t) => t === null || t < input.startedAtMs);
}

/** The highest site-made id among node reports, ignoring values outside the range. */
export function highestReportedOwnId(values: Array<number | null | undefined>): number {
  let top = 0;
  for (const v of values) {
    const n = Number(v ?? 0);
    if (Number.isInteger(n) && n >= OWN_ID_START && n <= OWN_ID_MAX && n > top) top = n;
  }
  return top;
}

/** Ids skipped above every known one when the main node is declared restored from a backup. */
export const RECOVERY_ID_GAP = 10_000;

/**
 * The next free id in our range, given the highest id already in it, or
 * null when the range is used up (the column cannot hold the next one).
 */
export function nextOwnId(highestInRange: number | null | undefined): number | null {
  const top = Number(highestInRange ?? 0);
  const next = top >= OWN_ID_START ? top + 1 : OWN_ID_START;
  return next > OWN_ID_MAX ? null : next;
}
