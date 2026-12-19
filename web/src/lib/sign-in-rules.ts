/**
 * What happens when someone signs in with a provider identity we have not
 * seen before and nobody is logged in. Pure rules, unit tested.
 *
 * An email address only ever decides anything when both sides have proof of
 * it: the provider says it verified the address, and the website account it
 * points at has a verified address too. Otherwise a person could get into
 * someone's account, or have a stranger's sign-in attached to their own, by
 * putting that address on a provider profile.
 */

export type SignInProvider = "google" | "discord" | "microsoft" | "yahoo";

export type NewIdentityDecision =
  /** Attach the identity to the existing account with the same verified email. */
  | { action: "link"; accountId: number }
  | { action: "create"; emailVerified: boolean }
  | { action: "refuse"; error: "email_required" | "email_unverified" | "email_in_use" };

export function decideNewIdentity(input: {
  provider: SignInProvider;
  email: string | null | undefined;
  /** True only when the provider says it verified the address. */
  emailVerified: boolean;
  /** Id of the website account that holds this address as a verified one, if any. */
  verifiedAccountId: number | null;
}): NewIdentityDecision {
  if (!input.email) return { action: "refuse", error: "email_required" };

  if (input.emailVerified) {
    return input.verifiedAccountId !== null
      ? { action: "link", accountId: input.verifiedAccountId }
      : { action: "create", emailVerified: true };
  }

  // Microsoft does not vouch for the address it sends, so it never matches an
  // account. A new account is fine as long as the address is not already
  // someone's verified one: then the owner signs in the usual way first and
  // connects Microsoft from the account page.
  if (input.provider === "microsoft") {
    return input.verifiedAccountId !== null
      ? { action: "refuse", error: "email_in_use" }
      : { action: "create", emailVerified: false };
  }

  return { action: "refuse", error: "email_unverified" };
}
