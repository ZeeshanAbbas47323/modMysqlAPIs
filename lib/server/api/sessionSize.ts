import { normalizeHeightFor, type Product } from "./products";

// The sheet size a storefront asks a session to open on.
//
// Kept out of the route because it is the part worth testing: a shopper who
// picks and pays for a 60" sheet has to land on a 60" sheet, and when the
// requested size cannot be honoured the caller has to be told rather than left
// to discover it on the printed file.

export interface RequestedSize {
  requested: { widthIn: number | null; heightIn: number | null };
  /** Height to open on, already filtered; undefined leaves the default. */
  requestedHeightIn: number | undefined;
  notices: string[];
}

/** A number the caller sent, or undefined when it is absent or unusable. */
function optNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Read the storefront's `widthIn` / `heightIn` without ever failing the call.
 *
 * Nothing here throws: an integration that sends nothing, or sends nonsense,
 * still gets a session on the product's default size. Older callers that
 * predate these fields keep working untouched.
 *
 * Width is checked, not applied. The roll a product prints on is a property of
 * the product, and quietly opening a session at a width the press cannot run
 * would be worse than saying so.
 */
export function resolveRequestedSize(
  body: Record<string, unknown>,
  product: Product | undefined,
  restoringState: boolean
): RequestedSize {
  const widthIn = optNumber(body.widthIn);
  const heightIn = optNumber(body.heightIn);
  const notices: string[] = [];

  if (body.widthIn !== undefined && widthIn === undefined) {
    notices.push("widthIn was not a positive number and has been ignored.");
  }
  if (body.heightIn !== undefined && heightIn === undefined) {
    notices.push(
      "heightIn was not a positive number and has been ignored; the session opened on the product's default size."
    );
  }

  const rollWidth = product?.widthIn;
  if (
    widthIn !== undefined &&
    rollWidth !== undefined &&
    Math.abs(widthIn - rollWidth) > 1e-6
  ) {
    notices.push(
      `widthIn ${widthIn}" does not match this product's roll width; the session uses ${rollWidth}".`
    );
  }

  if (restoringState && (widthIn !== undefined || heightIn !== undefined)) {
    notices.push(
      "widthIn/heightIn were ignored because `state` was supplied — the sheets in it keep their own sizes."
    );
  }

  if (heightIn !== undefined && product && !restoringState) {
    const applied = normalizeHeightFor(product, heightIn);
    if (Math.abs(applied - heightIn) > 1e-6) {
      notices.push(
        `heightIn ${heightIn}" is not a size this product offers; the nearest, ${applied}", was used.`
      );
    }
  }

  return {
    requested: { widthIn: widthIn ?? null, heightIn: heightIn ?? null },
    requestedHeightIn: restoringState ? undefined : heightIn,
    notices,
  };
}
