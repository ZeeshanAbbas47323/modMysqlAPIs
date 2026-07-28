import {
  bigint,
  boolean,
  char,
  decimal,
  int,
  json,
  mysqlEnum,
  mysqlTable,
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
  externalCustomerId: varchar("external_customer_id", { length: 191 }),
  externalCartId: varchar("external_cart_id", { length: 191 }),
  origin: varchar("origin", { length: 255 }),
  status: mysqlEnum("status", ["draft", "finalized", "abandoned"])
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
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export type UserRow = typeof users.$inferSelect;
export type GalleryRow = typeof gallery.$inferSelect;
export type ExportRow = typeof exportHistory.$inferSelect;
export type GangSheetSessionRow = typeof gangSheetSessions.$inferSelect;
export type GangSheetCartItemRow = typeof gangSheetCartItems.$inferSelect;
