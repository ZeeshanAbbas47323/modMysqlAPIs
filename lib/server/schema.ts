import {
  bigint,
  boolean,
  char,
  decimal,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/mysql-core";

// Drizzle schema for MySQL. Kept in sync with db/schema.sql (the plain-SQL
// init script run once against a fresh database).

const id = () =>
  char("id", { length: 36 })
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

export const users = mysqlTable("users", {
  id: id(),
  name: varchar("name", { length: 200 }).notNull(),
  email: varchar("email", { length: 320 }).notNull().unique(),
  passwordHash: varchar("password_hash", { length: 255 }).notNull(),
  role: mysqlEnum("role", ["user", "admin"]).notNull().default("user"),
  status: mysqlEnum("status", ["active", "disabled"]).notNull().default("active"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const passwordResets = mysqlTable("password_resets", {
  id: id(),
  userId: char("user_id", { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: varchar("token_hash", { length: 255 }).notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// A user's gallery: the actual image bytes live in S3 (s3Key); this row is the
// durable, cross-device record. `src` is never stored here (no base64 bloat).
export const gallery = mysqlTable("gallery", {
  id: id(),
  userId: char("user_id", { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  fileName: varchar("file_name", { length: 255 }).notNull(),
  originalName: varchar("original_name", { length: 255 }).notNull(),
  s3Key: varchar("s3_key", { length: 500 }).notNull(),
  s3Url: varchar("s3_url", { length: 1000 }).notNull(),
  mimeType: varchar("mime_type", { length: 100 }).notNull(),
  fileSize: bigint("file_size", { mode: "number" }).notNull().default(0),
  width: int("width").notNull().default(0),
  height: int("height").notNull().default(0),
  dpi: int("dpi"),
  bgRemoved: boolean("bg_removed").notNull().default(false),
  upscaled: boolean("upscaled").notNull().default(false),
  cropped: boolean("cropped").notNull().default(false),
  textRemoved: boolean("text_removed").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const exportHistory = mysqlTable("export_history", {
  id: id(),
  userId: char("user_id", { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  orderId: varchar("order_id", { length: 64 }).notNull().unique(),
  name: varchar("name", { length: 255 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  format: mysqlEnum("format", ["png", "pdf"]).notNull(),
  dpi: int("dpi").notNull(),
  includeBackground: boolean("include_background").notNull().default(false),
  cropMarks: boolean("crop_marks").notNull().default(false),
  includeBleed: boolean("include_bleed").notNull().default(false),
  widthIn: decimal("width_in", { precision: 6, scale: 2 }).notNull().default("22.5"),
  heights: json("heights").notNull().$type<number[]>(),
  itemCount: int("item_count").notNull().default(0),
  sheetCount: int("sheet_count").notNull().default(0),
  // immutable S3 prefix holding the exact exported files for this order
  storagePrefix: varchar("storage_prefix", { length: 500 }),
  snapshot: json("snapshot").notNull().$type<unknown[]>(),
});

// ---------------------------------------------------------------------------
// API v1 — gang-sheet sessions + cart items (website integration).
// Additive: the tables above are untouched, so the standalone builder keeps
// using exactly the same rows it always has.
// ---------------------------------------------------------------------------

/**
 * One in-progress gang-sheet build, owned by the API rather than the browser.
 * `state` mirrors the builder's own ProjectData shape ({ sheets, assets }) with
 * image bytes stripped — assets reference S3 keys, never base64 data URLs.
 */
export const gangSheetSessions = mysqlTable("gang_sheet_sessions", {
  id: id(),
  // SHA-256 of the bearer token handed to the client. Raw token is never stored.
  tokenHash: char("token_hash", { length: 64 }).notNull().unique(),
  userId: char("user_id", { length: 36 }),
  /** Which product this build is for. NULL on sessions that predate products. */
  productId: char("product_id", { length: 36 }),
  externalCustomerId: varchar("external_customer_id", { length: 191 }),
  /** Shopper's display name from the handoff token, printed on export sheets. */
  externalCustomerName: varchar("external_customer_name", { length: 191 }),
  externalCartId: varchar("external_cart_id", { length: 191 }),
  origin: varchar("origin", { length: 255 }),
  // `reopened` = finalized once, now being edited again. Kept distinct from
  // `draft` so finalize knows to UPDATE the cart item, not create a new one.
  status: mysqlEnum("status", ["draft", "finalized", "abandoned", "reopened"])
    .notNull()
    .default("draft"),
  // Optimistic concurrency: every accepted mutation increments this.
  revision: int("revision").notNull().default(0),
  state: json("state").notNull().$type<unknown>(),
  quantity: int("quantity").notNull().default(1),
  name: varchar("name", { length: 255 }),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

/** Immutable record of one completed "Add to Cart". */
export const gangSheetCartItems = mysqlTable("gang_sheet_cart_items", {
  id: id(),
  sessionId: char("session_id", { length: 36 }).notNull(),
  /** Product the order was priced against. NULL on pre-product orders. */
  productId: char("product_id", { length: 36 }),
  orderId: varchar("order_id", { length: 64 }).notNull().unique(),
  userId: char("user_id", { length: 36 }),
  externalCustomerId: varchar("external_customer_id", { length: 191 }),
  externalCartId: varchar("external_cart_id", { length: 191 }),
  name: varchar("name", { length: 255 }).notNull(),
  quantity: int("quantity").notNull().default(1),
  currency: char("currency", { length: 3 }).notNull().default("USD"),
  // Minor units (cents) — no float ever reaches the cart.
  unitPriceCents: int("unit_price_cents").notNull().default(0),
  totalPriceCents: int("total_price_cents").notNull().default(0),
  priceBreakdown: json("price_breakdown").notNull().$type<unknown>(),
  metrics: json("metrics").notNull().$type<unknown>(),
  artifacts: json("artifacts").notNull().$type<unknown[]>(),
  snapshot: json("snapshot").notNull().$type<unknown>(),
  status: mysqlEnum("status", ["pending", "added", "failed"])
    .notNull()
    .default("pending"),
  /**
   * Bumped every time the shopper edits and re-finalizes. Lets the storefront
   * tell "same order, newer files and price" from a replayed finalize call.
   */
  revision: int("revision").notNull().default(1),
  /** SHA-256 of the token that re-opens this order for editing. */
  editTokenHash: char("edit_token_hash", { length: 64 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

// ---------------------------------------------------------------------------
// Product catalogue (migration 002)
// ---------------------------------------------------------------------------

/**
 * One sellable gang-sheet product. Width is fixed per product (the roll it
 * prints on); height comes from gangSheetProductSizes.
 */
export const gangSheetProducts = mysqlTable("gang_sheet_products", {
  id: id(),
  slug: varchar("slug", { length: 120 }).notNull().unique(),
  name: varchar("name", { length: 200 }).notNull(),
  description: text("description"),
  widthIn: decimal("width_in", { precision: 7, scale: 3 }).notNull(),
  dpi: int("dpi").notNull().default(300),
  // Formula inputs; a size may override the result with its own price.
  pricePerSqIn: decimal("price_per_sq_in", { precision: 10, scale: 6 })
    .notNull()
    .default("0.014000"),
  minPriceCents: int("min_price_cents").notNull().default(500),
  currency: char("currency", { length: 3 }).notNull().default("USD"),
  bleedIn: decimal("bleed_in", { precision: 6, scale: 3 }).notNull().default("0.125"),
  safeZoneIn: decimal("safe_zone_in", { precision: 6, scale: 3 })
    .notNull()
    .default("0.250"),
  active: boolean("active").notNull().default(true),
  sortOrder: int("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

/**
 * An allowed height for a product.
 *
 * `priceCents` is the admin's manual override: null = use the product formula,
 * a value = charge exactly this. That single nullable column is what makes
 * "formula plus per-size override" work without a second table.
 */
export const gangSheetProductSizes = mysqlTable("gang_sheet_product_sizes", {
  id: id(),
  productId: char("product_id", { length: 36 }).notNull(),
  heightIn: decimal("height_in", { precision: 7, scale: 3 }).notNull(),
  label: varchar("label", { length: 120 }),
  priceCents: int("price_cents"),
  active: boolean("active").notNull().default(true),
  sortOrder: int("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

/** Quantity discount ladder, per product. */
export const gangSheetProductTiers = mysqlTable("gang_sheet_product_tiers", {
  id: id(),
  productId: char("product_id", { length: 36 }).notNull(),
  minQty: int("min_qty").notNull(),
  // 0.15 = 15% off
  discount: decimal("discount", { precision: 5, scale: 4 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/**
 * Uploads indexed by the STOREFRONT's customer id.
 *
 * The `gallery` table above is keyed to a builder account. An embedded shopper
 * is usually a guest there but a known customer on modfirst.com, so their
 * uploads are indexed by the handoff token's customerId instead. Same S3
 * objects — this is only what lets a returning shopper see past uploads.
 */
export const gangSheetCustomerAssets = mysqlTable("gang_sheet_customer_assets", {
  id: id(),
  externalCustomerId: varchar("external_customer_id", { length: 191 }).notNull(),
  sessionId: char("session_id", { length: 36 }),
  assetId: varchar("asset_id", { length: 64 }).notNull(),
  name: varchar("name", { length: 255 }).notNull(),
  s3Key: varchar("s3_key", { length: 500 }).notNull(),
  mimeType: varchar("mime_type", { length: 100 }).notNull(),
  naturalWidth: int("natural_width").notNull().default(0),
  naturalHeight: int("natural_height").notNull().default(0),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
  dpi: int("dpi"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export type UserRow = typeof users.$inferSelect;
export type GalleryRow = typeof gallery.$inferSelect;
export type ExportRow = typeof exportHistory.$inferSelect;
export type GangSheetSessionRow = typeof gangSheetSessions.$inferSelect;
export type GangSheetCartItemRow = typeof gangSheetCartItems.$inferSelect;
export type GangSheetProductRow = typeof gangSheetProducts.$inferSelect;
export type GangSheetProductSizeRow = typeof gangSheetProductSizes.$inferSelect;
export type GangSheetProductTierRow = typeof gangSheetProductTiers.$inferSelect;
export type GangSheetCustomerAssetRow = typeof gangSheetCustomerAssets.$inferSelect;

/**
 * One server-side render of a gang sheet — the hand-off between the app and the
 * render server.
 *
 * The render server has no database access; it claims and reports jobs over an
 * internal HTTP endpoint, so MySQL stays reachable only from the app server.
 */
export const renderJobs = mysqlTable("render_jobs", {
  id: id(),
  /** Order this render belongs to; also the storage prefix for its files. */
  orderId: varchar("order_id", { length: 64 }).notNull().unique(),
  sessionId: char("session_id", { length: 36 }),
  userId: char("user_id", { length: 36 }),
  status: mysqlEnum("status", ["queued", "running", "done", "failed"])
    .notNull()
    .default("queued"),
  /** Self-contained render instructions — see RenderPayload. */
  payload: json("payload").notNull().$type<unknown>(),
  /** [{ name, format, s3Key, sizeBytes }] once the render finishes. */
  artifacts: json("artifacts").$type<unknown>(),
  progress: int("progress").notNull().default(0),
  stage: varchar("stage", { length: 64 }),
  error: text("error"),
  attempts: int("attempts").notNull().default(0),
  workerId: varchar("worker_id", { length: 64 }),
  claimedAt: timestamp("claimed_at"),
  /** A running job that stops reporting past the timeout is requeued. */
  heartbeatAt: timestamp("heartbeat_at"),
  finishedAt: timestamp("finished_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});
