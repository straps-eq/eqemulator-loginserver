/**
 * The rules for signing in with Google, Discord, Microsoft or Yahoo. Pure
 * functions with no imports, unit tested.
 *
 * Two questions are answered here. What a callback from a provider is allowed
 * to do, given who started the sign-in and who is logged in when it comes
 * back. And what happens with a provider identity we have not seen before.
 */

export type SignInProvider = "google" | "discord" | "microsoft" | "yahoo";

// ── Who started the sign-in ──

/**
 * What the person asked for when they clicked the provider button: to sign
 * in, or to connect the provider to the account they were logged in to. It
 * is kept in an httpOnly cookie for the round trip, so the callback connects
 * a provider only to the account that asked for it.
 */
export type SignInIntent = { kind: "signin" } | { kind: "link"; accountId: number };

/**
 * The intent of one start request, or null when it cannot be honoured.
 *
 * Connecting is its own action. The Connect button on the account page sends
 * a POST, which another site cannot make with this site's session (the
 * session cookie is SameSite=Lax). The sign-in address itself is a plain
 * link, and any page can point a logged-in browser at a plain link, so that
 * one only ever signs in: being logged in does not turn it into "connect".
 */
export function intentFor(input: { connect: boolean; sessionAccountId: number | null | undefined }): string | null {
  if (!input.connect) return "signin";
  const id = input.sessionAccountId;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? `link:${id}` : null;
}

export function parseIntent(value: string | null | undefined): SignInIntent | null {
  if (value === "signin") return { kind: "signin" };
  const m = typeof value === "string" ? /^link:([1-9][0-9]{0,14})$/.exec(value) : null;
  return m ? { kind: "link", accountId: Number(m[1]) } : null;
}

export type CallbackRoute =
  /** Connect the new identity to the account that asked for it. */
  | { action: "link"; accountId: number }
  /** The identity is already on the logged-in account. Nothing to do. */
  | { action: "already_linked" }
  /** Log in to the account that holds this identity. */
  | { action: "sign_in"; accountId: number }
  /** Nobody is logged in and the identity is new: see decideNewIdentity. */
  | { action: "new_identity" }
  | { action: "refuse"; error: "link_session_changed" | "linked_elsewhere" | "already_signed_in" };

/**
 * A provider is connected to an account only when that account asked for it
 * and is still the one logged in. Without that, a sign-in started while
 * logged out and finished after someone else logged in on the same browser
 * would attach the first person's provider to the second person's account.
 *
 * A missing or unreadable intent is treated as a plain sign-in, which can
 * never connect anything to a logged-in account.
 */
export function routeCallback(input: {
  intent: SignInIntent | null;
  /** The account logged in when the provider sent the person back, if any. */
  sessionAccountId: number | null;
  /** The account this provider identity is already connected to, if any. */
  linkedAccountId: number | null;
}): CallbackRoute {
  const { sessionAccountId, linkedAccountId } = input;
  const intent: SignInIntent = input.intent ?? { kind: "signin" };

  if (intent.kind === "link") {
    if (sessionAccountId !== intent.accountId) return { action: "refuse", error: "link_session_changed" };
    if (linkedAccountId === null) return { action: "link", accountId: intent.accountId };
    return linkedAccountId === intent.accountId
      ? { action: "already_linked" }
      : { action: "refuse", error: "linked_elsewhere" };
  }

  if (sessionAccountId !== null) {
    if (linkedAccountId === sessionAccountId) return { action: "already_linked" };
    // Stay on the account that is logged in. It did not ask for this provider.
    return { action: "refuse", error: linkedAccountId === null ? "already_signed_in" : "linked_elsewhere" };
  }

  return linkedAccountId === null ? { action: "new_identity" } : { action: "sign_in", accountId: linkedAccountId };
}

// ── A provider identity we have not seen before ──

/**
 * Yahoo's own mail domains. An address anywhere else on a Yahoo account is a
 * mailbox Yahoo does not run. Yahoo Japan is a separate company with separate
 * accounts and is left out on purpose.
 */
const YAHOO_MAIL_DOMAINS = new Set([
  "yahoo.com", "ymail.com", "rocketmail.com", "myyahoo.com",
  "yahoo.co.uk", "yahoo.ca", "yahoo.com.au", "yahoo.co.nz", "yahoo.ie",
  "yahoo.fr", "yahoo.de", "yahoo.es", "yahoo.it", "yahoo.se", "yahoo.no",
  "yahoo.dk", "yahoo.gr", "yahoo.pl", "yahoo.com.br", "yahoo.com.mx",
  "yahoo.com.ar", "yahoo.in", "yahoo.co.in", "yahoo.com.sg", "yahoo.com.ph",
  "yahoo.co.id", "yahoo.com.hk", "yahoo.com.tw", "yahoo.co.za",
]);

function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at < 0 ? "" : email.slice(at + 1).trim().toLowerCase();
}

/**
 * True when the provider itself runs the mailbox, so nobody else can hold
 * that address on a second identity there. Only then is the address enough to
 * find a person's existing account.
 *
 * Google: gmail.com addresses, and Google Workspace accounts (Google sends
 * the organization's domain for those). A Google account on any other
 * address is a third-party mailbox. Yahoo: its own mail domains. Discord and
 * Microsoft: never.
 */
export function providerOwnsMailbox(
  provider: SignInProvider,
  email: string | null | undefined,
  hostedDomain?: string | null
): boolean {
  const domain = email ? emailDomain(email) : "";
  if (!domain) return false;
  if (provider === "google") {
    if (domain === "gmail.com" || domain === "googlemail.com") return true;
    return typeof hostedDomain === "string" && hostedDomain.trim() !== "";
  }
  if (provider === "yahoo") return YAHOO_MAIL_DOMAINS.has(domain);
  return false;
}

export type NewIdentityDecision =
  /** Attach the identity to the one existing account with the same verified email. */
  | { action: "link"; accountId: number }
  | { action: "create"; emailVerified: boolean }
  | { action: "refuse"; error: "email_required" | "email_unverified" | "email_in_use" };

/**
 * What happens when someone signs in with a provider identity we have not
 * seen before and nobody is logged in.
 *
 * An email address finds an existing account only when all of this holds: the
 * provider says it verified the address, the provider runs that mailbox, and
 * exactly one website account holds the address as a verified one. In every
 * other case where the address is already someone's, the sign-in is refused
 * and the owner connects the provider from the account page instead. That
 * way nobody gets into an account, or gets a stranger's sign-in attached to
 * their own, by putting an address on a provider profile.
 *
 * It is also refused when that account has a password. Whoever made a
 * password account chose the password, and its address may have been
 * confirmed by the mailbox's owner clicking a link they did not ask for. The
 * owner of a password account connects a provider from the account page,
 * signed in.
 *
 * It is also refused when that account already signs in with this provider
 * under another identity. An address can pass from one person to another at
 * a provider (an organization reassigns a mailbox); a second identity of the
 * same provider is then a second person, not the owner coming back.
 */
export function decideNewIdentity(input: {
  provider: SignInProvider;
  email: string | null | undefined;
  /** True only when the provider says it verified the address. */
  emailVerified: boolean;
  /** providerOwnsMailbox() for this identity. */
  ownsMailbox: boolean;
  /** Ids of the website accounts that hold this address as a verified one. */
  verifiedAccountIds: number[];
  /** The one matching account already has an identity of this provider connected. */
  targetHasProvider?: boolean;
  /** The one matching account has a password. Unknown counts as yes. */
  targetHasPassword?: boolean;
}): NewIdentityDecision {
  if (!input.email) return { action: "refuse", error: "email_required" };

  // Microsoft does not vouch for the address it sends. The account is still
  // made, with the address left unconfirmed, unless it is already someone's.
  if (!input.emailVerified && input.provider !== "microsoft") {
    return { action: "refuse", error: "email_unverified" };
  }

  if (input.verifiedAccountIds.length === 0) {
    return { action: "create", emailVerified: input.emailVerified };
  }

  if (input.emailVerified && input.ownsMailbox && input.verifiedAccountIds.length === 1 &&
      !input.targetHasProvider && input.targetHasPassword === false) {
    return { action: "link", accountId: input.verifiedAccountIds[0] };
  }

  return { action: "refuse", error: "email_in_use" };
}
