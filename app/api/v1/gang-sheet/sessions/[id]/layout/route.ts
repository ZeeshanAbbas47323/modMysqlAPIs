import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle, ok } from "@/lib/server/api/errors";
import {
  computeLayout,
  computeRequiredHeight,
  computeStats,
  findSheet,
} from "@/lib/server/api/calc";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession, saveState } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import type { NestOptions } from "@/lib/nesting/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

/** Parse nest options, leaving every default to lib/server/api/calc.ts. */
function nestOptions(raw: unknown): Partial<NestOptions> {
  if (raw === undefined || raw === null) return {};
  const o = v.asObject(raw, "options");
  const out: Partial<NestOptions> = {};

  if (o.mode !== undefined) {
    out.mode = v.oneOf(o.mode, "options.mode", [
      "compact",
      "grid",
      "rows",
      "production",
    ] as const);
  }
  if (o.optimization !== undefined) {
    out.optimization = v.oneOf(o.optimization, "options.optimization", [
      "fast",
      "balanced",
      "maximum",
    ] as const);
  }
  if (o.orientation !== undefined) {
    out.orientation = v.oneOf(o.orientation, "options.orientation", [
      "smart",
      "horizontal",
      "vertical",
    ] as const);
  }
  if (o.allowRotation !== undefined) {
    out.allowRotation = v.bool(o.allowRotation, "options.allowRotation", true);
  }
  if (o.allowScale !== undefined) {
    out.allowScale = v.bool(o.allowScale, "options.allowScale", false);
  }
  if (o.spacing !== undefined) out.spacing = v.num(o.spacing, "options.spacing", 0, 12);
  if (o.margin !== undefined) out.margin = v.num(o.margin, "options.margin", 0, 12);
  if (o.minScale !== undefined) {
    out.minScale = v.num(o.minScale, "options.minScale", 0.1, 1);
  }
  return out;
}

// POST /api/v1/gang-sheet/sessions/{id}/layout
//
// Re-run auto-nest. This is the same packing the "Auto-nest" panel triggers:
// the request is handed to runNest() in lib/nesting/engine.ts and the result is
// applied with the store's own transform. No packing logic lives in this route.
//
// Body:
//   sheetId      which sheet to nest (default: every sheet)
//   elementIds   restrict packing to these designs (default: all unlocked)
//   options      NestOptions overrides (mode, spacing, margin, rotation, …)
//   apply        persist the new positions (default true). false = dry run.
//
// Returns the repositioned sheets plus utilisation stats and, when designs did
// not fit, the sheet height that would hold them.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "compute", params.id);
  const session = await requireSession(req, params.id);
  const body = await v.jsonBody(req);

  const options = nestOptions(body.options);
  const apply = v.bool(body.apply, "apply", true);
  const elementIds =
    body.elementIds === undefined
      ? undefined
      : v.asArray(body.elementIds, "elementIds").map((e, i) => v.id(e, `elementIds[${i}]`));

  const targets =
    body.sheetId === undefined
      ? session.state.sheets
      : [findSheet(session.state, v.id(body.sheetId, "sheetId"))];

  const results = targets.map((sh) => {
    const layout = computeLayout(sh, options, elementIds);
    return {
      sheetId: sh.id,
      name: sh.name,
      sheet: layout.sheet,
      stats: layout.stats,
      overflowIds: layout.overflowIds,
      suggestedHeightIn: layout.suggestedHeightIn,
    };
  });

  let revision = session.revision;
  let state = session.state;

  if (apply) {
    const byId = new Map(results.map((r) => [r.sheetId, r.sheet]));
    const updated = await saveState(session, {
      ...session.state,
      sheets: session.state.sheets.map((sh) => byId.get(sh.id) ?? sh),
    });
    revision = updated.revision;
    state = updated.state;
  }

  return ok(
    {
      applied: apply,
      revision,
      results: results.map(({ sheet, ...rest }) => ({
        ...rest,
        elements: sheet.elements,
      })),
      stats: computeStats(state),
    },
    200,
    { ...corsHeaders(req), "X-Session-Revision": String(revision) }
  );
});

// GET /api/v1/gang-sheet/sessions/{id}/layout
//
// Dry-run helper: the smallest legal sheet height that fits each sheet's
// current contents, from requiredSheetHeight() + normalizeHeight().
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "compute", params.id);
  const session = await requireSession(req, params.id);

  return ok(
    {
      sheets: session.state.sheets.map((sh) => ({
        sheetId: sh.id,
        name: sh.name,
        currentHeightIn: sh.config.heightIn,
        requiredHeightIn: computeRequiredHeight(sh),
      })),
    },
    200,
    { ...corsHeaders(req), ...revisionHeader(session) }
  );
});
