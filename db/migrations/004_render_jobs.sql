-- Migration 004 — server-side rendering queue.
--
-- Rasterising a gang sheet used to happen in the shopper's browser, where a
-- heavy sheet took 10–25 minutes on a low-end laptop and was effectively
-- impossible on a phone. A dedicated render server now does the work; this
-- table is the hand-off between the two.
--
-- The render server never touches this table directly. It polls the app over
-- an internal HTTP endpoint, so MySQL stays closed to every host but the app
-- server itself.
--
--   mysql -u root -p gangsheet < db/migrations/004_render_jobs.sql
--
-- Additive and idempotent.

USE gangsheet;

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
