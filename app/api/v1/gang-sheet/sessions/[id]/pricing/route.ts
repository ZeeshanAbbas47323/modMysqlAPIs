import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle, ok } from "@/lib/server/api/errors";
import { computeSessionPricing, computeStats, type PricingResult } from "@/lib/server/api/calc";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession, saveMeta } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { formatMoney } from "@/lib/presets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

function payload(
  pricing: PricingResult,
  stats: ReturnType<typeof computeStats>
) {
  return {
    pricing: {
      ...pricing,
      formatted: {
        unitPrice: formatMoney(pricing.unitPrice),
        discountedUnitPrice: formatMoney(pricing.discountedUnitPrice),
        total: formatMoney(pricing.total),
      },
    },
    stats,
  };
}

// GET /api/v1/gang-sheet/sessions/{id}/pricing
//
// Price the session as it stands, at the stored quantity. Pure read — safe to
// call on every keystroke. Every figure comes from calculatePrice()
// (lib/presets.ts); see lib/server/api/calc.ts for how multi-sheet sessions are
// summed.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);

  const qtyParam = new URL(req.url).searchParams.get("quantity");
  const quantity = qtyParam
    ? v.int(qtyParam, "quantity", 1, v.LIMITS.maxQuantity)
    : session.quantity;

  return ok(
    payload(
      await computeSessionPricing(session.state, quantity, session.productId),
      computeStats(session.state)
    ),
    200,
    { ...corsHeaders(req), ...revisionHeader(session) }
  );
});

// POST /api/v1/gang-sheet/sessions/{id}/pricing
//
// Set the quantity and return the recalculated price. Idempotent: posting the
// same quantity twice leaves the same stored value (though each write bumps the
// revision, as every state write does).
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const body = await v.jsonBody(req);

  const quantity = v.int(body.quantity, "quantity", 1, v.LIMITS.maxQuantity);
  const updated = await saveMeta(session, { quantity });

  return ok(
    {
      ...payload(
        await computeSessionPricing(updated.state, updated.quantity, updated.productId),
        computeStats(updated.state)
      ),
      revision: updated.revision,
    },
    200,
    { ...corsHeaders(req), ...revisionHeader(updated) }
  );
});
