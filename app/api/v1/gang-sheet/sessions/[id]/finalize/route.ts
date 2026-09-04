import { publicOrigin } from "@/lib/server/api/origin";
import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { computeSessionPricing, computeStats, computeValidation } from "@/lib/server/api/calc";
import { isHandoffConfigured, signCartPayload } from "@/lib/server/api/handoff";
import { rateLimit } from "@/lib/server/api/rateLimit";
import {
  assertMutable,
  markFinalized,
  requireSession,
  type GangSheetSession,
} from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { getDb } from "@/lib/server/db";
import {
  exportHistory,
  gangSheetCartItems,
  type GangSheetCartItemRow,
} from "@/lib/server/schema";
import { listPrefix, presignGet } from "@/lib/server/storage";
import { formatLengthFt } from "@/lib/sheetStats";
import { SHEET_WIDTH_IN } from "@/lib/presets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

interface Artifact {
  name: string;
  s3Key: string;
  format: "png" | "pdf";
  sizeBytes: number;
}

const hashToken = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Build the response body for a cart item row (fresh download URLs each time).
 *
 * `editToken` is only passed on the response that MINTS it — the raw value is
 * never stored, so a later read of the same order cannot produce it again.
 */
async function cartPayload(row: GangSheetCartItemRow, editToken?: string, origin?: string) {
  const artifacts = (row.artifacts as Artifact[]) ?? [];
  const issuedAt = new Date(row.createdAt).getTime();

  const signature = isHandoffConfigured()
    ? signCartPayload({
        orderId: row.orderId,
        sessionId: row.sessionId,
        quantity: row.quantity,
        unitPriceCents: row.unitPriceCents,
        totalPriceCents: row.totalPriceCents,
        currency: row.currency,
        issuedAt,
      })
    : null;

  return {
    orderId: row.orderId,
    sessionId: row.sessionId,
    // A stable SKU the storefront can map to its own product record.
    sku: "DTF-GANG-SHEET",
    name: row.name,
    quantity: row.quantity,
    currency: row.currency,
    unitPriceCents: row.unitPriceCents,
    totalPriceCents: row.totalPriceCents,
    unitPrice: row.unitPriceCents / 100,
    totalPrice: row.totalPriceCents / 100,
    priceBreakdown: row.priceBreakdown,
    metrics: row.metrics,
    externalCustomerId: row.externalCustomerId,
    externalCartId: row.externalCartId,
    artifacts: await Promise.all(
      artifacts.map(async (a) => ({
        name: a.name,
        format: a.format,
        sizeBytes: a.sizeBytes,
        // Short-TTL link; the storefront should re-fetch rather than store it.
        url: await presignGet(a.s3Key).catch(() => null),
      }))
    ),
    createdAt: new Date(row.createdAt).toISOString(),
    /** How many times the shopper has revised this order. 1 = never edited. */
    revision: row.revision,
    /**
     * Where to send the shopper to change this gang sheet.
     *
     * Present only on the finalize response that created the order — the token
     * is stored hashed, so it cannot be re-issued later. Persist this URL with
     * your cart line if you want an "Edit" button.
     */
    editUrl:
      editToken && origin
        ? `${origin}/edit/${encodeURIComponent(row.orderId)}?t=${encodeURIComponent(editToken)}`
        : null,
    // HMAC over (orderId, sessionId, quantity, prices, currency, issuedAt) —
    // lets the storefront trust the price without a server round trip.
    // See docs/API-gang-sheet.md for the exact canonical string.
    verification: signature
      ? { algorithm: "HMAC-SHA256", issuedAt, signature }
      : null,
  };
}

/** Mirror the finalized order into the existing export history, when owned. */
async function recordExportHistory(
  session: GangSheetSession,
  orderId: string,
  name: string,
  artifacts: Artifact[],
  prefix: string
): Promise<void> {
  if (!session.userId) return; // anonymous build — nothing to attach it to

  try {
    await getDb()
      .insert(exportHistory)
      .values({
        id: crypto.randomUUID(),
        userId: session.userId,
        orderId,
        name: name.slice(0, 255),
        format: artifacts.some((a) => a.format === "pdf") ? "pdf" : "png",
        dpi: session.state.sheets[0]?.config.dpi ?? 300,
        includeBackground: false,
        cropMarks: false,
        includeBleed: false,
        heights: session.state.sheets.map((sh) => sh.config.heightIn),
        itemCount: session.state.sheets.reduce(
          (n, sh) => n + sh.elements.filter((e) => e.visible).length,
          0
        ),
        sheetCount: session.state.sheets.length,
        storagePrefix: prefix,
        snapshot: session.state.sheets.map((sh) => ({
          heightIn: sh.config.heightIn,
          background: sh.config.background,
          dpi: sh.config.dpi,
          elements: sh.elements,
        })),
      });
  } catch (err) {
    // History is a convenience, not part of the purchase. Never fail the cart.
    console.error("[api/v1] export history insert failed:", err);
  }
}

// POST /api/v1/gang-sheet/sessions/{id}/finalize
//
// Turns a finished build into a cart item. This is what "Add to Cart" calls.
//
// Body:
//   orderId         GS-YYYYMMDD-XXXX, the same id used for the artifact prefix
//   name            line-item name (required — matches today's export rule)
//   quantity        copies (defaults to the session's stored quantity)
//   artifacts       [{ name, s3Key, format, sizeBytes }] already uploaded
//   agreedToTerms   must be true — the same rights acknowledgement the
//                   Quality Check dialog requires before export
//
// The server re-runs validation and re-computes the price from stored state:
// nothing about the money is taken from the request body, so a tampered client
// cannot discount its own order.
//
// IDEMPOTENT on orderId. Replaying the call returns the existing cart item with
// 200 instead of creating a second one — so a lost response or a double-click
// never produces a duplicate line.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "finalize", params.id);
  const session = await requireSession(req, params.id);
  const body = await v.jsonBody(req);

  const orderId = v.str(body.orderId, "orderId", 64);
  if (!/^GS-\d{8}-[0-9A-HJKMNP-TV-Z]{4}$/.test(orderId)) {
    throw new ApiError("bad_request", "`orderId` must look like GS-YYYYMMDD-XXXX.");
  }

  // ---- Idempotency: has this order already been placed? --------------------
  const existing = await getDb()
    .select()
    .from(gangSheetCartItems)
    .where(eq(gangSheetCartItems.orderId, orderId))
    .limit(1);

  if (existing[0]) {
    if (existing[0].sessionId !== session.id) {
      throw new ApiError("conflict", "That order id belongs to another session.");
    }

    // Two very different reasons for the order to already exist:
    //
    //  - the session is `reopened` — the shopper followed editUrl, changed the
    //    sheet, and is re-submitting. Rebuild the order in place.
    //  - anything else — a double-click or a retried request. Return the
    //    existing order untouched, which is what makes finalize idempotent.
    if (session.status !== "reopened") {
      return ok(
        { cartItem: await cartPayload(existing[0]), created: false },
        200,
        corsHeaders(req)
      );
    }
    // Falls through to the re-finalize path below.
  } else {
    assertMutable(session);
  }

  const isEdit = Boolean(existing[0]);

  // ---- Gate: rights acknowledgement ---------------------------------------
  if (v.bool(body.agreedToTerms, "agreedToTerms", false) !== true) {
    throw new ApiError(
      "unprocessable",
      "`agreedToTerms` must be true — the customer has to confirm they hold the rights to this artwork."
    );
  }

  const name = v.str(body.name, "name", v.LIMITS.maxNameLength).trim();
  if (!name) throw new ApiError("bad_request", "`name` is required.");

  const quantity =
    body.quantity === undefined
      ? session.quantity
      : v.int(body.quantity, "quantity", 1, v.LIMITS.maxQuantity);

  // ---- Gate: server-side pre-flight ---------------------------------------
  // Re-run the builder's own checks. A client that skipped the dialog, or whose
  // state drifted, is stopped here.
  const validation = computeValidation(session.state);
  if (!validation.exportable) {
    throw new ApiError(
      "unprocessable",
      "This gang sheet has blocking issues and cannot be added to the cart.",
      { issues: validation.issues }
    );
  }

  // ---- Artifacts: must actually exist in storage --------------------------
  const artifactsIn = v.asArray(body.artifacts, "artifacts");
  if (artifactsIn.length === 0) {
    throw new ApiError(
      "bad_request",
      "`artifacts` must list at least one uploaded production file."
    );
  }
  if (artifactsIn.length > v.LIMITS.maxArtifacts) {
    throw new ApiError(
      "payload_too_large",
      `At most ${v.LIMITS.maxArtifacts} files per order.`
    );
  }

  const prefix = `gang-sheets/${session.id}/orders/${orderId}`;
  const artifacts: Artifact[] = artifactsIn.map((raw, i) => {
    const a = v.asObject(raw, `artifacts[${i}]`);
    const s3Key = v.str(a.s3Key, `artifacts[${i}].s3Key`, 500);
    if (!s3Key.startsWith(`${prefix}/`)) {
      throw new ApiError(
        "forbidden",
        `\`artifacts[${i}].s3Key\` must sit under this order's own prefix.`
      );
    }
    return {
      name: v.str(a.name, `artifacts[${i}].name`, 200),
      s3Key,
      format: v.oneOf(a.format, `artifacts[${i}].format`, ["png", "pdf"] as const),
      sizeBytes: v.int(a.sizeBytes ?? 0, `artifacts[${i}].sizeBytes`, 0, 5e10),
    };
  });

  // Confirm the bytes landed. Without this a client could "add to cart" an
  // order whose print files were never uploaded, and the shop would only find
  // out at production time.
  let storedKeys: string[];
  try {
    storedKeys = await listPrefix(`${prefix}/`);
  } catch (err) {
    console.error("[api/v1] failed to list order prefix:", prefix, err);
    throw new ApiError(
      "internal",
      "Could not verify the uploaded print files. Try adding to cart again."
    );
  }
  const stored = new Set(storedKeys);
  const missing = artifacts.filter((a) => !stored.has(a.s3Key));
  if (missing.length > 0) {
    throw new ApiError(
      "unprocessable",
      "Some print files were not uploaded successfully. Retry the upload before adding to cart.",
      { missing: missing.map((m) => m.name) }
    );
  }

  // ---- Price: computed from stored state, never from the request ----------
  const pricing = await computeSessionPricing(session.state, quantity, session.productId);
  const stats = computeStats(session.state);

  const metrics = {
    widthIn: SHEET_WIDTH_IN,
    heights: session.state.sheets.map((sh) => sh.config.heightIn),
    sheetCount: stats.totals.sheetCount,
    // `images` counts distinct image assets only — text elements are not
    // included, matching what the footer summary has always shown.
    imageCount: stats.totals.images,
    copyCount: stats.totals.copies,
    printLengthIn: stats.totals.printLengthIn,
    printLengthLabel: formatLengthFt(stats.totals.printLengthIn),
    materialSqFt: stats.totals.materialSqFt,
    dpi: session.state.sheets[0]?.config.dpi ?? 300,
    warnings: validation.issues.filter((i) => i.severity === "warning"),
  };

  // ---- Edit path: rewrite the existing order in place ---------------------
  //
  // The orderId, and therefore the storefront's cart line, is deliberately
  // unchanged — only the contents and the price move. `revision` records how
  // many times the shopper has revised it.
  if (isEdit) {
    await getDb()
      .update(gangSheetCartItems)
      .set({
        name,
        quantity,
        unitPriceCents: pricing.unitPriceCents,
        totalPriceCents: pricing.totalPriceCents,
        priceBreakdown: pricing,
        metrics,
        artifacts,
        snapshot: session.state,
        revision: (existing[0]!.revision ?? 1) + 1,
        // Back to pending: the storefront should re-read the price before the
        // shopper checks out, since it may well have changed.
        status: "pending",
      })
      .where(eq(gangSheetCartItems.orderId, orderId));

    await markFinalized(session.id);

    const updated = await getDb()
      .select()
      .from(gangSheetCartItems)
      .where(eq(gangSheetCartItems.orderId, orderId))
      .limit(1);

    return ok(
      { cartItem: await cartPayload(updated[0]), created: false, updated: true },
      200,
      corsHeaders(req)
    );
  }

  // Minted here so it can be hashed into the row and returned once below.
  const editToken = randomBytes(32).toString("base64url");
  const origin = publicOrigin(req);

  const id = crypto.randomUUID();
  try {
    await getDb().insert(gangSheetCartItems).values({
      id,
      sessionId: session.id,
      orderId,
      userId: session.userId,
      externalCustomerId: session.externalCustomerId,
      externalCartId: session.externalCartId,
      name,
      quantity,
      currency: "USD",
      unitPriceCents: pricing.unitPriceCents,
      totalPriceCents: pricing.totalPriceCents,
      priceBreakdown: pricing,
      metrics,
      artifacts,
      snapshot: session.state,
      status: "pending",
      revision: 1,
      // Stored hashed, like every other token. The raw value goes out once, in
      // this response's editUrl, and can never be read back from the API.
      editTokenHash: hashToken(editToken),
    });
  } catch (err) {
    // The unique index on order_id is the real idempotency guard: if two
    // requests raced, the loser lands here and reads back the winner's row.
    const raced = await getDb()
      .select()
      .from(gangSheetCartItems)
      .where(eq(gangSheetCartItems.orderId, orderId))
      .limit(1);
    if (raced[0]) {
      return ok(
        { cartItem: await cartPayload(raced[0]), created: false },
        200,
        corsHeaders(req)
      );
    }
    throw err;
  }

  await markFinalized(session.id);
  await recordExportHistory(session, orderId, name, artifacts, prefix);

  const rows = await getDb()
    .select()
    .from(gangSheetCartItems)
    .where(eq(gangSheetCartItems.id, id))
    .limit(1);

  return ok(
    { cartItem: await cartPayload(rows[0], editToken, origin), created: true },
    201,
    corsHeaders(req)
  );
});
