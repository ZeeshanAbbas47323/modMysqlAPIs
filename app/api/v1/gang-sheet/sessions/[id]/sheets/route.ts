import { randomBytes } from "node:crypto";
import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { computeStats } from "@/lib/server/api/calc";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession, saveState } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { DEFAULT_SHEET, normalizeHeight, SHEET_WIDTH_IN } from "@/lib/presets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

// GET /api/v1/gang-sheet/sessions/{id}/sheets — sheets with per-sheet stats.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);
  const stats = computeStats(session.state);

  return ok(
    {
      sheets: session.state.sheets.map((sh) => ({
        ...sh,
        stats: stats.sheets.find((s) => s.id === sh.id) ?? null,
      })),
      totals: stats.totals,
    },
    200,
    { ...corsHeaders(req), ...revisionHeader(session) }
  );
});

// POST /api/v1/gang-sheet/sessions/{id}/sheets — add a sheet.
//
// Mirrors the store's addSheet(): the new sheet inherits the current global
// config, width is pinned to the roll, and the height is snapped by
// normalizeHeight() — the same function the UI uses.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const body = await v.jsonBody(req);

  if (session.state.sheets.length >= v.LIMITS.maxSheets) {
    throw new ApiError(
      "unprocessable",
      `A session may hold at most ${v.LIMITS.maxSheets} sheets.`
    );
  }

  // Inherit from the last sheet so global settings (dpi, snapping, grid) carry
  // over exactly as makeSheet(name, get().sheet) does in the store.
  const template =
    session.state.sheets[session.state.sheets.length - 1]?.config ?? DEFAULT_SHEET;

  const heightIn =
    body.heightIn === undefined
      ? template.heightIn
      : normalizeHeight(v.num(body.heightIn, "heightIn", 1, 400));

  const sheet = {
    id: randomBytes(8).toString("hex"),
    name: v.optStr(body.name, "name", v.LIMITS.maxNameLength)
      ?? `Sheet ${session.state.sheets.length + 1}`,
    config: { ...template, widthIn: SHEET_WIDTH_IN, heightIn },
    elements: [],
  };

  const updated = await saveState(
    session,
    { ...session.state, sheets: [...session.state.sheets, sheet] },
    {
      expectedRevision:
        body.expectedRevision === undefined
          ? undefined
          : v.int(body.expectedRevision, "expectedRevision", 0, 1e9),
    }
  );

  return ok({ sheet, revision: updated.revision }, 201, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});
