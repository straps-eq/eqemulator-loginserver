import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/admin-auth";
import { db } from "@/lib/db";
import { loginAccounts } from "@/db/schema";
import { eq } from "drizzle-orm";
import { OWN_ID_START } from "@/lib/game-login";
import { isPrimaryNode } from "@/lib/game-login-store";

export const dynamic = "force-dynamic";

/** One request imports at most this many lines, from at most this many bytes. */
const MAX_ROWS = 5000;
const MAX_BYTES = 512 * 1024;

interface ParsedRow {
  lsaccountId: number;
  name: string;
}

export async function POST(request: NextRequest) {
  try {
    // Game logins are added by an admin, on the node that owns them.
    if (!(await requireRole("admin"))) {
      return NextResponse.json({ error: "Only admins can import game logins." }, { status: 403 });
    }
    if (!(await isPrimaryNode())) {
      return NextResponse.json(
        { error: "Game logins are imported on the federation master. This node receives them from it." },
        { status: 409 }
      );
    }

    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > MAX_BYTES) {
      return NextResponse.json({ error: `Too much at once: send at most ${MAX_BYTES / 1024} KB per import.` }, { status: 413 });
    }
    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) {
      return NextResponse.json({ error: `Too much at once: send at most ${MAX_BYTES / 1024} KB per import.` }, { status: 413 });
    }
    let data: unknown;
    try {
      data = (JSON.parse(raw) as { data?: unknown }).data;
    } catch {
      return NextResponse.json({ error: "No data provided" }, { status: 400 });
    }
    if (!data || typeof data !== "string") {
      return NextResponse.json({ error: "No data provided" }, { status: 400 });
    }

    // Parse TSV/CSV: expect lines with lsaccount_id and name
    const lines = data.trim().split("\n");
    const rows: ParsedRow[] = [];
    const errors: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      // Skip header row
      if (line.toLowerCase().includes("lsaccount_id") || line.toLowerCase().startsWith("id\t")) {
        continue;
      }

      // Split by tab or comma
      const parts = line.split(/[\t,]+/).map((s) => s.trim().replace(/^"|"$/g, ""));
      if (parts.length < 2) {
        errors.push(`Line ${i + 1}: expected at least 2 columns`);
        continue;
      }

      const lsaccountId = parseInt(parts[0], 10);
      const name = parts[1];

      if (!lsaccountId || lsaccountId <= 0) {
        errors.push(`Line ${i + 1}: invalid lsaccount_id "${parts[0]}"`);
        continue;
      }
      // Numbers from OWN_ID_START up are this login server's own (eqdev) logins.
      if (lsaccountId >= OWN_ID_START) {
        errors.push(`Line ${i + 1}: lsaccount_id ${lsaccountId} is in the range kept for this login server's own logins`);
        continue;
      }
      if (!name || name.length > 50) {
        errors.push(`Line ${i + 1}: invalid or missing name`);
        continue;
      }

      rows.push({ lsaccountId, name });
      if (rows.length > MAX_ROWS) {
        return NextResponse.json({ error: `Too many lines: import at most ${MAX_ROWS} at a time.` }, { status: 413 });
      }
    }

    if (rows.length === 0) {
      return NextResponse.json(
        { error: "No valid rows found", errors },
        { status: 400 }
      );
    }

    // Deduplicate by lsaccount_id (keep first occurrence)
    const seen = new Set<number>();
    const unique: ParsedRow[] = [];
    for (const row of rows) {
      if (!seen.has(row.lsaccountId)) {
        seen.add(row.lsaccountId);
        unique.push(row);
      }
    }

    // Insert accounts that don't already exist
    let imported = 0;
    let skipped = 0;

    for (const row of unique) {
      const existing = await db
        .select({ id: loginAccounts.id })
        .from(loginAccounts)
        .where(eq(loginAccounts.id, row.lsaccountId))
        .limit(1);

      if (existing.length > 0) {
        skipped++;
        continue;
      }

      try {
        await db.insert(loginAccounts).values({
          id: row.lsaccountId,
          accountName: row.name,
          accountPassword: "",
          accountEmail: "",
          sourceLoginserver: "eqemu",
          lastIpAddress: "",
          lastLoginDate: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        imported++;
      } catch {
        skipped++;
      }
    }

    return NextResponse.json({
      success: true,
      imported,
      skipped,
      total: unique.length,
      parseErrors: errors.length > 0 ? errors.slice(0, 10) : undefined,
    });
  } catch (error) {
    console.error("Import accounts error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
