import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { db } from "@/lib/db";
import { worldServerAdminLinks } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import sharp from "sharp";
import { appendChangelog } from "@/lib/federation/changelog";
import { PROFILE_CHANGED_MESSAGE, ProfileHeldByOther, ProfileKeptElsewhere, ProfileNotAsShown, readExpectedProfileId, writeProfileForAdmin } from "@/lib/server-profile-store";
import { profileKeptElsewhereMessage } from "@/lib/world-origin";
import { writeFile, mkdir, readdir, unlink } from "fs/promises";
import { rateLimit } from "@/lib/rate-limit";
import path from "path";

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
const BANNER_MAX_WIDTH = 1200;
const BANNER_MAX_HEIGHT = 400;
const UPLOAD_DIR = path.join(process.cwd(), "public", "uploads", "banners");
/** Uploads per world server account, and per website account, in UPLOAD_WINDOW_MS. */
const UPLOADS_PER_WINDOW = 10;
const UPLOAD_WINDOW_MS = 60 * 60 * 1000;
/** A banner file younger than this is never removed as unused. */
const RECENT_UPLOAD_MS = 10 * 60 * 1000;
/** Largest decoded image sharp is asked to read (pixels). */
const MAX_INPUT_PIXELS = 40_000_000;

/**
 * Remove this account's earlier banner files that no profile names any more,
 * keeping `keep` and any file written in the last RECENT_UPLOAD_MS. Only files named banner-<adminId>-<number>.webp are
 * touched. A file that cannot be removed is left and logged; the upload
 * itself has already succeeded.
 */
async function removeOldBanners(adminId: number, keep: string): Promise<void> {
  let names: string[];
  let inUse: Set<string>;
  try {
    names = await readdir(UPLOAD_DIR);
    const { pool } = await import("@/lib/db");
    const [rows] = await pool.execute(
      `SELECT banner_image_url FROM server_profiles WHERE banner_image_url LIKE ?`,
      [`%/uploads/banners/banner-${adminId}-%`]
    ) as unknown as [Array<{ banner_image_url: string | null }>];
    inUse = new Set(rows.map((r) => path.basename(String(r.banner_image_url || ""))));
  } catch (err) {
    console.warn(`[banner] old banners of world server account ${adminId} not checked:`, err);
    return;
  }
  const mine = new RegExp(`^banner-${adminId}-(\\d+)\\.webp$`);
  const settled = Date.now() - RECENT_UPLOAD_MS;
  for (const name of names) {
    const m = mine.exec(name);
    if (name === keep || inUse.has(name) || !m) continue;
    // A file written in the last few minutes may belong to an upload that
    // has not saved its row yet (two uploads at once); the next upload
    // after that removes it.
    if (Number(m[1]) > settled) continue;
    try {
      await unlink(path.join(UPLOAD_DIR, name));
    } catch (err) {
      console.warn(`[banner] could not remove old banner ${name}:`, err);
    }
  }
}

async function verifyOwnership(adminId: number, platformAccountId: number) {
  const links = await db
    .select()
    .from(worldServerAdminLinks)
    .where(
      and(
        eq(worldServerAdminLinks.loginServerAdminId, adminId),
        eq(worldServerAdminLinks.platformAccountId, platformAccountId)
      )
    );
  return links.length > 0 ? links[0] : null;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn || !session.accountId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { id } = await params;
    const adminId = parseInt(id, 10);
    if (isNaN(adminId)) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    }

    const link = await verifyOwnership(adminId, session.accountId);
    if (!link) {
      return NextResponse.json({ error: "Not authorized" }, { status: 403 });
    }

    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > MAX_FILE_SIZE + 64 * 1024) {
      return NextResponse.json({ error: "File too large (max 5MB)" }, { status: 400 });
    }
    for (const key of [`banner:admin:${adminId}`, `banner:account:${session.accountId}`]) {
      const rl = await rateLimit(key, UPLOADS_PER_WINDOW, UPLOAD_WINDOW_MS);
      if (!rl.ok) {
        return NextResponse.json(
          { error: "Too many banner uploads. Try again in a while." },
          { status: 429, headers: { "Retry-After": String(Math.ceil(rl.retryAfterMs / 1000)) } }
        );
      }
    }

    const formData = await request.formData();
    const file = formData.get("banner") as File | null;
    const expectedField = formData.get("expectedProfileId");
    const expected = readExpectedProfileId(expectedField === null ? undefined : String(expectedField));
    // A page that does not say which profile it showed (an older page left
    // open through an upgrade) is asked to reload.
    if (expected === undefined) {
      return NextResponse.json({ error: PROFILE_CHANGED_MESSAGE, code: "profile_changed" }, { status: 409 });
    }
    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json({ error: "File too large (max 5MB)" }, { status: 400 });
    }

    const allowedTypes = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (!allowedTypes.includes(file.type)) {
      return NextResponse.json({ error: "Invalid file type. Use JPEG, PNG, WebP, or GIF." }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());

    // Resize to banner dimensions, convert to webp for efficiency
    let resized: Buffer;
    try {
      resized = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS })
        .resize(BANNER_MAX_WIDTH, BANNER_MAX_HEIGHT, {
          fit: "cover",
          position: "center",
        })
        .webp({ quality: 85 })
        .toBuffer();
    } catch (err) {
      console.error(`[banner] Image processing failed for admin ${adminId}:`, err);
      return NextResponse.json({ error: "Failed to process image — file may be corrupted or unsupported" }, { status: 400 });
    }

    // Save to disk first, under a new name; the profile names it only once
    // the row has been found, checked and written in one transaction
    // (writeProfileForAdmin). A refused or failed write removes the file.
    try {
      await mkdir(UPLOAD_DIR, { recursive: true });
    } catch (err) {
      console.error(`[banner] Failed to create upload dir ${UPLOAD_DIR}:`, err);
      return NextResponse.json({ error: "Server storage error — unable to create upload directory" }, { status: 500 });
    }
    const filename = `banner-${adminId}-${Date.now()}.webp`;
    const filepath = path.join(UPLOAD_DIR, filename);
    try {
      await writeFile(filepath, resized);
    } catch (err) {
      console.error(`[banner] Failed to write file ${filepath}:`, err);
      return NextResponse.json({ error: "Server storage error — unable to save file" }, { status: 500 });
    }

    const bannerUrl = `/uploads/banners/${filename}`;

    // The profile row of this world server account, made when there is none
    // (server-profile-store.ts). The banner goes to the profile the page
    // showed, or nowhere: a sync that moved the row to another world or
    // account in between, or a world registered on another node, is a 409.
    let row;
    try {
      row = await writeProfileForAdmin(adminId, expected, { banner_image_url: bannerUrl });
    } catch (err) {
      await unlink(filepath).catch(() => {});
      if (err instanceof ProfileNotAsShown) {
        return NextResponse.json({ error: PROFILE_CHANGED_MESSAGE, code: "profile_changed" }, { status: 409 });
      }
      if (err instanceof ProfileKeptElsewhere) {
        return NextResponse.json({ error: profileKeptElsewhereMessage(err.world), code: "profile_elsewhere" }, { status: 409 });
      }
      if (!(err instanceof ProfileHeldByOther)) throw err;
      console.warn(`[banner] world server account ${adminId}: ${err.message}`);
      return NextResponse.json(
        { error: "This world's profile is kept under a different world server account, so it was not changed. Ask an admin to look at it." },
        { status: 409 }
      );
    }

    await appendChangelog("server_profiles", row.id, row.created ? "insert" : "update", {
      id: row.id,
      ...(row.created ? { world_server_id: row.worldServerId ?? 0, login_server_admin_id: adminId } : {}),
      banner_image_url: bannerUrl,
    });

    // Only the banner the profile now names is kept.
    await removeOldBanners(adminId, filename);

    // The page keeps its draft when this upload made the profile it shows.
    return NextResponse.json({ bannerUrl, profileId: row.id });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[banner] Unexpected error:`, error);
    return NextResponse.json({ error: `Upload failed: ${msg}` }, { status: 500 });
  }
}
