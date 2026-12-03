-- Cloudflare R2 storage (see R2_PLAN.md).
-- storage_location: where the file's bytes live. 'local' = STORAGE_DIR/<stored_name>
-- (every existing row), 'queued' = still local, waiting to be uploaded to R2
-- (e.g. until its storyboard is built), 'uploading' = still served locally while
-- the R2 upload runs, 'r2' = served from R2 at r2_key.
-- r2_keep_local: keep the local copy after the upload ("Copy to R2"); on an
-- 'r2' row it means a local spare still exists.
-- Storyboards: storyboard_location says where the sheets live, storyboard_prefix
-- is their R2 key prefix, and storyboard_manifest replaces reading index.json.
ALTER TABLE files
  ADD COLUMN storage_location ENUM('local','queued','uploading','r2') NOT NULL DEFAULT 'local' AFTER stored_name,
  ADD COLUMN r2_key VARCHAR(255) NULL AFTER storage_location,
  ADD COLUMN r2_uploaded_at TIMESTAMP NULL AFTER r2_key,
  ADD COLUMN r2_error VARCHAR(255) NULL AFTER r2_uploaded_at,
  ADD COLUMN r2_keep_local BOOLEAN NOT NULL DEFAULT FALSE AFTER r2_error,
  ADD COLUMN storyboard_location ENUM('local','r2') NULL AFTER storyboard_error,
  ADD COLUMN storyboard_prefix VARCHAR(255) NULL AFTER storyboard_location,
  ADD COLUMN storyboard_manifest JSON NULL AFTER storyboard_prefix,
  ADD INDEX idx_files_storage (storage_location);
