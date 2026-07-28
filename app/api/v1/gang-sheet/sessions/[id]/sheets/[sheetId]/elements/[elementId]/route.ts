import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { findSheet } from "@/lib/server/api/calc";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession, saveState } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import type { CanvasElement } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string; sheetId: string; elementId: string } };

export const OPTIONS = preflight;

// GET one element.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);
  const sheet = findSheet(session.state, params.sheetId);
  const element = sheet.elements.find((e) => e.id === params.elementId);
  if (!element) throw new ApiError("not_found", "Element not found.");

  return ok({ element }, 200, { ...corsHeaders(req), ...revisionHeader(session) });
});

// PATCH /api/v1/.../elements/{elementId}
//
// Update a design's properties: position (x, y), size (widthIn, heightIn),
// rotation, flip, opacity, lock, visibility, and every text property.
//
// The patch is merged onto the stored element and the result is re-validated in
// full, so a partial update can never produce an element that a full write
// would have rejected. No geometry is recomputed here — the values are the
// caller's, exactly as dragging in the canvas produces them.
export const PATCH = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const sheet = findSheet(session.state, params.sheetId);
  const current = sheet.elements.find((e) => e.id === params.elementId);
  if (!current) throw new ApiError("not_found", "Element not found.");

  const body = await v.jsonBody(req);
  const { expectedRevision, id: _ignoredId, type: _ignoredType, ...patch } = body;

  // Identity and type are immutable: changing either would silently orphan
  // references. Delete and re-add instead.
  const merged = v.canvasElement(
    { ...current, ...patch, id: current.id, type: current.type },
    "element"
  );

  if (merged.type === "image") {
    const assetIds = new Set(session.state.assets.map((a) => a.id));
    if (!assetIds.has(merged.assetId)) {
      throw new ApiError(
        "unprocessable",
        `Asset "${merged.assetId}" is not in this session.`
      );
    }
  }

  const updated = await saveState(
    session,
    {
      ...session.state,
      sheets: session.state.sheets.map((sh) =>
        sh.id !== sheet.id
          ? sh
          : {
              ...sh,
              elements: sh.elements.map((e) =>
                e.id === merged.id ? (merged as CanvasElement) : e
              ),
            }
      ),
    },
    {
      expectedRevision:
        expectedRevision === undefined
          ? undefined
          : v.int(expectedRevision, "expectedRevision", 0, 1e9),
    }
  );

  return ok({ element: merged, revision: updated.revision }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});

// DELETE one element. Idempotent: removing an element that is already gone
// still returns 200, so a retried request never 404s.
export const DELETE = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const sheet = findSheet(session.state, params.sheetId);

  const exists = sheet.elements.some((e) => e.id === params.elementId);
  if (!exists) {
    return ok({ ok: true, revision: session.revision }, 200, {
      ...corsHeaders(req),
      ...revisionHeader(session),
    });
  }

  const updated = await saveState(session, {
    ...session.state,
    sheets: session.state.sheets.map((sh) =>
      sh.id !== sheet.id
        ? sh
        : { ...sh, elements: sh.elements.filter((e) => e.id !== params.elementId) }
    ),
  });

  return ok({ ok: true, revision: updated.revision }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});
