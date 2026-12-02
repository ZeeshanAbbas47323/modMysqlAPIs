/**
 * Products that hand the shopper a file instead of a cart line.
 *
 * "Transfers by size" is not designed in the builder — artwork, a size and a
 * quantity go in through the auto-build API and the sheet comes out finished.
 * What the shopper wants at that point is the print file, not a checkout step,
 * so the builder shows Export where it would otherwise show Add to Cart.
 *
 * A slug list rather than a product column, because this is one product and a
 * column means a migration plus an admin control for a setting nobody has asked
 * to change. If a second product ever needs it, move it to the catalogue —
 * `BuilderProduct` already carries everything the UI reads.
 */
const DOWNLOAD_ONLY_SLUGS = new Set(["dtf-transfers-by-size"]);

/** True when this product's builder should export a file, not add to cart. */
export function isDownloadOnlyProduct(slug: string | null | undefined): boolean {
  return slug ? DOWNLOAD_ONLY_SLUGS.has(slug) : false;
}
