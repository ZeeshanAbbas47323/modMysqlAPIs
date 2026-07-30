import { publicOrigin } from "@/lib/server/api/origin";
import { NextResponse } from "next/server";
import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle } from "@/lib/server/api/errors";
import { openApiDocument } from "@/lib/server/api/openapi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const OPTIONS = preflight;

// GET /api/v1/openapi.json — the machine-readable API contract.
// Public: it documents the shape of the API, not any customer data.
export const GET = handle(async (req: Request) => {
  const origin = publicOrigin(req);
  return NextResponse.json(openApiDocument(origin), {
    headers: {
      // Safe to cache briefly; the document only changes on deploy.
      "Cache-Control": "public, max-age=300",
      ...corsHeaders(req),
    },
  });
});
