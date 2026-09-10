import type { ExportContext } from "./types";

// The identification strip printed ABOVE the sheet.
//
// This replaces the old behaviour, where the sheet name was drawn small and
// black *inside* the sheet's top margin — i.e. merged into the artwork, where
// a design placed near the top edge could collide with it. The strip is extra
// height added on top of the sheet, so the printable area below it is exactly
// the sheet the customer ordered, untouched.
//
// Nothing here affects image quality or the pHYs (DPI) metadata: the artwork
// pixels are identical, just offset downward by the strip.

/** Strip height as a fraction of sheet width, so it scales with the roll. */
const STRIP_FRACTION = 0.04;
/** Cap on the type size, again relative to sheet width. */
const FONT_FRACTION = 0.021;
/** Side margin the text must stay inside, as a fraction of sheet width. */
const SIDE_MARGIN_FRACTION = 0.02;

/** Strip height in inches for a given sheet width. Zero when there is no text. */
export function headerHeightIn(widthIn: number, text: string | undefined): number {
  return text?.trim() ? widthIn * STRIP_FRACTION : 0;
}

/** Type size in inches, before any shrink-to-fit. */
export function headerFontIn(widthIn: number): number {
  return widthIn * FONT_FRACTION;
}

/** Strip height in pixels at the export DPI. */
export function headerHeightPx(
  widthIn: number,
  dpi: number,
  text: string | undefined
): number {
  return Math.round(headerHeightIn(widthIn, text) * dpi);
}

/**
 * Compose the strip's text from what the builder knows.
 *
 * Order number and customer name lead, because that is what a fulfilment desk
 * matches against; the sheet's own details follow. Missing parts are dropped
 * rather than printed empty — a standalone export with no storefront behind it
 * still gets a usable line.
 */
export function buildHeaderText(parts: {
  orderId?: string | null;
  customerName?: string | null;
  sheetName?: string | null;
  widthIn?: number;
  heightIn?: number;
  sheetIndex?: number;
  sheetCount?: number;
  quantity?: number;
}): string {
  const bits: string[] = [];
  if (parts.orderId?.trim()) bits.push(parts.orderId.trim());
  if (parts.customerName?.trim()) bits.push(parts.customerName.trim());
  if (parts.sheetName?.trim()) bits.push(parts.sheetName.trim());
  if (parts.widthIn && parts.heightIn) {
    bits.push(`${parts.widthIn}x${parts.heightIn}`);
  }
  if (parts.sheetCount && parts.sheetCount > 1 && parts.sheetIndex) {
    bits.push(`Sheet ${parts.sheetIndex}/${parts.sheetCount}`);
  }
  if (parts.quantity && parts.quantity > 1) bits.push(`Qty ${parts.quantity}`);
  return bits.join(" - ");
}

/**
 * Draw the strip. The canvas origin must be the top-left of the strip itself,
 * i.e. above the sheet.
 *
 * The type size shrinks to fit rather than overflowing, because a long customer
 * name plus an order number can easily exceed the roll width, and a clipped
 * order number identifies nothing.
 */
export function drawHeader(
  ctx: CanvasRenderingContext2D,
  text: string | undefined,
  widthIn: number,
  dpi: number
): void {
  const label = text?.trim();
  if (!label) return;

  const widthPx = widthIn * dpi;
  const stripPx = headerHeightPx(widthIn, dpi, label);
  const maxTextWidth = widthPx * (1 - SIDE_MARGIN_FRACTION * 2);

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#000000";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  let fontPx = Math.max(10, Math.round(widthPx * FONT_FRACTION));
  ctx.font = `bold ${fontPx}px Arial, Helvetica, sans-serif`;
  const measured = ctx.measureText(label).width;
  if (measured > maxTextWidth) {
    fontPx = Math.max(10, Math.floor(fontPx * (maxTextWidth / measured)));
    ctx.font = `bold ${fontPx}px Arial, Helvetica, sans-serif`;
  }

  ctx.fillText(label, Math.round(widthPx / 2), Math.round(stripPx / 2));
  ctx.restore();
}

/** The strip text for one sheet of an export, or undefined when there is none. */
export function headerTextFor(ctx: ExportContext): string | undefined {
  const text = ctx.header?.trim();
  return text ? text : undefined;
}
