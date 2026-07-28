import { randomBytes } from "node:crypto";
import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { findSheet } from "@/lib/server/api/calc";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession, saveState } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import type { CanvasElement } from "@/lib/types";
import { elementAABB, findFreePlacement } from "@/lib/units";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string; sheetId: string } };

export const OPTIONS = preflight;

// GET the sheet's elements.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);
  const sheet = findSheet(session.state, params.sheetId);

  return ok({ elements: sheet.elements }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(session),
  });
});

// POST /api/v1/gang-sheet/sessions/{id}/sheets/{sheetId}/elements
//
// Add one or more designs. Two shapes are accepted:
//
//   { assetId, widthIn, heightIn, quantity }   ← place an uploaded image
//   { elements: [ …full CanvasElement… ] }     ← place pre-built elements
//
// The first form mirrors the PlacementModal: N copies of an asset at a given
// physical size. Positions come from findFreePlacement() (lib/units.ts) so
// copies tile into open space instead of stacking — identical to the store's
// addTextCopies()/placement behaviour.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const sheet = findSheet(session.state, params.sheetId);
  const body = await v.jsonBody(req);

  let additions: CanvasElement[];

  if (body.elements !== undefined) {
    additions = v
      .asArray(body.elements, "elements")
      .map((e, i) => v.canvasElement(e, `elements[${i}]`));
  } else {
    const assetId = v.id(body.assetId, "assetId");
    const asset = session.state.assets.find((a) => a.id === assetId);
    if (!asset) {
      throw new ApiError("not_found", `Asset "${assetId}" is not in this session.`);
    }

    // Default to the asset's natural print size at its own DPI — the same
    // starting size addElementFromAsset() derives in the store.
    const srcDpi = asset.dpi ?? 300;
    const widthIn = v.optNum(
      body.widthIn,
      "widthIn",
      asset.naturalWidth / srcDpi,
      0.01,
      400
    );
    const heightIn = v.optNum(
      body.heightIn,
      "heightIn",
      asset.naturalHeight / srcDpi,
      0.01,
      400
    );
    const quantity = v.int(body.quantity ?? 1, "quantity", 1, 500);

    // Treat already-placed designs as occupied so new copies tile beside them.
    const occupied = sheet.elements.map(elementAABB);
    additions = [];
    for (let i = 0; i < quantity; i++) {
      const spot = findFreePlacement(
        sheet.config.widthIn,
        sheet.config.heightIn,
        widthIn,
        heightIn,
        occupied
      );
      const el: CanvasElement = {
        id: randomBytes(8).toString("hex"),
        type: "image",
        assetId,
        name: asset.name,
        x: spot ? spot.x : sheet.config.widthIn / 2,
        y: spot ? spot.y : sheet.config.heightIn / 2,
        widthIn,
        heightIn,
        rotation: 0,
        flipX: false,
        flipY: false,
        opacity: 1,
        locked: false,
        visible: true,
      };
      additions.push(el);
      occupied.push(elementAABB(el));
    }
  }

  if (sheet.elements.length + additions.length > v.LIMITS.maxElementsPerSheet) {
    throw new ApiError(
      "unprocessable",
      `A sheet may hold at most ${v.LIMITS.maxElementsPerSheet} designs.`
    );
  }

  // Element ids must be unique across the whole session — a collision would
  // make PATCH/DELETE ambiguous and silently address the wrong design.
  const takenIds = new Set(
    session.state.sheets.flatMap((sh) => sh.elements.map((e) => e.id))
  );
  for (const el of additions) {
    if (takenIds.has(el.id)) {
      throw new ApiError(
        "conflict",
        `Element id "${el.id}" is already used in this session.`
      );
    }
    takenIds.add(el.id);
  }

  // Every image element must reference an asset this session actually owns.
  const assetIds = new Set(session.state.assets.map((a) => a.id));
  for (const el of additions) {
    if (el.type === "image" && !assetIds.has(el.assetId)) {
      throw new ApiError(
        "unprocessable",
        `Element "${el.id}" references asset "${el.assetId}", which is not in this session.`
      );
    }
  }

  const updated = await saveState(
    session,
    {
      ...session.state,
      sheets: session.state.sheets.map((sh) =>
        sh.id === sheet.id
          ? { ...sh, elements: [...sh.elements, ...additions] }
          : sh
      ),
    },
    {
      expectedRevision:
        body.expectedRevision === undefined
          ? undefined
          : v.int(body.expectedRevision, "expectedRevision", 0, 1e9),
    }
  );

  return ok({ elements: additions, revision: updated.revision }, 201, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});

// DELETE every element on the sheet (clear it). Idempotent.
export const DELETE = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const sheet = findSheet(session.state, params.sheetId);

  const updated = await saveState(session, {
    ...session.state,
    sheets: session.state.sheets.map((sh) =>
      sh.id === sheet.id ? { ...sh, elements: [] } : sh
    ),
  });

  return ok({ ok: true, revision: updated.revision }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});
