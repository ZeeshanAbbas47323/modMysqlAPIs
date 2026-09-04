import { publicOrigin } from "@/lib/server/api/origin";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { handle, ok } from "@/lib/server/api/errors";
import { requireAdmin } from "@/lib/server/api/adminProducts";
import { ApiError } from "@/lib/server/api/errors";
import { findProduct } from "@/lib/server/api/products";
import {
  createSession,
  saveState,
  type SessionState,
} from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { getDb } from "@/lib/server/db";
import { gangSheetCartItems, exportHistory } from "@/lib/server/schema";
import { copyObject, isStorageConfigured } from "@/lib/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { orderId: string } };

// POST /api/v1/admin/exports/{orderId}/edit
//
// Opens an admin copy of a customer's sheet in the builder — for fixing a bad
// upload, nudging artwork off the edge, or re-rendering at a different DPI
// before it goes to print.
//
// A NEW session is created from the stored snapshot rather than reopening the
// customer's own. That is the important part: the admin's changes cannot silently
// alter the order the customer placed and is being charged for. To push a fix
// through, the admin adds it to the cart themselves (which creates a new order)
// or hands the customer an edit link.

export const POST = handle<Ctx>(async (req, { params }) => {
  await requireAdmin();

  const orderId = v.str(params.orderId, "orderId", 64);
  const db = getDb();

  // Prefer the cart item: its snapshot is the full session state, including
  // assets. export_history's snapshot is per-sheet only and has no asset list.
  const cart = await db
    .select({
      snapshot: gangSheetCartItems.snapshot,
      name: gangSheetCartItems.name,
      quantity: gangSheetCartItems.quantity,
      sessionId: gangSheetCartItems.sessionId,
    })
    .from(gangSheetCartItems)
    .where(eq(gangSheetCartItems.orderId, orderId))
    .limit(1);

  let state: SessionState | null = null;
  let name: string | null = null;
  let quantity = 1;

  if (cart[0]) {
    state = cart[0].snapshot as SessionState;
    name = cart[0].name;
    quantity = cart[0].quantity;
  } else {
    // Fall back to export history — covers standalone exports, which never
    // produced a cart item. Those snapshots carry sheets but no assets, so any
    // image element will report `missing-asset` until re-uploaded. Better than
    // refusing to open it.
    const hist = await db
      .select({ snapshot: exportHistory.snapshot, name: exportHistory.name })
      .from(exportHistory)
      .where(eq(exportHistory.orderId, orderId))
      .limit(1);

    if (!hist[0]) throw new ApiError("not_found", "No such export.");

    const sheets = (hist[0].snapshot as
      | { heightIn: number; background: string | null; dpi: number; elements: unknown[] }[]
      | null) ?? [];

    state = {
      sheets: sheets.map((sh, i) => ({
        id: randomBytes(8).toString("hex"),
        name: `Sheet ${i + 1}`,
        config: {
          widthIn: 22.5,
          heightIn: sh.heightIn,
          dpi: (sh.dpi === 150 ? 150 : 300) as 150 | 300,
          background: sh.background,
          showBleed: false,
          showSafeZone: false,
          snapToGrid: false,
          snapToEdges: true,
          gridSizeIn: 0.5,
        },
        elements: sh.elements as SessionState["sheets"][number]["elements"],
      })),
      assets: [],
    };
    name = hist[0].name;
  }

  if (!state || state.sheets.length === 0) {
    throw new ApiError("gone", "This export has no editable design data.");
  }

  // Re-validate the snapshot: it may predate a schema change, and a malformed
  // state would fail deep inside the builder rather than here.
  const validated: SessionState = {
    sheets: v.sheets(state.sheets, "snapshot.sheets"),
    assets: v.sessionAssets(state.assets ?? [], "snapshot.assets"),
  };

  const product = await findProduct("build-your-own-gangsheet").catch(() => undefined);

  const { session, token } = await createSession({
    name: name ? `${name} (admin copy)` : `Admin copy of ${orderId}`,
    quantity,
    state: validated,
    // Width comes from the snapshot, so the product is only for pricing.
    product,
  });

  // ── Copy the artwork into this session's own prefix ──────────────────────
  //
  // The snapshot's assets point at the ORIGINAL session's S3 prefix. Every
  // session is expected to own the objects under `gang-sheets/{its id}/assets/`
  // — the builder's autosave derives each key from the session id, so leaving
  // foreign keys here means the first save rewrites them to paths that hold
  // nothing and every image silently breaks.
  //
  // Copying also keeps the admin copy independent: deleting or expiring the
  // customer's session cannot pull the artwork out from under it.
  if (validated.assets.length > 0 && isStorageConfigured()) {
    const copied: typeof validated.assets = [];

    for (const asset of validated.assets) {
      const target = `gang-sheets/${session.id}/assets/${asset.id}`;
      if (asset.s3Key === target) {
        copied.push(asset);
        continue;
      }
      try {
        await copyObject(asset.s3Key, target);
        copied.push({ ...asset, s3Key: target });
      } catch (err) {
        // One unreadable object should not block the whole admin copy — the
        // sheet still opens, and that design reports `missing-asset`.
        console.error("[admin] asset copy failed:", asset.s3Key, "->", target, err);
      }
    }

    await saveState(session, { ...validated, assets: copied });
  }

  const origin = publicOrigin(req);
  return ok({
    sessionId: session.id,
    sourceOrderId: orderId,
    builderUrl: `${origin}/builder?session=${session.id}&token=${encodeURIComponent(token)}`,
  });
});
