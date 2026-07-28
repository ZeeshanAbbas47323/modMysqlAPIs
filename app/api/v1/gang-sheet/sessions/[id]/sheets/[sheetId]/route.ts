import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { computeStats, findSheet } from "@/lib/server/api/calc";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession, saveState } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { normalizeHeight, SHEET_WIDTH_IN } from "@/lib/presets";
import type { SheetConfig } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string; sheetId: string } };

// Config keys the store treats as global (lib/store.ts GLOBAL_CONFIG_KEYS).
// Patching one of these applies it to EVERY sheet, exactly as setSheet() does —
// only height is per-sheet.
const GLOBAL_CONFIG_KEYS = [
  "dpi",
  "background",
  "showBleed",
  "showSafeZone",
  "snapToGrid",
  "snapToEdges",
  "gridSizeIn",
] as const satisfies readonly (keyof SheetConfig)[];

export const OPTIONS = preflight;

// GET one sheet + its stats.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);
  const sheet = findSheet(session.state, params.sheetId);
  const stats = computeStats(session.state).sheets.find((s) => s.id === sheet.id);

  return ok({ sheet, stats: stats ?? null }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(session),
  });
});

// PATCH /api/v1/gang-sheet/sessions/{id}/sheets/{sheetId}
//
// Rename a sheet and/or change its configuration. Height is snapped by
// normalizeHeight(); global keys propagate to every sheet — both behaviours are
// the store's, reused rather than re-decided here.
export const PATCH = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const target = findSheet(session.state, params.sheetId);
  const body = await v.jsonBody(req);

  const configPatch = body.config === undefined ? {} : v.asObject(body.config, "config");

  // Split the patch the way setSheet() does: global keys hit every sheet,
  // heightIn hits only the addressed one.
  const globalPatch: Partial<SheetConfig> = {};
  for (const key of GLOBAL_CONFIG_KEYS) {
    if (configPatch[key] !== undefined) {
      // Re-validate through sheetConfig by merging onto the current config, so
      // each field goes through the same checks as a full config write.
      const merged = v.sheetConfig(
        { ...target.config, [key]: configPatch[key] },
        "config"
      );
      (globalPatch as Record<string, unknown>)[key] = merged[key];
    }
  }

  const newHeight =
    configPatch.heightIn === undefined
      ? undefined
      : normalizeHeight(v.num(configPatch.heightIn, "config.heightIn", 1, 400));

  const name = v.optStr(body.name, "name", v.LIMITS.maxNameLength);

  const sheets = session.state.sheets.map((sh) => {
    const config: SheetConfig = {
      ...sh.config,
      ...globalPatch,
      widthIn: SHEET_WIDTH_IN,
    };
    if (sh.id === target.id && newHeight !== undefined) config.heightIn = newHeight;
    return {
      ...sh,
      config,
      ...(sh.id === target.id && name !== undefined ? { name: name.trim() || sh.name } : {}),
    };
  });

  const updated = await saveState(
    session,
    { ...session.state, sheets },
    {
      expectedRevision:
        body.expectedRevision === undefined
          ? undefined
          : v.int(body.expectedRevision, "expectedRevision", 0, 1e9),
    }
  );

  return ok(
    { sheet: findSheet(updated.state, target.id), revision: updated.revision },
    200,
    { ...corsHeaders(req), ...revisionHeader(updated) }
  );
});

// DELETE a sheet. A session must always keep at least one sheet — the same
// invariant the store enforces in deleteSheet().
export const DELETE = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  findSheet(session.state, params.sheetId); // 404 if absent

  if (session.state.sheets.length <= 1) {
    throw new ApiError(
      "unprocessable",
      "A gang sheet session must keep at least one sheet. Clear its designs instead of deleting it."
    );
  }

  const updated = await saveState(session, {
    ...session.state,
    sheets: session.state.sheets.filter((sh) => sh.id !== params.sheetId),
  });

  return ok({ ok: true, revision: updated.revision }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});
