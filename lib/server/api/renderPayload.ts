import { buildHeaderText } from "@/lib/export/header";
import type { RenderPayload } from "./renderJobs";
import type { GangSheetSession } from "./sessionStore";
import type { Product } from "./products";

// Turn a session into render instructions.
//
// The payload is self-contained on purpose. Once a job is queued the shopper
// can keep editing, or abandon the session entirely, and the file that comes
// out is still the sheet they pressed the button on. It also means the render
// server needs nothing but this JSON — no database, no session lookup.

export interface RenderRequest {
  orderId: string;
  dpi?: number;
  formats?: ("png" | "pdf")[];
  includeBackground?: boolean;
  cropMarks?: boolean;
  includeBleed?: boolean;
  name?: string;
}

/** Build the instructions for one render of this session's sheets. */
export function buildRenderPayload(
  session: GangSheetSession,
  product: Product | undefined,
  req: RenderRequest
): RenderPayload {
  const sheets = session.state.sheets;
  const name = (req.name ?? session.name ?? "gangsheet").trim() || "gangsheet";

  return {
    orderId: req.orderId,
    // Must match the prefix finalize validates against.
    prefix: `gang-sheets/${session.id}/orders/${req.orderId}`,
    dpi: req.dpi ?? product?.dpi ?? 300,
    formats: req.formats ?? ["png"],
    includeBackground: req.includeBackground ?? false,
    cropMarks: req.cropMarks ?? false,
    includeBleed: req.includeBleed ?? false,
    name,
    // Only what the renderer needs to fetch bytes; the rest of the asset
    // record is session bookkeeping.
    assets: session.state.assets.map((a) => ({
      id: a.id,
      s3Key: a.s3Key,
      mimeType: a.mimeType,
    })),
    sheets: sheets.map((sheet, index) => ({
      name: sheet.name,
      // Composed here rather than on the render server, so the strip reads the
      // same whether a sheet was rendered in the browser or out of the queue.
      header: buildHeaderText({
        orderId: req.orderId,
        customerName: session.externalCustomerName,
        sheetName: sheet.name,
        widthIn: sheet.config.widthIn,
        heightIn: sheet.config.heightIn,
        sheetIndex: index + 1,
        sheetCount: sheets.length,
        quantity: session.quantity,
      }),
      widthIn: sheet.config.widthIn,
      heightIn: sheet.config.heightIn,
      background: sheet.config.background,
      elements: sheet.elements,
    })),
  };
}
