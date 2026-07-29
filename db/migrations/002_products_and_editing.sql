-- Migration 002 — multi-product catalogue, admin pricing, gallery history,
-- and gang-sheet editing.
--
-- Additive. No existing column changes type and no data is rewritten, so this
-- is safe to apply while the current builder is live. Sessions and orders that
-- predate it keep working: `product_id` stays NULL and the pricing engine falls
-- back to the original formula in lib/presets.ts.
--
--   mysql -u root -p gangsheet < db/migrations/002_products_and_editing.sql
--
-- Idempotent.

USE gangsheet;

-- ---------------------------------------------------------------------------
-- Products
-- ---------------------------------------------------------------------------
-- One row per sellable gang-sheet product. Width is fixed per product (the
-- roll it prints on); height varies and is chosen from gang_sheet_product_sizes.
CREATE TABLE IF NOT EXISTS gang_sheet_products (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  -- Stable handle the storefront sends when opening a session.
  slug              VARCHAR(120) NOT NULL,
  name              VARCHAR(200) NOT NULL,
  description       TEXT         NULL,
  -- Roll width in inches. Every sheet of this product uses it.
  width_in          DECIMAL(7,3) NOT NULL,
  -- Output resolution offered for this product (150 or 300).
  dpi               INT          NOT NULL DEFAULT 300,
  -- Formula inputs. A size may override the result with its own price.
  price_per_sq_in   DECIMAL(10,6) NOT NULL DEFAULT 0.014000,
  min_price_cents   INT          NOT NULL DEFAULT 500,
  currency          CHAR(3)      NOT NULL DEFAULT 'USD',
  -- Printing guides, per product.
  bleed_in          DECIMAL(6,3) NOT NULL DEFAULT 0.125,
  safe_zone_in      DECIMAL(6,3) NOT NULL DEFAULT 0.250,
  active            BOOLEAN      NOT NULL DEFAULT TRUE,
  sort_order        INT          NOT NULL DEFAULT 0,
  created_at        TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY gang_sheet_products_slug_uk (slug),
  KEY gang_sheet_products_active_idx (active, sort_order)
) ENGINE=InnoDB;

-- Allowed heights for a product.
--
-- `price_cents` is the admin's manual override: NULL means "use the formula"
-- (area x price_per_sq_in, floored at min_price_cents); a value means "charge
-- exactly this". That is what makes formula-plus-override work without a
-- second table.
CREATE TABLE IF NOT EXISTS gang_sheet_product_sizes (
  id           CHAR(36)     NOT NULL PRIMARY KEY,
  product_id   CHAR(36)     NOT NULL,
  height_in    DECIMAL(7,3) NOT NULL,
  label        VARCHAR(120) NULL,
  price_cents  INT          NULL,
  active       BOOLEAN      NOT NULL DEFAULT TRUE,
  sort_order   INT          NOT NULL DEFAULT 0,
  created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT gang_sheet_product_sizes_product_fk
    FOREIGN KEY (product_id) REFERENCES gang_sheet_products (id) ON DELETE CASCADE,
  UNIQUE KEY gang_sheet_product_sizes_uk (product_id, height_in),
  KEY gang_sheet_product_sizes_order_idx (product_id, sort_order)
) ENGINE=InnoDB;

-- Quantity discount tiers, per product.
CREATE TABLE IF NOT EXISTS gang_sheet_product_tiers (
  id          CHAR(36)     NOT NULL PRIMARY KEY,
  product_id  CHAR(36)     NOT NULL,
  min_qty     INT          NOT NULL,
  -- 0.0000–0.9999 (0.15 = 15% off)
  discount    DECIMAL(5,4) NOT NULL,
  created_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT gang_sheet_product_tiers_product_fk
    FOREIGN KEY (product_id) REFERENCES gang_sheet_products (id) ON DELETE CASCADE,
  UNIQUE KEY gang_sheet_product_tiers_uk (product_id, min_qty)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------------
-- Gallery history for storefront customers
-- ---------------------------------------------------------------------------
-- The existing `gallery` table is keyed to a builder account (users.id). An
-- embedded shopper is usually a guest on the builder but a known customer on
-- modfirst.com, so their uploads are keyed by the handoff token's customerId
-- instead. Same S3 objects — this is only the index that lets a returning
-- shopper see what they uploaded last time.
CREATE TABLE IF NOT EXISTS gang_sheet_customer_assets (
  id                   CHAR(36)      NOT NULL PRIMARY KEY,
  external_customer_id VARCHAR(191)  NOT NULL,
  -- The session the file was first uploaded in (kept for traceability).
  session_id           CHAR(36)      NULL,
  asset_id             VARCHAR(64)   NOT NULL,
  name                 VARCHAR(255)  NOT NULL,
  s3_key               VARCHAR(500)  NOT NULL,
  mime_type            VARCHAR(100)  NOT NULL,
  natural_width        INT           NOT NULL DEFAULT 0,
  natural_height       INT           NOT NULL DEFAULT 0,
  size_bytes           BIGINT        NOT NULL DEFAULT 0,
  dpi                  INT           NULL,
  created_at           TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY gang_sheet_customer_assets_uk (external_customer_id, s3_key),
  KEY gang_sheet_customer_assets_customer_idx (external_customer_id, created_at DESC)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------------
-- Session + cart-item additions
-- ---------------------------------------------------------------------------
-- MySQL has no "ADD COLUMN IF NOT EXISTS", so each addition is guarded by a
-- lookup in information_schema. This keeps the file re-runnable.

SET @db := DATABASE();

-- sessions.product_id — which product this build is for (NULL = legacy).
SET @sql := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'gang_sheet_sessions'
      AND COLUMN_NAME = 'product_id') = 0,
  'ALTER TABLE gang_sheet_sessions ADD COLUMN product_id CHAR(36) NULL AFTER user_id',
  'SELECT "gang_sheet_sessions.product_id already exists"');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- cart_items.product_id — the product the order was priced against.
SET @sql := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'gang_sheet_cart_items'
      AND COLUMN_NAME = 'product_id') = 0,
  'ALTER TABLE gang_sheet_cart_items ADD COLUMN product_id CHAR(36) NULL AFTER session_id',
  'SELECT "gang_sheet_cart_items.product_id already exists"');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- cart_items.revision — bumped every time the shopper edits and re-finalizes.
-- Lets the storefront tell "same order, newer files/price" from a replayed call.
SET @sql := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'gang_sheet_cart_items'
      AND COLUMN_NAME = 'revision') = 0,
  'ALTER TABLE gang_sheet_cart_items ADD COLUMN revision INT NOT NULL DEFAULT 1 AFTER status',
  'SELECT "gang_sheet_cart_items.revision already exists"');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- cart_items.edit_token_hash — SHA-256 of the token that re-opens this order
-- for editing. Hashed at rest, exactly like the session token.
SET @sql := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'gang_sheet_cart_items'
      AND COLUMN_NAME = 'edit_token_hash') = 0,
  'ALTER TABLE gang_sheet_cart_items ADD COLUMN edit_token_hash CHAR(64) NULL AFTER revision',
  'SELECT "gang_sheet_cart_items.edit_token_hash already exists"');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- Sessions gain a 'reopened' status: finalized once, now being edited again.
-- Distinguishing it from 'draft' is what lets finalize know to UPDATE the
-- existing cart item rather than create a second one.
SET @sql := IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'gang_sheet_sessions'
      AND COLUMN_NAME = 'status'
      AND COLUMN_TYPE LIKE '%reopened%') = 0,
  'ALTER TABLE gang_sheet_sessions MODIFY COLUMN status ENUM(''draft'',''finalized'',''abandoned'',''reopened'') NOT NULL DEFAULT ''draft''',
  'SELECT "gang_sheet_sessions.status already has reopened"');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- ---------------------------------------------------------------------------
-- Seed the two products that exist today
-- ---------------------------------------------------------------------------
-- `build-your-own-gangsheet` reproduces the current hardcoded behaviour exactly:
-- 22.5" roll, 24"–300" in 12" steps, $0.014/sq-in, $5 minimum, 5/10/25 tiers.
-- Anything already live keeps its price to the cent.
INSERT INTO gang_sheet_products
  (id, slug, name, description, width_in, dpi, price_per_sq_in, min_price_cents, sort_order)
SELECT
  'a0000000-0000-4000-8000-000000000001',
  'build-your-own-gangsheet',
  'Build Your Own Gang Sheet',
  'DTF gang sheet printed on a 22.5 inch roll.',
  22.500, 300, 0.014000, 500, 1
WHERE NOT EXISTS (
  SELECT 1 FROM gang_sheet_products WHERE slug = 'build-your-own-gangsheet'
);

INSERT INTO gang_sheet_products
  (id, slug, name, description, width_in, dpi, price_per_sq_in, min_price_cents, sort_order)
SELECT
  'a0000000-0000-4000-8000-000000000002',
  'custom-sublimation-gang-sheets',
  'Custom Sublimation Gang Sheets',
  'Sublimation gang sheet printed on a 43 inch roll.',
  43.000, 300, 0.014000, 500, 2
WHERE NOT EXISTS (
  SELECT 1 FROM gang_sheet_products WHERE slug = 'custom-sublimation-gang-sheets'
);

-- DTF heights: 24 to 300 in 12" steps (the existing SHEET_HEIGHTS list).
INSERT INTO gang_sheet_product_sizes (id, product_id, height_in, sort_order)
SELECT
  UUID(), p.id, h.height_in, h.sort_order
FROM gang_sheet_products p
JOIN (
    SELECT  24 AS height_in,  1 AS sort_order UNION ALL SELECT  36,  2
    UNION ALL SELECT  48,  3 UNION ALL SELECT  60,  4 UNION ALL SELECT  72,  5
    UNION ALL SELECT  84,  6 UNION ALL SELECT  96,  7 UNION ALL SELECT 108,  8
    UNION ALL SELECT 120,  9 UNION ALL SELECT 132, 10 UNION ALL SELECT 144, 11
    UNION ALL SELECT 156, 12 UNION ALL SELECT 168, 13 UNION ALL SELECT 180, 14
    UNION ALL SELECT 192, 15 UNION ALL SELECT 204, 16 UNION ALL SELECT 216, 17
    UNION ALL SELECT 228, 18 UNION ALL SELECT 240, 19 UNION ALL SELECT 252, 20
    UNION ALL SELECT 264, 21 UNION ALL SELECT 276, 22 UNION ALL SELECT 288, 23
    UNION ALL SELECT 300, 24
) h
WHERE p.slug = 'build-your-own-gangsheet'
  AND NOT EXISTS (
    SELECT 1 FROM gang_sheet_product_sizes s
     WHERE s.product_id = p.id AND s.height_in = h.height_in
  );

-- Sublimation heights: 24, 30, 36, 48, 60, 72, 84, 94.
INSERT INTO gang_sheet_product_sizes (id, product_id, height_in, sort_order)
SELECT
  UUID(), p.id, h.height_in, h.sort_order
FROM gang_sheet_products p
JOIN (
    SELECT 24 AS height_in, 1 AS sort_order UNION ALL SELECT 30, 2
    UNION ALL SELECT 36, 3 UNION ALL SELECT 48, 4 UNION ALL SELECT 60, 5
    UNION ALL SELECT 72, 6 UNION ALL SELECT 84, 7 UNION ALL SELECT 94, 8
) h
WHERE p.slug = 'custom-sublimation-gang-sheets'
  AND NOT EXISTS (
    SELECT 1 FROM gang_sheet_product_sizes s
     WHERE s.product_id = p.id AND s.height_in = h.height_in
  );

-- Quantity tiers for both products: the existing 5/10/25 ladder.
INSERT INTO gang_sheet_product_tiers (id, product_id, min_qty, discount)
SELECT UUID(), p.id, t.min_qty, t.discount
FROM gang_sheet_products p
JOIN (
    SELECT  5 AS min_qty, 0.0500 AS discount UNION ALL
    SELECT 10, 0.1000 UNION ALL
    SELECT 25, 0.1500
) t
WHERE p.slug IN ('build-your-own-gangsheet', 'custom-sublimation-gang-sheets')
  AND NOT EXISTS (
    SELECT 1 FROM gang_sheet_product_tiers x
     WHERE x.product_id = p.id AND x.min_qty = t.min_qty
  );

-- ---------------------------------------------------------------------------
-- Housekeeping (unchanged from 001, restated for reference)
--   DELETE FROM gang_sheet_sessions
--    WHERE status IN ('draft', 'abandoned') AND expires_at < NOW();
-- ---------------------------------------------------------------------------
