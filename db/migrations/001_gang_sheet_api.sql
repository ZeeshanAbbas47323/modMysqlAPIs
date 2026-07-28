-- Migration 001 — API v1 gang-sheet sessions + cart items.
--
-- Purely additive: no existing table is altered and no existing column changes
-- type, so the standalone builder keeps working untouched while this runs.
--
-- Apply against an existing database with:
--   mysql -u root -p gangsheet < db/migrations/001_gang_sheet_api.sql
--
-- Fresh installs get these tables from db/schema.sql already; this file exists
-- so deployments that predate the API layer can catch up. Idempotent.

USE gangsheet;

CREATE TABLE IF NOT EXISTS gang_sheet_sessions (
  id                   CHAR(36)     NOT NULL PRIMARY KEY,
  token_hash           CHAR(64)     NOT NULL,
  user_id              CHAR(36)     NULL,
  external_customer_id VARCHAR(191) NULL,
  external_cart_id     VARCHAR(191) NULL,
  origin               VARCHAR(255) NULL,
  status               ENUM('draft','finalized','abandoned') NOT NULL DEFAULT 'draft',
  revision             INT          NOT NULL DEFAULT 0,
  state                JSON         NOT NULL,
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

CREATE TABLE IF NOT EXISTS gang_sheet_cart_items (
  id                   CHAR(36)     NOT NULL PRIMARY KEY,
  session_id           CHAR(36)     NOT NULL,
  order_id             VARCHAR(64)  NOT NULL,
  user_id              CHAR(36)     NULL,
  external_customer_id VARCHAR(191) NULL,
  external_cart_id     VARCHAR(191) NULL,
  name                 VARCHAR(255) NOT NULL,
  quantity             INT          NOT NULL DEFAULT 1,
  currency             CHAR(3)      NOT NULL DEFAULT 'USD',
  unit_price_cents     INT          NOT NULL DEFAULT 0,
  total_price_cents    INT          NOT NULL DEFAULT 0,
  price_breakdown      JSON         NOT NULL,
  metrics              JSON         NOT NULL,
  artifacts            JSON         NOT NULL,
  snapshot             JSON         NOT NULL,
  status               ENUM('pending','added','failed') NOT NULL DEFAULT 'pending',
  created_at           TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT gang_sheet_cart_items_session_fk FOREIGN KEY (session_id) REFERENCES gang_sheet_sessions (id) ON DELETE CASCADE,
  CONSTRAINT gang_sheet_cart_items_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE KEY gang_sheet_cart_items_order_uk (order_id),
  KEY gang_sheet_cart_items_session_idx (session_id),
  KEY gang_sheet_cart_items_customer_idx (external_customer_id, created_at DESC)
) ENGINE=InnoDB;

-- Housekeeping: expired draft sessions carry no value once abandoned. Run this
-- from cron (or an app-level job) to keep the table small.
--   DELETE FROM gang_sheet_sessions
--    WHERE status IN ('draft', 'abandoned') AND expires_at < NOW();
