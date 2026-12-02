-- Gangsheet Builder — MySQL schema (start-fresh).
-- Run once against a MySQL 8+ server:
--   mysql -u root -p < db/schema.sql
-- Idempotent: safe to re-run.

CREATE DATABASE IF NOT EXISTS gangsheet
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

USE gangsheet;

-- Users (custom email+password auth; password_hash is a bcrypt hash) ----------
CREATE TABLE IF NOT EXISTS users (
  id            CHAR(36)     NOT NULL PRIMARY KEY,
  name          VARCHAR(200) NOT NULL,
  email         VARCHAR(320) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role          ENUM('user','admin')      NOT NULL DEFAULT 'user',
  status        ENUM('active','disabled') NOT NULL DEFAULT 'active',
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY users_email_uk (email)
) ENGINE=InnoDB;

-- Password reset tokens (token is hashed at rest; never store it raw) ---------
CREATE TABLE IF NOT EXISTS password_resets (
  id         CHAR(36)     NOT NULL PRIMARY KEY,
  user_id    CHAR(36)     NOT NULL,
  token_hash VARCHAR(255) NOT NULL,
  expires_at TIMESTAMP    NOT NULL,
  created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT password_resets_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  KEY password_resets_user_idx (user_id)
) ENGINE=InnoDB;

-- Gallery: each uploaded image belongs to a user. Bytes live in S3 at s3_key;
-- this row is the durable, cross-device record.
CREATE TABLE IF NOT EXISTS gallery (
  id            CHAR(36)     NOT NULL PRIMARY KEY,
  user_id       CHAR(36)     NOT NULL,
  file_name     VARCHAR(255) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  s3_key        VARCHAR(500) NOT NULL,
  s3_url        VARCHAR(1000) NOT NULL,
  mime_type     VARCHAR(100) NOT NULL,
  file_size     BIGINT       NOT NULL DEFAULT 0,
  width         INT          NOT NULL DEFAULT 0,
  height        INT          NOT NULL DEFAULT 0,
  dpi           INT          NULL,
  bg_removed    BOOLEAN      NOT NULL DEFAULT FALSE,
  upscaled      BOOLEAN      NOT NULL DEFAULT FALSE,
  cropped       BOOLEAN      NOT NULL DEFAULT FALSE,
  text_removed  BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT gallery_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  KEY gallery_user_created_idx (user_id, created_at DESC)
) ENGINE=InnoDB;

-- Export history (one row per export, with a unique Order ID) -----------------
CREATE TABLE IF NOT EXISTS export_history (
  id                 CHAR(36)     NOT NULL PRIMARY KEY,
  user_id            CHAR(36)     NOT NULL,
  order_id           VARCHAR(64)  NOT NULL,
  name               VARCHAR(255) NOT NULL,
  created_at         TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  format             ENUM('png','pdf') NOT NULL,
  dpi                INT          NOT NULL,
  include_background BOOLEAN      NOT NULL DEFAULT FALSE,
  crop_marks         BOOLEAN      NOT NULL DEFAULT FALSE,
  include_bleed      BOOLEAN      NOT NULL DEFAULT FALSE,
  width_in           DECIMAL(6,2) NOT NULL DEFAULT 22.5,
  heights            JSON         NOT NULL,
  item_count         INT          NOT NULL DEFAULT 0,
  sheet_count        INT          NOT NULL DEFAULT 0,
  storage_prefix     VARCHAR(500) NULL,     -- immutable S3 prefix of the exact files
  snapshot           JSON         NOT NULL,
  CONSTRAINT export_history_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  UNIQUE KEY export_history_order_uk (order_id),
  KEY export_history_user_created_idx (user_id, created_at DESC)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------------
-- API v1: gang-sheet sessions + cart items (website integration)
-- ---------------------------------------------------------------------------
-- A gang-sheet session is the server-side record of one in-progress build. The
-- builder's own engine still owns every calculation; this table only persists
-- the resulting state so the website can hand off, resume, and finalize.
--
-- `state` holds { sheets, assets } exactly as the builder's ProjectData does,
-- minus image bytes (assets carry an s3_key, never a base64 data URL).
CREATE TABLE IF NOT EXISTS gang_sheet_sessions (
  id                   CHAR(36)     NOT NULL PRIMARY KEY,
  -- Unguessable public handle used as the API bearer token for this session.
  -- Stored hashed; the raw value is returned once at creation time.
  token_hash           CHAR(64)     NOT NULL,
  -- Owning builder account, when the visitor is signed in. NULL = anonymous.
  user_id              CHAR(36)     NULL,
  -- Which product this build is for (NULL on pre-product sessions).
  product_id           CHAR(36)     NULL,
  -- Identity handed over by modfirst.com via the signed handoff token.
  external_customer_id VARCHAR(191) NULL,
  -- Shopper's display name from the handoff token; printed on export sheets.
  external_customer_name VARCHAR(191) NULL,
  external_cart_id     VARCHAR(191) NULL,
  origin               VARCHAR(255) NULL,
  -- 'reopened' = finalized once, now being edited again.
  status               ENUM('draft','finalized','abandoned','reopened') NOT NULL DEFAULT 'draft',
  -- Optimistic-concurrency counter; every accepted mutation bumps it by one.
  revision             INT          NOT NULL DEFAULT 0,
  state                JSON         NOT NULL,
  -- Copies requested of the whole gang sheet (drives the quantity discount).
  quantity             INT          NOT NULL DEFAULT 1,
  name                 VARCHAR(255) NULL,
  expires_at           TIMESTAMP    NOT NULL,
  created_at           TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT gang_sheet_sessions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE KEY gang_sheet_sessions_token_uk (token_hash),
  KEY gang_sheet_sessions_user_idx (user_id, created_at DESC),
  KEY gang_sheet_sessions_expiry_idx (expires_at)
) ENGINE=InnoDB;

-- One row per completed "Add to Cart". Immutable once written: it is the
-- authoritative record the website reads back when building/verifying the cart.
CREATE TABLE IF NOT EXISTS gang_sheet_cart_items (
  id                   CHAR(36)     NOT NULL PRIMARY KEY,
  session_id           CHAR(36)     NOT NULL,
  -- Product the order was priced against (NULL on pre-product orders).
  product_id           CHAR(36)     NULL,
  order_id             VARCHAR(64)  NOT NULL,
  user_id              CHAR(36)     NULL,
  external_customer_id VARCHAR(191) NULL,
  external_cart_id     VARCHAR(191) NULL,
  name                 VARCHAR(255) NOT NULL,
  quantity             INT          NOT NULL DEFAULT 1,
  currency             CHAR(3)      NOT NULL DEFAULT 'USD',
  -- Money is stored in minor units (cents) so no float ever reaches the cart.
  unit_price_cents     INT          NOT NULL DEFAULT 0,
  total_price_cents    INT          NOT NULL DEFAULT 0,
  price_breakdown      JSON         NOT NULL,
  -- Sheet geometry + counts shown on the cart line item.
  metrics              JSON         NOT NULL,
  -- Rendered production files: [{ name, s3Key, format, sizeBytes }]
  artifacts            JSON         NOT NULL,
  -- Full builder state at finalize time, for reprint/support.
  snapshot             JSON         NOT NULL,
  status               ENUM('pending','added','failed') NOT NULL DEFAULT 'pending',
  -- Bumped on every edit + re-finalize of the same order.
  revision             INT          NOT NULL DEFAULT 1,
  edit_token_hash      CHAR(64)     NULL,
  created_at           TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT gang_sheet_cart_items_session_fk FOREIGN KEY (session_id) REFERENCES gang_sheet_sessions (id) ON DELETE CASCADE,
  CONSTRAINT gang_sheet_cart_items_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE KEY gang_sheet_cart_items_order_uk (order_id),
  KEY gang_sheet_cart_items_session_idx (session_id),
  KEY gang_sheet_cart_items_customer_idx (external_customer_id, created_at DESC)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------------
-- Product catalogue (admin-managed pricing)
-- ---------------------------------------------------------------------------
-- One row per sellable gang-sheet product. Width is fixed per product (the roll
-- it prints on); height is chosen from gang_sheet_product_sizes.
CREATE TABLE IF NOT EXISTS gang_sheet_products (
  id                CHAR(36)      NOT NULL PRIMARY KEY,
  slug              VARCHAR(120)  NOT NULL,
  name              VARCHAR(200)  NOT NULL,
  description       TEXT          NULL,
  width_in          DECIMAL(7,3)  NOT NULL,
  dpi               INT           NOT NULL DEFAULT 300,
  -- Formula inputs. A size may override the result with its own price.
  price_per_sq_in   DECIMAL(10,6) NOT NULL DEFAULT 0.014000,
  min_price_cents   INT           NOT NULL DEFAULT 500,
  currency          CHAR(3)       NOT NULL DEFAULT 'USD',
  bleed_in          DECIMAL(6,3)  NOT NULL DEFAULT 0.125,
  safe_zone_in      DECIMAL(6,3)  NOT NULL DEFAULT 0.250,
  active            BOOLEAN       NOT NULL DEFAULT TRUE,
  sort_order        INT           NOT NULL DEFAULT 0,
  created_at        TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY gang_sheet_products_slug_uk (slug),
  KEY gang_sheet_products_active_idx (active, sort_order)
) ENGINE=InnoDB;

-- Allowed heights. `price_cents` NULL = use the product formula; a value = the
-- admin's manual override for that exact size.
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

-- Quantity discount ladder, per product.
CREATE TABLE IF NOT EXISTS gang_sheet_product_tiers (
  id          CHAR(36)     NOT NULL PRIMARY KEY,
  product_id  CHAR(36)     NOT NULL,
  min_qty     INT          NOT NULL,
  discount    DECIMAL(5,4) NOT NULL,     -- 0.15 = 15% off
  created_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT gang_sheet_product_tiers_product_fk
    FOREIGN KEY (product_id) REFERENCES gang_sheet_products (id) ON DELETE CASCADE,
  UNIQUE KEY gang_sheet_product_tiers_uk (product_id, min_qty)
) ENGINE=InnoDB;

-- Uploads indexed by the STOREFRONT's customer id, so a returning shopper sees
-- their past designs even though they are a guest on the builder itself.
CREATE TABLE IF NOT EXISTS gang_sheet_customer_assets (
  id                   CHAR(36)      NOT NULL PRIMARY KEY,
  external_customer_id VARCHAR(191)  NOT NULL,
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

-- Seed data for both tables lives in db/migrations/002_products_and_editing.sql
-- so a fresh install and an upgrade end up with identical rows. Run it after
-- this file:
--   mysql -u root -p gangsheet < db/migrations/002_products_and_editing.sql

-- ---------------------------------------------------------------------------
-- Bootstrap admin: promote a user to admin manually (after they sign up) with:
--   UPDATE users SET role = 'admin' WHERE email = 'you@example.com';
-- Or list an email in ADMIN_EMAILS (see .env.example) to grant admin access
-- without a DB row — useful before the account exists.
-- ---------------------------------------------------------------------------

-- One server-side render of a gang sheet. The render server claims these
-- over an internal HTTP endpoint; it has no database access of its own.
CREATE TABLE IF NOT EXISTS render_jobs (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  -- Order this render belongs to; also the storage prefix the files land under.
  order_id          VARCHAR(64)  NOT NULL,
  -- Session that produced it, when the build came from the storefront.
  session_id        CHAR(36)     NULL,
  user_id           CHAR(36)     NULL,

  -- queued   → waiting for a worker
  -- running  → claimed; `claimed_at` fences a worker that dies mid-render
  -- done     → artifacts are in storage and listed in `artifacts`
  -- failed   → gave up; `error` says why
  status            ENUM('queued','running','done','failed') NOT NULL DEFAULT 'queued',

  -- Everything the renderer needs: sheets, element geometry, asset keys, dpi,
  -- format and the identification strip. Deliberately self-contained, so a job
  -- renders identically whatever the session does afterwards.
  payload           JSON         NOT NULL,
  -- [{ name, format, s3Key, sizeBytes }] once finished.
  artifacts         JSON         NULL,

  progress          TINYINT UNSIGNED NOT NULL DEFAULT 0,
  -- Free-text stage for the shopper's progress bar ("rendering sheet 2 of 3").
  stage             VARCHAR(64)  NULL,
  error             TEXT         NULL,
  attempts          TINYINT UNSIGNED NOT NULL DEFAULT 0,

  -- Identifies the worker holding the claim, for debugging a stuck queue.
  worker_id         VARCHAR(64)  NULL,
  claimed_at        TIMESTAMP    NULL,
  -- Last sign of life from the worker; a running job silent past the timeout
  -- is requeued.
  heartbeat_at      TIMESTAMP    NULL,
  finished_at       TIMESTAMP    NULL,

  created_at        TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  UNIQUE KEY render_jobs_order_uk (order_id),
  -- The claim query: oldest queued job first.
  KEY render_jobs_claim_idx (status, created_at),
  KEY render_jobs_session_idx (session_id),
  KEY render_jobs_stale_idx (status, heartbeat_at)
) ENGINE=InnoDB;
