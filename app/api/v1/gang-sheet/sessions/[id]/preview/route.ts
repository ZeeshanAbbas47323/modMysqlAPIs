import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle, ok } from "@/lib/server/api/errors";
import {
  computeSessionPricing,
  computeStats,
  computeValidation,
} from "@/lib/server/api/calc";
import { presentSession, revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession } from "@/lib/server/api/sessionStore";
import { formatLengthFt } from "@/lib/sheetStats";
import { formatMoney } from "@/lib/presets";
import { elementAABB } from "@/lib/units";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

// GET /api/v1/gang-sheet/sessions/{id}/preview
//
// Everything a storefront needs to show the shopper what they built, without
// loading the canvas: sheet geometry, each design's bounding box (so a
// lightweight SVG/HTML preview can be drawn), asset thumbnails, live stats,
// price, and validation state.
//
// This is a read model — it renders nothing. Production rasterisation still
// happens in the browser via lib/export/*, which needs a canvas.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);

  const presented = await presentSession(session, { withAssetUrls: true });
  const assetUrls = new Map(presented.assets.map((a) => [a.id, a.url]));

  const stats = computeStats(session.state);
  const pricing = await computeSessionPricing(session.state, session.quantity, session.productId);
  const validation = computeValidation(session.state);

  const sheets = session.state.sheets.map((sh) => ({
    id: sh.id,
    name: sh.name,
    widthIn: sh.config.widthIn,
    heightIn: sh.config.heightIn,
    dpi: sh.config.dpi,
    background: sh.config.background,
    // Pixel dimensions of the production file at the sheet's own DPI.
    outputPx: {
      width: Math.round(sh.config.widthIn * sh.config.dpi),
      height: Math.round(sh.config.heightIn * sh.config.dpi),
    },
    stats: stats.sheets.find((s) => s.id === sh.id) ?? null,
    // Axis-aligned boxes from elementAABB() — the same geometry the canvas and
    // the quality checks use, so a preview drawn from these always agrees.
    placements: sh.elements
      .filter((e) => e.visible)
      .map((e) => {
        const box = elementAABB(e);
        return {
          id: e.id,
          type: e.type,
          name: e.name,
          assetId: e.type === "image" ? e.assetId : null,
          imageUrl: e.type === "image" ? (assetUrls.get(e.assetId) ?? null) : null,
          text: e.type === "text" ? e.text : null,
          rotation: e.rotation,
          opacity: e.opacity,
          locked: e.locked,
          // Centre + size, matching the builder's own coordinate convention.
          x: e.x,
          y: e.y,
          widthIn: e.widthIn,
          heightIn: e.heightIn,
          // Bounding box in inches, top-left origin.
          bounds: {
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
          },
        };
      }),
  }));

  return ok(
    {
      sessionId: session.id,
      status: session.status,
      revision: session.revision,
      name: session.name,
      quantity: session.quantity,
      sheets,
      totals: {
        ...stats.totals,
        printLengthLabel: formatLengthFt(stats.totals.printLengthIn),
      },
      pricing: {
        ...pricing,
        formatted: {
          unitPrice: formatMoney(pricing.unitPrice),
          discountedUnitPrice: formatMoney(pricing.discountedUnitPrice),
          total: formatMoney(pricing.total),
        },
      },
      validation,
      /** True when finalize would be accepted right now. */
      readyForCart: validation.exportable,
    },
    200,
    { ...corsHeaders(req), ...revisionHeader(session) }
  );
});
