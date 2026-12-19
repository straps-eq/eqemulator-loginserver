import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { sql } from "drizzle-orm";

export const dynamic = "force-dynamic";

/**
 * Readiness for deploy.sh and the upgrade agent: every column, table, type
 * and grant this version needs. Answers 503 when anything is missing, so a
 * check that only looks at the HTTP status sees it too.
 * `?live=1` only says the process answers (the agent's liveness probe).
 */
export async function GET(request: Request) {
  if (new URL(request.url).searchParams.get("live") === "1") {
    return NextResponse.json({ status: "live" });
  }
  const issues: string[] = [];
  const passed: string[] = [];

  try {
    // Check required columns exist
    const cols = [
      { table: "login_world_servers", column: "federation_source_node_id" },
      { table: "login_server_admins", column: "federation_source_node_id" },
      { table: "server_profiles", column: "display_tier" },
      { table: "server_profiles", column: "show_player_count" },
      // Migration 016
      { table: "login_accounts", column: "password_managed" },
      // Migration 017
      { table: "account_login_links", column: "proven_at" },
      { table: "account_login_links", column: "received_from_node_id" },
      { table: "login_accounts", column: "credential_rev" },
      // Migration 018
      { table: "federation_nodes", column: "credential_max_rev" },
      { table: "federation_nodes", column: "credentials_held_back" },
      { table: "federation_nodes", column: "own_login_id_max" },
      { table: "world_server_origins", column: "world_server_id" },
      { table: "world_server_origins", column: "origin_node_id" },
      { table: "world_server_origins", column: "recorded_at" },
      // Migration 019
      { table: "server_profiles", column: "orphaned_world_server_id" },
      // Migration 016: the columns the invite and access queries use
      ...["id", "code", "note", "max_uses", "used_count", "expires_at", "revoked_at", "created_by", "created_at"]
        .map((column) => ({ table: "game_login_invites", column })),
      ...["platform_account_id", "invite_id", "granted_by", "granted_at"]
        .map((column) => ({ table: "game_login_access", column })),
    ];
    for (const { table, column } of cols) {
      const [rows]: any = await db.execute(sql.raw(
        `SELECT COUNT(*) as cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='${table}' AND COLUMN_NAME='${column}'`
      ));
      const cnt = Number(Array.isArray(rows) ? rows[0]?.cnt : rows?.cnt ?? 0);
      if (cnt === 0) {
        issues.push(`Missing column: ${table}.${column}`);
      } else {
        passed.push(`${table}.${column}`);
      }
    }

    // Check required tables
    const requiredTables = [
      "platform_accounts", "platform_config", "server_profiles",
      "federation_nodes", "federation_config", "world_server_origins",
      "game_login_invites", "game_login_access",
    ];
    const [tableRows]: any = await db.execute(sql.raw(
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()`
    ));
    const existing = new Set((Array.isArray(tableRows) ? tableRows : []).map((r: any) => r.TABLE_NAME));
    for (const t of requiredTables) {
      if (!existing.has(t)) {
        issues.push(`Missing table: ${t}`);
      } else {
        passed.push(`table:${t}`);
      }
    }

    // Column types: providers added in 016, and profiles that wait for a
    // world (017) have no world id.
    const typeChecks = [
      {
        name: "platform_oauth_links.provider has microsoft and yahoo",
        query: `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='platform_oauth_links' AND COLUMN_NAME='provider' AND COLUMN_TYPE LIKE '%microsoft%' AND COLUMN_TYPE LIKE '%yahoo%'`,
      },
      {
        name: "server_profiles.world_server_id accepts NULL",
        query: `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='server_profiles' AND COLUMN_NAME='world_server_id' AND IS_NULLABLE='YES'`,
      },
      // Keys the code relies on (one origin per world, one access row per
      // account, invite codes unique, one profile per world for the sync's
      // profile upsert).
      ...[
        ["world_server_origins", "world_server_id"],
        ["server_profiles", "world_server_id"],
        ["game_login_access", "platform_account_id"],
        ["game_login_invites", "code"],
      ].map(([table, column]) => ({
        name: `unique key on ${table}.${column}`,
        query: `SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS s
                 WHERE s.TABLE_SCHEMA=DATABASE() AND s.TABLE_NAME='${table}' AND s.COLUMN_NAME='${column}' AND s.NON_UNIQUE=0
                   AND NOT EXISTS (SELECT 1 FROM information_schema.STATISTICS o
                                    WHERE o.TABLE_SCHEMA=s.TABLE_SCHEMA AND o.TABLE_NAME=s.TABLE_NAME AND o.INDEX_NAME=s.INDEX_NAME AND o.COLUMN_NAME<>s.COLUMN_NAME)`,
      })),
    ];
    for (const { name, query } of typeChecks) {
      const [rows]: any = await db.execute(sql.raw(query));
      const cnt = Number(Array.isArray(rows) ? rows[0]?.cnt : rows?.cnt ?? 0);
      if (cnt === 0) issues.push(`Not ready: ${name}`);
      else passed.push(name);
    }

    // Write grants. Each statement changes no row.
    const grantChecks = [
      // login_accounts: an admin deletes a game login; login_server_admins: an
      // operator deletes a world server account, and the sync removes copies.
      ...["login_accounts", "login_server_admins"].map((t) => ({
        what: `DELETE on ${t}`, query: `DELETE FROM \`${t}\` WHERE 1=0`,
      })),
      ...["world_server_origins", "game_login_invites", "game_login_access"].map((t) => ({
        what: `INSERT on ${t}`, query: `INSERT INTO \`${t}\` SELECT * FROM \`${t}\` WHERE 1=0`,
      })),
      // Redeeming an invite counts it, and an admin revokes one.
      { what: "UPDATE on game_login_invites", query: "UPDATE `game_login_invites` SET used_count = used_count, revoked_at = revoked_at, created_by = created_by WHERE 1=0" },
      // Moving a website account off a master's id rewrites these (sync.ts, relocatePlatformAccount).
      { what: "UPDATE on game_login_access", query: "UPDATE `game_login_access` SET platform_account_id = platform_account_id, granted_by = granted_by WHERE 1=0" },
    ];
    for (const { what, query } of grantChecks) {
      try {
        await db.execute(sql.raw(query));
        passed.push(`grant:${what}`);
      } catch (e: any) {
        if (e?.message?.includes("command denied")) {
          issues.push(`Missing grant: ${what}`);
        } else if (existing.has(what.split(" on ")[1])) {
          issues.push(`Grant check failed: ${what}: ${e?.message || e}`);
        }
      }
    }

    return NextResponse.json({
      status: issues.length === 0 ? "ok" : "issues",
      passed: passed.length,
      issues,
    }, { status: issues.length === 0 ? 200 : 503 });
  } catch (e) {
    return NextResponse.json({
      status: "error",
      error: e instanceof Error ? e.message : String(e),
      issues,
    }, { status: 500 });
  }
}
