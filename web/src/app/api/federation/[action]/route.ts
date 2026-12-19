import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { APP_VERSION } from "@/lib/version";

type RouteContext = { params: Promise<{ action: string }> };

// ── Heartbeat ──
// GET: legacy (<= 1.6.x) heartbeat, no body.
// POST (1.7.0+): signed body {software_version, federation_protocol, updater_status}
// which is stored on the sender's federation_nodes row. Both return the same
// response; 1.7.0+ responses add this node's own status and, from the master,
// the desired versions per channel.
async function handleHeartbeat(req: NextRequest) {
  const { getSelfNode, getAllConfig } = await import("@/lib/federation/node");
  const { getLatestSeq } = await import("@/lib/federation/changelog");
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");

  const self = await getSelfNode();
  if (!self) {
    return NextResponse.json({ error: "Federation not initialized" }, { status: 503 });
  }

  const isPost = req.method === "POST";
  const bodyText = isPost ? await req.text() : "";
  if (isPost && bodyText.length > 32 * 1024) {
    return NextResponse.json({ error: "Body too large" }, { status: 413 });
  }

  // If request has auth headers, verify them and return full details
  const pubkey = req.headers.get("x-federation-publickey");
  if (isPost && !pubkey) {
    return NextResponse.json({ error: "Missing federation auth headers" }, { status: 401 });
  }
  if (pubkey) {
    const auth = await authenticateFederationRequest(req, bodyText);
    if (!auth.node) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const status = await import("@/lib/federation/status");
    if (isPost) {
      try {
        const report = JSON.parse(bodyText || "{}");
        await status.storeNodeStatus(auth.node.id, report);
      } catch (err) {
        if (err instanceof SyntaxError) {
          return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
        }
        console.error(`[federation] storing heartbeat status from ${auth.node.name} failed:`, err);
      }
    }

    const latestSeq = await getLatestSeq();
    const configs = await getAllConfig();
    const maxConfigVersion = configs.reduce((max, c) => Math.max(max, c.version), 0);

    // Include active peer list so peers can reconcile removed nodes
    const { getActivePeers } = await import("@/lib/federation/node");
    const activePeers = await getActivePeers();
    const peerList = activePeers.map((p: { publicKey: string; name: string; endpointUrl: string; nodeTier?: string }) => ({
      public_key: p.publicKey,
      name: p.name,
      endpoint_url: p.endpointUrl,
      node_tier: p.nodeTier || "mesh",
    }));

    // Only the master publishes desired versions; a peer's local override stays local.
    let desired: Record<string, unknown> = {};
    if (self.isMaster) {
      const own = await status.getOwnDesiredVersions();
      desired = {
        desired_version_stable: own.stable,
        desired_version_canary: own.canary,
        desired_updated_at: own.updatedAt ? own.updatedAt.toISOString() : null,
      };
      // The switch for asking login.eqemulator.net is set here for every node.
      try {
        const { getUpstreamLogin } = await import("@/lib/game-login-store");
        desired.upstream_login = await getUpstreamLogin();
      } catch (err) {
        console.error("[federation] reading the upstream switch failed:", err);
      }
    }

    return NextResponse.json({
      node_id: self.id,
      name: self.name,
      public_key: self.publicKey,
      is_master: self.isMaster,
      latest_seq: latestSeq,
      latest_config_version: maxConfigVersion,
      software_version: APP_VERSION,
      // Asked of this node's loginserver for this answer: the node that
      // sent the heartbeat may be about to set a password on it.
      ...(await (async () => {
        const local = await status.buildLocalStatus({ fresh: true });
        return {
          federation_protocol: local.federation_protocol,
          updater_status: local.updater_status,
          credentials: local.credentials ?? null,
        };
      })()),
      ...desired,
      timestamp: Date.now(),
      active_peers: peerList,
    });
  }

  // Unauthenticated: return minimal liveness probe only
  return NextResponse.json({ status: "ok", timestamp: Date.now() });
}

// ── Config ──
async function handleConfigGet(req: NextRequest) {
  const { getSelfNode, getConfigSince, getAllConfig } = await import("@/lib/federation/node");
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");

  const self = await getSelfNode();
  if (!self) {
    return NextResponse.json({ error: "Federation not initialized" }, { status: 503 });
  }
  if (!self.isMaster) {
    return NextResponse.json({ error: "Not the master node" }, { status: 403 });
  }

  const auth = await authenticateFederationRequest(req, "");
  if (!auth.node) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const sinceVersion = parseInt(
    req.nextUrl.searchParams.get("since_version") || "0",
    10
  );

  const configs = sinceVersion > 0
    ? await getConfigSince(sinceVersion)
    : await getAllConfig();

  const { isLocalOnlyConfigKey } = await import("@/lib/federation/node");
  return NextResponse.json({
    configs: configs.filter((c) => !isLocalOnlyConfigKey(c.configKey)).map((c) => ({
      key: c.configKey,
      value: c.configValue,
      version: c.version,
    })),
  });
}

// ── Changes GET ──
async function handleChangesGet(req: NextRequest) {
  const { getSelfNode } = await import("@/lib/federation/node");
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");
  const { getChangesSince, getLatestSeq } = await import("@/lib/federation/changelog");

  const self = await getSelfNode();
  if (!self) {
    return NextResponse.json({ error: "Federation not initialized" }, { status: 503 });
  }

  const auth = await authenticateFederationRequest(req, "");
  if (!auth.node) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const since = parseInt(req.nextUrl.searchParams.get("since") || "0", 10);
  const limit = Math.min(
    parseInt(req.nextUrl.searchParams.get("limit") || "500", 10),
    1000
  );

  const changes = await getChangesSince(since, limit);
  const latestSeq = await getLatestSeq();

  return NextResponse.json({
    changes: changes.map((c) => ({
      id: c.id,
      table_name: c.tableName,
      row_id: c.rowId,
      operation: c.operation,
      origin_node_id: c.originNodeId,
      payload: c.payload,
      created_at: c.createdAt,
    })),
    latest_seq: latestSeq,
  });
}

// ── Changes POST ──
async function handleChangesPost(req: NextRequest) {
  const { getSelfNode } = await import("@/lib/federation/node");
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");

  const self = await getSelfNode();
  if (!self) {
    return NextResponse.json({ error: "Federation not initialized" }, { status: 503 });
  }

  const bodyText = await req.text();
  const auth = await authenticateFederationRequest(req, bodyText);
  if (!auth.node) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  // For now, POST just triggers a pull from the pushing peer.
  // The actual sync engine handles applying changes.
  // This endpoint exists for future push-based notification.
  return NextResponse.json({ received: true });
}

// ── Register ──
async function handleRegister(req: NextRequest) {
  const { getSelfNode, completePeerRegistration, getAllConfig, getActivePeers } = await import("@/lib/federation/node");

  const self = await getSelfNode();
  if (!self) {
    return NextResponse.json({ error: "Federation not initialized" }, { status: 503 });
  }
  if (!self.isMaster) {
    return NextResponse.json({ error: "Not the master node" }, { status: 403 });
  }

  const body = await req.json();
  const { token, public_key } = body;

  if (!token || !public_key) {
    return NextResponse.json(
      { error: "Missing required fields: token, public_key" },
      { status: 400 }
    );
  }

  const result = await completePeerRegistration(token, public_key);
  if (!result.success) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  const { isLocalOnlyConfigKey } = await import("@/lib/federation/node");
  const configs = (await getAllConfig()).filter((c) => !isLocalOnlyConfigKey(c.configKey));
  const peers = await getActivePeers();

  // Notify existing peers about the new node so they don't wait for next heartbeat
  try {
    const { broadcastSyncNotification } = await import("@/lib/federation/client");
    await broadcastSyncNotification("peer_registered");
  } catch (err) {
    console.error("[federation] broadcast after register failed:", err);
  }

  return NextResponse.json({
    node_id: result.nodeId,
    master: {
      public_key: self.publicKey,
      endpoint_url: self.endpointUrl,
      name: self.name,
    },
    config: configs.map((c) => ({
      key: c.configKey,
      value: c.configValue,
      version: c.version,
    })),
    peers: peers
      .filter((p) => p.id !== result.nodeId)
      .map((p) => ({
        id: p.id,
        name: p.name,
        endpoint_url: p.endpointUrl,
        public_key: p.publicKey,
      })),
  });
}

// ── Password Hash Strength ──
// Only scrypt ($7$) and argon2id ($argon2id$) hashes are allowed across the federation.
// Weak hashes (md5, sha, plain) are rejected — the loginserver auto-upgrades
// on next login, so accounts with weak hashes sync once the user logs in.
const STRONG_HASH_PREFIXES = ["$7$", "$argon2id$"];

function isStrongHash(hash: string): boolean {
  return STRONG_HASH_PREFIXES.some((p) => hash.startsWith(p));
}

// ── Password Sync ──
// Dedicated channel for syncing password hashes between authenticated peers.
// Passwords are excluded from the changelog for safety, so this endpoint
// handles them separately with full Ed25519 authentication.
async function handlePasswordSync(req: NextRequest) {
  const { getSelfNode } = await import("@/lib/federation/node");
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");

  const self = await getSelfNode();
  if (!self) {
    return NextResponse.json({ error: "Federation not initialized" }, { status: 503 });
  }

  const bodyText = await req.text();
  const auth = await authenticateFederationRequest(req, bodyText);
  if (!auth.node) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  // Mesh nodes are read-only replicas: they must never be able to overwrite
  // credentials on another node.
  if (auth.node.nodeTier !== "official") {
    return NextResponse.json({ error: "Only official nodes may sync passwords" }, { status: 403 });
  }

  let body: { updates?: unknown };
  try {
    body = JSON.parse(bodyText);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (!body || !Array.isArray(body.updates) || body.updates.length === 0) {
    return NextResponse.json({ error: "No updates provided" }, { status: 400 });
  }
  if (body.updates.length > 100) {
    return NextResponse.json({ error: "Too many updates" }, { status: 400 });
  }

  const { pool } = await import("@/lib/db");
  const { auditLog } = await import("@/lib/federation/node");
  const { acceptsGameLogins, parsePasswordUpdate } = await import("@/lib/federation/sync-accounts");
  const { DISABLED_PASSWORD } = await import("@/lib/game-login");
  // Passwords have one owner, the master: only it sends them, and it takes
  // them from no one. The same question every sync path asks
  // (acceptsGameLogins in lib/federation/sync-accounts.ts).
  const senderIsMaster = acceptsGameLogins({
    selfIsMaster: self.isMaster,
    senderIsMaster: auth.node.isMaster === 1,
    senderTier: auth.node.nodeTier,
  });
  let applied = 0;
  let rejectedInvalid = 0;
  let rejectedWeak = 0;
  let rejectedNotMaster = 0;

  for (const raw of body.updates) {
    // Only game logins travel this way, and every field is checked for its
    // exact type before it gets near a statement.
    const update = parsePasswordUpdate(raw);
    if (!update) {
      rejectedInvalid++;
      continue;
    }

    // Enforce minimum hash strength — only scrypt ($7$) or argon2 ($argon2id$)
    if (!isStrongHash(update.passwordHash)) {
      rejectedWeak++;
      continue;
    }

    // The row has to be the login the master means (id, name and source),
    // decided in the statement itself, against the row as it is at the
    // moment of the write. A login that has been switched off stays off: a
    // push that was on its way when it was disabled must not bring it back.
    // And the push has to be newer than what this node holds: the master
    // numbers its password changes (credential_rev), so one that arrives
    // after a later one changes nothing. A push with no number comes from a
    // master too old to count. It is taken only for a login held here
    // without a number and not set on the website, the only kind such a
    // master knows; it can never replace a numbered password
    // (revAllows in lib/federation/sync-accounts.ts is this rule).
    let affected = 0;
    if (senderIsMaster) {
      const [res] = await pool.execute(
        `UPDATE login_accounts
            SET account_password = ?, password_managed = IF(? = 1, 1, password_managed),
                credential_rev = COALESCE(?, credential_rev)
          WHERE id = ? AND account_name = ? AND source_loginserver = ? AND account_password <> ?
            AND ((? IS NOT NULL AND credential_rev < ?)
              OR (? IS NULL AND credential_rev = 0 AND password_managed = 0))`,
        [
          update.passwordHash, update.managed ? 1 : 0, update.rev,
          update.rowId, update.accountName, update.source, DISABLED_PASSWORD,
          update.rev, update.rev, update.rev,
        ]
      ) as unknown as [{ affectedRows: number }];
      affected = res.affectedRows;
    }
    if (affected > 0) applied++;
    else if (!senderIsMaster) rejectedNotMaster++;
  }

  // Pushes can overtake each other. The master's full copy is taken again at
  // the next sync whether or not it looks changed, which settles the order.
  if (applied > 0) {
    try {
      const { clearSyncDataHash } = await import("@/lib/federation/sync");
      await clearSyncDataHash(auth.node.id);
    } catch (err) {
      console.error("[federation] clearing the sync hash after a password push failed:", err);
    }
  }

  await auditLog(auth.node.id, "password_sync_received", {
    count: body.updates.length,
    applied,
    rejectedInvalid,
    rejectedWeakHash: rejectedWeak,
    rejectedNotMaster,
  });

  return NextResponse.json({ applied, rejected_weak_hash: rejectedWeak, rejected_not_master: rejectedNotMaster });
}

// ── Sync Data (full table export; credential tables for official nodes only) ──
async function handleSyncData(req: NextRequest) {
  const { getSelfNode } = await import("@/lib/federation/node");
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");
  const { db } = await import("@/lib/db");
  const { loginAccounts, loginWorldServers, loginServerAdmins, platformAccounts, platformOauthLinks, accountLoginLinks, platformAdmins, worldServerAdminLinks } = await import("@/db/schema");

  const self = await getSelfNode();
  if (!self) {
    return NextResponse.json({ error: "Federation not initialized" }, { status: 503 });
  }

  const auth = await authenticateFederationRequest(req, "");
  if (!auth.node) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  // Game logins (rows, password hashes and their links) go out from the
  // master only, and only to an official node that has reported, in the last
  // few minutes, a version that keeps the rules they come with. An older
  // node would update them by id alone, and an older master would take them
  // from a standby by its old rules (mayReceiveGameLogins in sync-export.ts).
  const { collectionsForTier, collectionWanted, mayReceiveGameLogins } = await import("@/lib/federation/sync-export");
  let givesGameLogins = false;
  try {
    const { pool } = await import("@/lib/db");
    const [capRows] = await pool.execute(
      `SELECT federation_protocol, TIMESTAMPDIFF(SECOND, last_status_at, NOW()) AS age FROM federation_nodes WHERE id = ? LIMIT 1`,
      [auth.node.id]
    ) as unknown as [Array<{ federation_protocol: number | null; age: number | null }>];
    givesGameLogins = capRows.length > 0 && mayReceiveGameLogins(self.isMaster, {
      nodeTier: auth.node.nodeTier,
      federationProtocol: capRows[0].federation_protocol === null ? null : Number(capRows[0].federation_protocol),
      reportedSecondsAgo: capRows[0].age === null ? null : Number(capRows[0].age),
    });
  } catch (err) {
    // The status columns cannot be read: nothing is known about the node, so it gets no game logins.
    console.error(`[sync_data] reading what ${auth.node.name} last reported failed, no game logins sent:`, err);
  }
  // A table this node is not sent is not read either, so a node that gets
  // only the public lists never makes this one read the credential tables.
  const wants = (name: string) => collectionWanted(auth.node!.nodeTier, name, givesGameLogins);

  // Export loginserver accounts (with password hashes for auth replication)
  const accounts = !wants("accounts") ? [] : await db
    .select({
      id: loginAccounts.id,
      account_name: loginAccounts.accountName,
      account_password: loginAccounts.accountPassword,
      account_email: loginAccounts.accountEmail,
      source_loginserver: loginAccounts.sourceLoginserver,
      password_managed: loginAccounts.passwordManaged,
      credential_rev: loginAccounts.credentialRev,
      last_login_date: loginAccounts.lastLoginDate,
      created_at: loginAccounts.createdAt,
      updated_at: loginAccounts.updatedAt,
    })
    .from(loginAccounts);

  // Export world servers (full federation view — all nodes get all servers)
  const { sql } = await import("drizzle-orm");
  const servers = await db
    .select({
      id: loginWorldServers.id,
      long_name: loginWorldServers.longName,
      short_name: loginWorldServers.shortName,
      tag_description: loginWorldServers.tagDescription,
      login_server_list_type_id: loginWorldServers.loginServerListTypeId,
      last_login_date: loginWorldServers.lastLoginDate,
      login_server_admin_id: loginWorldServers.loginServerAdminId,
      is_server_trusted: loginWorldServers.isServerTrusted,
      note: loginWorldServers.note,
    })
    .from(loginWorldServers);

  // Export server admins (full federation view, exclude blank/junk names).
  // `own` says the row is this node's own account and not a copy it holds of
  // another node's, so a receiver that gets one name twice knows which is which.
  const admins = !wants("admins") ? [] : (await db
    .select({
      id: loginServerAdmins.id,
      account_name: loginServerAdmins.accountName,
      account_password: loginServerAdmins.accountPassword,
      first_name: loginServerAdmins.firstName,
      last_name: loginServerAdmins.lastName,
      email: loginServerAdmins.email,
      registration_date: loginServerAdmins.registrationDate,
      source: loginServerAdmins.federationSourceNodeId,
    })
    .from(loginServerAdmins)
    .where(sql`account_name != '' AND account_name IS NOT NULL`))
    .map(({ source, ...a }) => ({ ...a, own: !(Number(source ?? 0) > 0) }));

  // Export the profiles that belong to a world, with that world's id here, so
  // a receiver can tell which of two rows with one short name it belongs to.
  // A profile an operator wrote
  // before their world connected has no world yet; it is sent once it is
  // attached to one here (lib/server-profile-store.ts), never guessed from
  // the operator's account, which may run several worlds.
  const [profileRows] = await db.execute(
    sql`SELECT lws.id AS world_id, lws.short_name, sp.description, sp.website_url, sp.discord_url,
               sp.banner_image_url, sp.expansion_era, sp.custom_ruleset, sp.tags,
               sp.display_tier, sp.show_player_count
        FROM server_profiles sp
        JOIN login_world_servers lws ON lws.id = sp.world_server_id`
  ) as unknown as [Array<Record<string, unknown>>];

  // Make relative banner URLs absolute so mesh nodes can display them
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || self.endpointUrl).replace(/\/$/, "");
  const profiles = profileRows.map((p) => {
    const banner = p.banner_image_url as string | null;
    return {
      ...p,
      banner_image_url: banner && banner.startsWith("/")
        ? `${siteUrl}${banner}`
        : banner,
    };
  });

  // Export live server data (players online, status, zones) from loginserver API
  const { dedupeLiveServers } = await import("@/lib/loginserver-api");
  const { readLocalServerList } = await import("@/lib/federation/local-server-list");
  // null: this node's loginserver list could not be read (sent as
  // live_servers_known: false, so the receiver keeps what it had).
  const localList = await readLocalServerList();
  // Strip local_ip (private LAN) but keep remote_ip (public, needed for client server list)
  const liveRead: Record<string, unknown>[] | null = localList === null
    ? null
    : dedupeLiveServers(localList.map(({ local_ip, ...rest }) => rest));
  const liveServers: Record<string, unknown>[] = liveRead ?? [];
  const liveKnown = liveRead !== null;

  // Export platform accounts (identity anchors)
  const platAccounts = !wants("platform_accounts") ? [] : await db
    .select({
      id: platformAccounts.id,
      username: platformAccounts.username,
      email: platformAccounts.email,
      email_verified: platformAccounts.emailVerified,
      created_at: platformAccounts.createdAt,
      updated_at: platformAccounts.updatedAt,
    })
    .from(platformAccounts);

  // Export OAuth links
  const oauthLinks = !wants("oauth_links") ? [] : await db
    .select({
      id: platformOauthLinks.id,
      platform_account_id: platformOauthLinks.platformAccountId,
      provider: platformOauthLinks.provider,
      provider_user_id: platformOauthLinks.providerUserId,
      provider_email: platformOauthLinks.providerEmail,
      created_at: platformOauthLinks.createdAt,
    })
    .from(platformOauthLinks);

  // Export account-login links
  const loginLinks = !wants("login_links") ? [] : await db
    .select({
      id: accountLoginLinks.id,
      platform_account_id: accountLoginLinks.platformAccountId,
      login_account_id: accountLoginLinks.loginAccountId,
      linked_at: accountLoginLinks.linkedAt,
      proven_at: accountLoginLinks.provenAt,
    })
    .from(accountLoginLinks);

  // Export world server admin links
  const wsAdminLinks = !wants("ws_admin_links") ? [] : await db
    .select({
      id: worldServerAdminLinks.id,
      platform_account_id: worldServerAdminLinks.platformAccountId,
      login_server_admin_id: worldServerAdminLinks.loginServerAdminId,
      linked_at: worldServerAdminLinks.linkedAt,
    })
    .from(worldServerAdminLinks);

  // Export platform admins
  const platAdmins = !wants("platform_admins") ? [] : await db
    .select({
      id: platformAdmins.id,
      login_account_id: platformAdmins.loginAccountId,
      role: platformAdmins.role,
      created_at: platformAdmins.createdAt,
    })
    .from(platformAdmins);

  // Content hashes so receivers can skip processing when data is unchanged.
  // The stable hash excludes volatile columns (last_login_date, updated_at, ...)
  // so logins no longer look like data changes. 1.7+ receivers recompute the
  // stable hash themselves; `data_hash` is what 1.5.x/1.6.x receivers compare.
  // For them it is the stable hash plus an hourly bucket, so they still pick up
  // login timestamps hourly instead of re-applying every row every minute.
  //
  // Credential and identity tables go to official nodes only; mesh nodes get
  // servers, profiles and live status (see lib/federation/sync-export.ts).
  // Hashes are computed over what this node is actually sent.
  const { computeStableHash, computeVolatileHash } = await import("@/lib/federation/sync-hash");
  const collections = collectionsForTier(auth.node.nodeTier, {
    accounts, servers, admins, profiles,
    platform_accounts: platAccounts, oauth_links: oauthLinks, login_links: loginLinks,
    ws_admin_links: wsAdminLinks, platform_admins: platAdmins,
  } as Record<string, Array<Record<string, unknown>>>, givesGameLogins);
  const stableHash = computeStableHash(collections);
  const volatileHash = computeVolatileHash(collections);
  const hourBucket = Math.floor(Date.now() / 3_600_000);
  const dataHash = crypto.createHash("sha256").update(`${stableHash}:${hourBucket}`).digest("hex").slice(0, 16);

  // Conditional pull: the puller already has this data, so send only live
  // servers, signed with our node key and bound to its nonce. Any malformed or
  // mismatching condition falls through to the full payload.
  const { parseSyncCondition, isUnchanged, unchangedSignatureMessage } = await import("@/lib/federation/sync-hash");
  const cond = parseSyncCondition(req.nextUrl.searchParams);
  if (cond && isUnchanged(cond, stableHash, volatileHash)) {
    const { signMessage } = await import("@/lib/federation/crypto");
    const payload = {
      node_id: self.id,
      unchanged: true,
      stable_hash: stableHash,
      volatile_hash: volatileHash,
      live_servers: liveServers,
      live_servers_known: liveKnown,
      timestamp: Date.now(),
    };
    const signature = await signMessage(
      self.privateKey,
      unchangedSignatureMessage(cond.nonce, auth.node.publicKey, JSON.stringify(payload))
    );
    return NextResponse.json({ ...payload, signature });
  }

  return NextResponse.json({
    node_id: self.id,
    data_hash: dataHash,
    data_hash_version: 2,
    stable_hash: stableHash,
    volatile_hash: volatileHash,
    accounts: collections.accounts,
    servers: collections.servers,
    admins: collections.admins,
    profiles: collections.profiles,
    platform_accounts: collections.platform_accounts,
    oauth_links: collections.oauth_links,
    login_links: collections.login_links,
    ws_admin_links: collections.ws_admin_links,
    platform_admins: collections.platform_admins,
    // The collections that are this node's whole list, not a part of it. A
    // standby removes a link the master no longer has only when the master
    // says so here; an empty or missing list alone never removes anything.
    // Said only when the links were really sent. "accounts" says the game
    // logins were sent in full, so a standby may report what it kept back.
    complete: givesGameLogins ? ["login_links", "accounts"] : [],
    // Whether this node's world server accounts were sent at all. A node
    // that is not sent them (a mesh node) cannot match world owners, and an
    // empty list alone does not say which of the two it is.
    admins_sent: wants("admins"),
    live_servers: liveServers,
    live_servers_known: liveKnown,
    timestamp: Date.now(),
  });
}

// ── Play Request (master side) ──
async function handlePlayRequest(req: NextRequest) {
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");
  const bodyText = await req.text();
  const auth = await authenticateFederationRequest(req, bodyText);
  if (!auth.node) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  let body: any;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { server_short_name, account_id, account_name, login_key, loginserver_name, client_ip } = body;

  if (!server_short_name || !account_id || !account_name || !login_key) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  const { auditLog } = await import("@/lib/federation/node");
  const sourceLoginserver = loginserver_name || "eqemu";

  // A play_request makes this node's loginserver admit a player to one of its
  // worlds as whatever account the request names, so only official nodes may
  // send one. Mesh nodes list and route, they do not log players in here.
  if (auth.node.nodeTier !== "official") {
    await auditLog(auth.node.id, "play_request_rejected", { reason: "tier", server_short_name, account_id });
    return NextResponse.json({ error: "Only official nodes may send play requests" }, { status: 403 });
  }

  const accountId = Number(account_id);
  if (
    !Number.isInteger(accountId) || accountId <= 0 ||
    typeof server_short_name !== "string" || server_short_name.length > 64 ||
    typeof account_name !== "string" || account_name.length > 30 ||
    typeof login_key !== "string" || login_key.length > 30 ||
    typeof sourceLoginserver !== "string" || sourceLoginserver.length > 64 ||
    (client_ip !== undefined && (typeof client_ip !== "string" || client_ip.length > 45))
  ) {
    return NextResponse.json({ error: "Invalid field values" }, { status: 400 });
  }

  const { rateLimit } = await import("@/lib/rate-limit");
  const rl = await rateLimit(`play_request:${auth.node.id}`, 60, 60_000);
  if (!rl.ok) {
    return NextResponse.json({ error: "Rate limited", retry_after_ms: rl.retryAfterMs }, { status: 429 });
  }

  const { pool } = await import("@/lib/db");

  // The account must exist on this node (federation sync keeps account ids
  // identical across nodes) under the same name and source, so a peer cannot
  // pair an id with a different account's name.
  const [accounts] = await pool.execute(
    `SELECT id, account_password FROM login_accounts WHERE id = ? AND account_name = ? AND source_loginserver = ? LIMIT 1`,
    [accountId, account_name, sourceLoginserver]
  ) as unknown as [Array<{ id: number; account_password: string }>];

  if (accounts.length === 0) {
    await auditLog(auth.node.id, "play_request_rejected", { reason: "unknown_account", server_short_name, account_id: accountId, account_name });
    return NextResponse.json({ error: "Unknown account" }, { status: 403 });
  }

  // A login that has been switched off here enters no world here, whatever
  // the sending node still believes about it.
  const { DISABLED_PASSWORD: disabledMarker } = await import("@/lib/game-login");
  if (accounts[0].account_password === disabledMarker) {
    await auditLog(auth.node.id, "play_request_rejected", { reason: "disabled_account", server_short_name, account_id: accountId, account_name });
    return NextResponse.json({ error: "Account disabled" }, { status: 403 });
  }

  // Find the local server ID by short_name (must be a live connected server, not federated)
  const [rows] = await pool.execute(
    `SELECT id FROM login_world_servers WHERE short_name = ? AND (federation_source_node_id IS NULL OR federation_source_node_id = 0) LIMIT 1`,
    [server_short_name]
  ) as unknown as [Array<{ id: number }>];

  if (rows.length === 0) {
    return NextResponse.json({ error: `Server '${server_short_name}' not found locally` }, { status: 404 });
  }

  const serverId = rows[0].id;
  console.log(`[play_request] Forwarding ClientAuth from node ${auth.node.id} for ${account_name} -> server ${server_short_name} (id=${serverId})`);

  // Call the local loginserver API to send ClientAuth to the world server
  const http = await import("http");
  const apiUrl = process.env.LOGINSERVER_API_URL || "http://loginserver:6000";
  const token = process.env.LOGINSERVER_API_TOKEN || "";

  const lsPayload = JSON.stringify({
    server_id: serverId,
    account_id: accountId,
    account_name,
    login_key,
    loginserver_name: sourceLoginserver,
    client_ip: client_ip || "0.0.0.0",
  });

  const lsResult: { ok: boolean; status: number; body: string } = await new Promise((resolve) => {
    const r = http.request(`${apiUrl}/v1/federation/auth_client`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
      },
    }, (res) => {
      let data = "";
      res.on("data", (chunk: string) => data += chunk);
      res.on("end", () => {
        resolve({ ok: res.statusCode === 200, status: res.statusCode || 500, body: data });
      });
    });
    r.on("error", (err) => resolve({ ok: false, status: 502, body: err.message }));
    r.setTimeout(10000, () => { r.destroy(); resolve({ ok: false, status: 504, body: "Timeout" }); });
    r.write(lsPayload);
    r.end();
  });

  if (lsResult.ok) {
    console.log(`[play_request] ClientAuth sent successfully for ${account_name} -> ${server_short_name}`);
    await auditLog(auth.node.id, "play_request_forwarded", { server_short_name, server_id: serverId, account_id: accountId, account_name, client_ip: client_ip || null });
    return NextResponse.json({ success: true, server_id: serverId });
  } else {
    console.error(`[play_request] Loginserver API returned ${lsResult.status}: ${lsResult.body}`);
    return NextResponse.json(
      { error: "Failed to send ClientAuth to world server" },
      { status: lsResult.status }
    );
  }
}

// ── Remote commands (legacy, opt-in) ──
// remote_upgrade, remote_upgrade_status, remote_restart and force_pull_restart
// let the master execute things on this node through the upgrade agent. They
// are refused unless this node's operator set federation_config
// allow_remote_commands = 'true' (default off). Every request, accepted or
// refused, is written to federation_audit_log.
type GateResult =
  | { ok: true; node: { id: number; name: string; recipientBound: boolean } }
  | { ok: false; response: NextResponse };

const READ_ONLY_REMOTE_COMMANDS = new Set(["remote_upgrade_status"]);

async function gateRemoteCommand(req: NextRequest, command: string, bodyText: string): Promise<GateResult> {
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");
  const { auditLog, remoteCommandsAllowed } = await import("@/lib/federation/node");
  const { getClientIp } = await import("@/lib/client-ip");

  const auth = await authenticateFederationRequest(req, bodyText);
  if (!auth.node) {
    // Unauthenticated requests are logged too, but capped so they cannot be
    // used to flood the audit table.
    const { rateLimit } = await import("@/lib/rate-limit");
    const rl = await rateLimit("remote_command_unauth_audit", 30, 60_000);
    if (rl.ok) {
      await auditLog(0, "remote_command_received", {
        command, accepted: false, reason: auth.error, ip: getClientIp(req),
      });
    }
    return { ok: false, response: NextResponse.json({ error: auth.error }, { status: auth.status }) };
  }

  const base = { command, from: auth.node.name, recipientBound: auth.node.recipientBound };
  if (!auth.node.isMaster) {
    await auditLog(auth.node.id, "remote_command_received", { ...base, accepted: false, reason: "not_master" });
    return { ok: false, response: NextResponse.json({ error: "Only master nodes can send remote commands" }, { status: 403 }) };
  }
  if (!(await remoteCommandsAllowed())) {
    await auditLog(auth.node.id, "remote_command_received", { ...base, accepted: false, reason: "disabled" });
    console.warn(`[federation] refused ${command} from ${auth.node.name}: remote commands disabled on this node`);
    return { ok: false, response: NextResponse.json({ error: "remote commands disabled on this node" }, { status: 403 }) };
  }
  // The dashboard polls remote_upgrade_status every few seconds during an
  // upgrade; it is read-only, so only refusals are written to the audit log.
  if (!READ_ONLY_REMOTE_COMMANDS.has(command)) {
    await auditLog(auth.node.id, "remote_command_received", { ...base, accepted: true });
  }
  return { ok: true, node: auth.node };
}

// ── Remote Upgrade (master triggers image-only upgrade on this node) ──
async function handleRemoteUpgrade(req: NextRequest) {
  const bodyText = await req.text();
  const gate = await gateRemoteCommand(req, "remote_upgrade", bodyText);
  if (!gate.ok) return gate.response;
  const auth = gate;

  console.log(`[federation] remote_upgrade (image-only) from ${auth.node.name}`);

  // Proxy to local upgrade agent — use image_upgrade (no config sync)
  const token = process.env.UPGRADE_AGENT_TOKEN || "";
  try {
    const agentRes = await fetch("http://upgrade-agent:9090/image_upgrade", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const result = await agentRes.json();
    return NextResponse.json(result, { status: agentRes.status });
  } catch (err) {
    return NextResponse.json({ error: "Upgrade agent not reachable" }, { status: 502 });
  }
}

async function handleRemoteUpgradeStatus(req: NextRequest) {
  const gate = await gateRemoteCommand(req, "remote_upgrade_status", "");
  if (!gate.ok) return gate.response;

  const token = process.env.UPGRADE_AGENT_TOKEN || "";
  try {
    const agentRes = await fetch("http://upgrade-agent:9090/upgrade/status", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const result = await agentRes.json();
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: "Upgrade agent not reachable" }, { status: 502 });
  }
}

// ── Notify Check (master asks this node's updater to check for updates) ──
// Records the request only: sets federation_config update_check_requested_at,
// which the local updater sees via GET /api/updater/desired. Executes nothing.
async function handleNotifyCheck(req: NextRequest) {
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");
  const { auditLog, setConfig } = await import("@/lib/federation/node");
  const bodyText = await req.text();
  const auth = await authenticateFederationRequest(req, bodyText);
  if (!auth.node) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  if (!auth.node.isMaster) {
    return NextResponse.json({ error: "Only master nodes can request an update check" }, { status: 403 });
  }
  const { rateLimit } = await import("@/lib/rate-limit");
  const rl = await rateLimit(`notify_check:${auth.node.id}`, 2, 60_000);
  if (!rl.ok) {
    return NextResponse.json({ error: "Rate limited", retry_after_ms: rl.retryAfterMs }, { status: 429 });
  }

  let reason: string | null = null;
  try {
    const body = bodyText ? JSON.parse(bodyText) : {};
    if (typeof body.reason === "string") reason = body.reason.slice(0, 200);
  } catch {}

  const requestedAt = new Date().toISOString();
  await setConfig("update_check_requested_at", requestedAt);
  await auditLog(auth.node.id, "notify_check_received", { from: auth.node.name, reason, recipientBound: auth.node.recipientBound });
  console.log(`[federation] notify_check from ${auth.node.name}${reason ? ` (${reason})` : ""}: recorded, nothing executed`);
  return NextResponse.json({ recorded: true, requested_at: requestedAt });
}

// ── Notify Sync (peer tells us to re-sync now) ──
let pendingNotifySync = false;

async function handleNotifySync(req: NextRequest) {
  const { authenticateFederationRequest } = await import("@/lib/federation/middleware");
  const bodyText = await req.text();
  const auth = await authenticateFederationRequest(req, bodyText);
  if (!auth.node) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  let reason = "unknown";
  try {
    const body = JSON.parse(bodyText);
    reason = body.reason || "unknown";
  } catch {}

  console.log(`[federation] notify_sync from ${auth.node.name}: ${reason}`);

  // Debounce: if a sync is already pending from a recent notification, skip
  if (pendingNotifySync) {
    return NextResponse.json({ queued: false, reason: "sync already pending" });
  }

  // Trigger a sync in the background (don't block the response).
  // Use the internal sync endpoint so the existing lock/guard applies.
  pendingNotifySync = true;
  const port = process.env.PORT || "3000";
  const syncSecret = process.env.FEDERATION_SYNC_SECRET || "";
  setTimeout(async () => {
    try {
      await fetch(`http://localhost:${port}/api/federation/sync`, {
        method: "POST",
        headers: { "x-sync-secret": syncSecret },
      });
    } catch (err) {
      console.error("[federation] notify_sync triggered sync failed:", err);
    } finally {
      pendingNotifySync = false;
    }
  }, 1000); // 1s delay to batch rapid notifications

  return NextResponse.json({ queued: true, reason });
}

// ── Sync ──
async function handleSync(req: NextRequest) {
  const { getSelfNode } = await import("@/lib/federation/node");
  const { runSyncCycle } = await import("@/lib/federation/sync");

  const self = await getSelfNode();
  if (!self) {
    return NextResponse.json({ error: "Federation not initialized" }, { status: 503 });
  }

  const secret = process.env.FEDERATION_SYNC_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "FEDERATION_SYNC_SECRET not configured" }, { status: 500 });
  }
  const provided = req.headers.get("x-sync-secret") || "";
  if (provided.length !== secret.length ||
      !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(secret))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const result = await runSyncCycle();
  return NextResponse.json(result);
}

// ── Remote Restart (master restarts a service on this node) ──
async function handleRemoteRestart(req: NextRequest) {
  const bodyText = await req.text();
  const gate = await gateRemoteCommand(req, "remote_restart", bodyText);
  if (!gate.ok) return gate.response;
  const auth = gate;

  let body: { service?: string } = {};
  try { body = bodyText ? JSON.parse(bodyText) : {}; } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const service = body.service || "loginserver";
  const allowed = ["loginserver", "web", "nginx"];
  if (!allowed.includes(service)) {
    return NextResponse.json({ error: `Service must be one of: ${allowed.join(", ")}` }, { status: 400 });
  }

  console.log(`[federation] remote_restart ${service} from ${auth.node.name}`);

  const token = process.env.UPGRADE_AGENT_TOKEN || "";
  try {
    const agentRes = await fetch(`http://upgrade-agent:9090/restart/${service}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const result = await agentRes.json();
    return NextResponse.json(result, { status: agentRes.status });
  } catch (err) {
    return NextResponse.json({ error: "Upgrade agent not reachable" }, { status: 502 });
  }
}

// ── Force Pull & Restart (master triggers direct image pull + restart on this node) ──
async function handleForcePullRestart(req: NextRequest) {
  const bodyText = await req.text();
  const gate = await gateRemoteCommand(req, "force_pull_restart", bodyText);
  if (!gate.ok) return gate.response;
  const auth = gate;

  let body: { mode?: string } = {};
  try { body = bodyText ? JSON.parse(bodyText) : {}; } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const mode = body.mode === "compose" ? "compose" : "direct";
  console.log(`[federation] force_pull_restart mode=${mode} from ${auth.node.name}`);

  const token = process.env.UPGRADE_AGENT_TOKEN || "";
  try {
    const agentRes = await fetch(`http://upgrade-agent:9090/force_pull_restart?mode=${mode}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const result = await agentRes.json();
    return NextResponse.json(result, { status: agentRes.status });
  } catch (err) {
    return NextResponse.json({ error: "Upgrade agent not reachable" }, { status: 502 });
  }
}

// ── Route dispatcher ──

export async function GET(req: NextRequest, ctx: RouteContext) {
  const { action } = await ctx.params;
  try {
    switch (action) {
      case "heartbeat":
        return await handleHeartbeat(req);
      case "config":
        return await handleConfigGet(req);
      case "changes":
        return await handleChangesGet(req);
      case "sync_data":
        return await handleSyncData(req);
      case "remote_upgrade_status":
        return await handleRemoteUpgradeStatus(req);
      default:
        return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
  } catch (error) {
    console.error(`Federation ${action} GET error:`, error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { action } = await ctx.params;
  try {
    switch (action) {
      case "heartbeat":
        return await handleHeartbeat(req);
      case "changes":
        return await handleChangesPost(req);
      case "register":
        return await handleRegister(req);
      case "sync":
        return await handleSync(req);
      case "password_sync":
        return await handlePasswordSync(req);
      case "play_request":
        return await handlePlayRequest(req);
      case "notify_sync":
        return await handleNotifySync(req);
      case "notify_check":
        return await handleNotifyCheck(req);
      case "remote_upgrade":
        return await handleRemoteUpgrade(req);
      case "remote_restart":
        return await handleRemoteRestart(req);
      case "force_pull_restart":
        return await handleForcePullRestart(req);
      default:
        return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
  } catch (error) {
    console.error(`Federation ${action} POST error:`, error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
