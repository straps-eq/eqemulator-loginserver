import { NextRequest, NextResponse } from "next/server";
import { getClientIp } from "@/lib/client-ip";
import {
  google,
  discord,
  isValidProvider,
  isProviderConfigured,
  isOidcProvider,
  oidcClient,
  consumeOAuthState,
  fetchGoogleProfile,
  fetchDiscordProfile,
  OAuthProfile,
} from "@/lib/oauth";
import { OIDC_PROVIDERS, completeSignIn } from "@/lib/oidc";
import { decideNewIdentity, parseIntent, providerOwnsMailbox, routeCallback } from "@/lib/sign-in-rules";
import { getSession } from "@/lib/session";
import { db } from "@/lib/db";
import { platformAccounts, platformOauthLinks, platformAdmins, worldServerAdminLinks } from "@/db/schema";
import { attachProviderIdentity } from "@/lib/provider-links";
import { eq, and, asc } from "drizzle-orm";
import { rateLimit } from "@/lib/rate-limit";
import { generateMfaCode, sendMfaCode } from "@/lib/email";
import { isPrimaryNode } from "@/lib/game-login-store";
import { cacheSet } from "@/lib/redis";

const MFA_CODE_TTL_MS = 5 * 60 * 1000;
const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_SITE_URL || "https://eqemulator.dev";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  try {
  const { provider } = await params;

  if (!isValidProvider(provider)) {
    return NextResponse.redirect(`${BASE_URL}/login?error=invalid_provider`);
  }
  if (!isProviderConfigured(provider)) {
    return NextResponse.redirect(`${BASE_URL}/login?error=provider_unavailable`);
  }

  const ip = getClientIp(request);
  const rl = await rateLimit(`oauth-callback:${ip}`, 10, 15 * 60 * 1000);
  if (!rl.ok) {
    return NextResponse.redirect(`${BASE_URL}/login?error=rate_limited`);
  }

  // Validate state
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  if (!code || !returnedState) {
    return NextResponse.redirect(`${BASE_URL}/login?error=missing_params`);
  }

  const { state: storedState, codeVerifier, intent } = await consumeOAuthState();
  if (!storedState || storedState !== returnedState) {
    return NextResponse.redirect(`${BASE_URL}/login?error=invalid_state`);
  }

  // Exchange code for tokens
  let profile: OAuthProfile;

  try {
    if (isOidcProvider(provider)) {
      if (!codeVerifier) {
        return NextResponse.redirect(`${BASE_URL}/login?error=missing_verifier`);
      }
      profile = await completeSignIn(OIDC_PROVIDERS[provider], { ...oidcClient(provider), code, codeVerifier });
    } else if (provider === "google") {
      if (!codeVerifier) {
        return NextResponse.redirect(`${BASE_URL}/login?error=missing_verifier`);
      }
      const tokens = await google.validateAuthorizationCode(code, codeVerifier);
      profile = await fetchGoogleProfile(tokens.accessToken());
    } else if (provider === "discord") {
      const tokens = await discord.validateAuthorizationCode(code, null);
      profile = await fetchDiscordProfile(tokens.accessToken());
    } else {
      return NextResponse.redirect(`${BASE_URL}/login?error=invalid_provider`);
    }
  } catch (err) {
    console.error(`[oauth] ${provider} token exchange failed:`, err);
    return NextResponse.redirect(`${BASE_URL}/login?error=auth_failed`);
  }

  // Check if this OAuth identity is already linked
  const existingLink = await db
    .select()
    .from(platformOauthLinks)
    .where(
      and(
        eq(platformOauthLinks.provider, provider),
        eq(platformOauthLinks.providerUserId, profile.id)
      )
    )
    .limit(1);

  let accountId: number;
  let accountName: string;

  // What this callback may do depends on who started the sign-in and who is
  // logged in now (see routeCallback in sign-in-rules.ts).
  const session = await getSession();
  const sessionAccountId = session.isLoggedIn && session.accountId ? session.accountId : null;
  const route = routeCallback({
    intent: parseIntent(intent),
    sessionAccountId,
    linkedAccountId: existingLink.length > 0 ? existingLink[0].platformAccountId : null,
  });

  if (route.action === "refuse") {
    console.warn(`[oauth] ${provider} callback refused: ${route.error}`);
    return NextResponse.redirect(
      sessionAccountId !== null
        ? `${BASE_URL}/account?link_error=${provider}&link_reason=${route.error}`
        : `${BASE_URL}/login?error=${route.error}`
    );
  }

  if (route.action === "already_linked") {
    return NextResponse.redirect(`${BASE_URL}/account`);
  }

  if (route.action === "link") {
    // Connect this provider to the account that asked for it: one identity
    // per provider, decided under a lock on the account (lib/provider-links.ts).
    const attached = await attachProviderIdentity({
      accountId: route.accountId,
      provider,
      providerUserId: profile.id,
      providerEmail: profile.email || null,
    });
    if (attached !== "linked") {
      console.warn(`[oauth] ${provider} not connected to account ${route.accountId}: ${attached}`);
      return NextResponse.redirect(
        `${BASE_URL}/account?link_error=${provider}&link_reason=${attached === "has_provider" ? "has_provider" : "linked_elsewhere"}`
      );
    }

    console.log(`[oauth] Linked ${provider} to account ${session.accountName || route.accountId} (${profile.email})`);

    return NextResponse.redirect(`${BASE_URL}/account`);
  }

  if (route.action === "sign_in") {
    // Returning user — look up their platform account
    const accounts = await db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.id, route.accountId))
      .limit(1);

    if (accounts.length === 0) {
      return NextResponse.redirect(`${BASE_URL}/login?error=account_not_found`);
    }

    accountId = accounts[0].id;
    accountName = accounts[0].username;
  } else {
    // A provider identity we have not seen, and nobody is logged in. An email
    // address finds an existing account only under the conditions in
    // decideNewIdentity (sign-in-rules.ts).
    const verifiedMatches = profile.email
      ? await db
          .select({ id: platformAccounts.id, username: platformAccounts.username, passwordHash: platformAccounts.passwordHash })
          .from(platformAccounts)
          .where(and(eq(platformAccounts.email, profile.email), eq(platformAccounts.emailVerified, 1)))
          .orderBy(asc(platformAccounts.id))
          .limit(2)
      : [];

    // Does the one matching account already sign in with this provider,
    // under another identity than the one at the door?
    const targetProviderLinks = verifiedMatches.length === 1
      ? await db
          .select({ id: platformOauthLinks.id })
          .from(platformOauthLinks)
          .where(and(eq(platformOauthLinks.platformAccountId, verifiedMatches[0].id), eq(platformOauthLinks.provider, provider)))
          .limit(1)
      : [];

    const decision = decideNewIdentity({
      provider,
      email: profile.email,
      emailVerified: profile.emailVerified,
      ownsMailbox: providerOwnsMailbox(provider, profile.email, profile.hostedDomain),
      verifiedAccountIds: verifiedMatches.map((a) => a.id),
      targetHasProvider: targetProviderLinks.length > 0,
      // A standby does not receive website passwords, so it cannot tell a
      // password account from one without; there the answer counts as yes.
      targetHasPassword: verifiedMatches.length === 1 && (await isPrimaryNode())
        ? verifiedMatches[0].passwordHash !== null
        : undefined,
    });

    if (decision.action === "refuse") {
      return NextResponse.redirect(`${BASE_URL}/login?error=${decision.error}`);
    }

    if (decision.action === "link") {
      // The one existing account with the same verified email
      accountId = decision.accountId;
      accountName = verifiedMatches[0].username;

      // The check above was made on what was read a moment ago. This one
      // is made under a lock on the account, and it is the one that counts.
      const attached = await attachProviderIdentity({
        accountId,
        provider,
        providerUserId: profile.id,
        providerEmail: profile.email,
      });
      if (attached !== "linked") {
        console.warn(`[oauth] ${provider} not auto-linked to account ${accountId}: ${attached}`);
        return NextResponse.redirect(`${BASE_URL}/login?error=email_in_use`);
      }

      console.log(`[oauth] Auto-linked ${provider} to existing account ${accountName} (email match: ${profile.email})`);
    } else {
      // Brand new user — create platform account + oauth link
      const username = generateUsername(profile.name);

      const result = await db.insert(platformAccounts).values({
        username,
        email: profile.email,
        passwordHash: null,
        emailVerified: decision.emailVerified ? 1 : 0,
        createdAt: new Date(),
      });

      accountId = Number(result[0].insertId);
      accountName = username;

      await db.insert(platformOauthLinks).values({
        platformAccountId: accountId,
        provider,
        providerUserId: profile.id,
        providerEmail: profile.email,
        createdAt: new Date(),
      });

      console.log(`[oauth] Created new account ${username} via ${provider} (${profile.email})`);
    }
  }

  // Check if user is admin or server owner — require MFA
  const adminRows = await db
    .select({ role: platformAdmins.role })
    .from(platformAdmins)
    .where(eq(platformAdmins.loginAccountId, accountId));

  const adminRole = adminRows.length > 0 ? adminRows[0].role : null;
  const isAdmin = adminRole === "admin" || adminRole === "moderator";

  const wsLinks = await db
    .select({ id: worldServerAdminLinks.id })
    .from(worldServerAdminLinks)
    .where(eq(worldServerAdminLinks.platformAccountId, accountId))
    .limit(1);

  const isServerOwner = wsLinks.length > 0;

  if (isAdmin || isServerOwner) {
    // Require email MFA before completing login
    const account = await db
      .select({ email: platformAccounts.email })
      .from(platformAccounts)
      .where(eq(platformAccounts.id, accountId))
      .limit(1);

    const email = account[0]?.email || profile.email;
    const mfaCode = generateMfaCode();

    await cacheSet(`mfa:${accountId}:code`, mfaCode, Math.floor(MFA_CODE_TTL_MS / 1000));
    await cacheSet(`mfa:${accountId}:attempts`, "0", Math.floor(MFA_CODE_TTL_MS / 1000));

    const sent = await sendMfaCode(email, mfaCode);
    if (!sent) {
      console.error(`[oauth] Failed to send MFA code to ${email}`);
    }

    session.isLoggedIn = false;
    session.mfaPending = true;
    session.mfaAccountId = accountId;
    session.mfaAccountName = accountName;
    session.mfaIsAdmin = isAdmin;
    session.mfaAdminRole = adminRole as "admin" | "moderator" | undefined;
    await session.save();

    return NextResponse.redirect(`${BASE_URL}/login?mfa=true`);
  }

  // Regular user — direct login
  session.accountId = accountId;
  session.accountName = accountName;
  session.isLoggedIn = true;
  session.isAdmin = false;
  await session.save();

  return NextResponse.redirect(`${BASE_URL}/account`);
  } catch (err) {
    console.error("[oauth-callback] unhandled error:", err);
    return NextResponse.redirect(`${BASE_URL}/login?error=auth_failed`);
  }
}

/** Generate a username from the provider profile name. */
function generateUsername(name: string): string {
  // Clean: remove non-alphanumeric, truncate, ensure min length
  let clean = name.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 25);
  if (clean.length < 3) {
    clean = "user" + Math.random().toString(36).slice(2, 8);
  }
  // Add random suffix to avoid collisions
  return clean + "_" + Math.random().toString(36).slice(2, 6);
}
