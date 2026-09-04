import type { RowDataPacket } from "mysql2/promise";
import { getPool, isDbConfigured } from "@/lib/server/db";
import { isStorageConfigured } from "@/lib/server/storage";
import { json } from "@/lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Deploy self-test: run after deploying to confirm MySQL + storage wiring.
//   GET /api/health/db  ->  { db: true, storageConfigured: true }
export async function GET(): Promise<Response> {
  const out: Record<string, unknown> = {
    dbConfigured: isDbConfigured(),
    storageConfigured: isStorageConfigured(),
    // Legacy field name — existing deploy checks still read `s3Configured`.
    s3Configured: isStorageConfigured(),
  };
  if (!isDbConfigured()) return json({ ...out, db: false, error: "DB env not set" }, 503);
  try {
    const [rows] = await getPool().query<RowDataPacket[]>("select 1 as ok");
    return json({ ...out, db: rows[0]?.ok === 1 });
  } catch (err) {
    return json(
      { ...out, db: false, error: err instanceof Error ? err.message : String(err) },
      500
    );
  }
}
