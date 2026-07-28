import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle, ok } from "@/lib/server/api/errors";
import { computeValidation } from "@/lib/server/api/calc";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession } from "@/lib/server/api/sessionStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

// GET|POST /api/v1/gang-sheet/sessions/{id}/validate
//
// Pre-flight checks for the whole session: empty sheets, missing source images,
// designs below the DPI floor, overlaps, and artwork past the sheet edge.
//
// Every check is runQualityChecks() from lib/export/quality.ts — the same
// function the Quality Check dialog and the Export modal call. Results are
// de-duplicated by code across sheets exactly as the UI does it.
//
// `exportable` is true when no error-severity issue is present. Warnings never
// block: the shopper acknowledges them, matching today's behaviour.
//
// Read-only and side-effect free. Exposed as both GET and POST so callers can
// use whichever fits; the response is identical.
const run = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);

  return ok(computeValidation(session.state), 200, {
    ...corsHeaders(req),
    ...revisionHeader(session),
  });
});

export const GET = run;
export const POST = run;
