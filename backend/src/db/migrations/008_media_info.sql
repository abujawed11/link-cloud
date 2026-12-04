-- Library thumbnails ("posters") and media info, made once per file by the
-- media-info job (services/mediaInfoService.js), see
-- link-cloud-windows/docs/library-thumbnails.md.
-- media_status: whether the job has run. media_info: what ffprobe found
-- (resolution, codecs, audio/subtitle languages) as JSON. duration_ms is its
-- own column so lists can sort by length. The thumbnail lives on local disk
-- (storage/.thumbnails/<id>.jpg) or on R2 at thumb_key; thumb_generated_at
-- changes on every regeneration, so clients use it in their cache keys.
-- Existing rows start as 'none'; the worker backfills them at startup.
ALTER TABLE files
  ADD COLUMN media_status ENUM('none','queued','processing','ready','failed')
      NOT NULL DEFAULT 'none' AFTER storyboard_manifest,
  ADD COLUMN media_error VARCHAR(255) NULL AFTER media_status,
  ADD COLUMN media_info JSON NULL AFTER media_error,
  ADD COLUMN duration_ms BIGINT UNSIGNED NULL AFTER media_info,
  ADD COLUMN thumb_location ENUM('local','r2') NULL AFTER duration_ms,
  ADD COLUMN thumb_key VARCHAR(255) NULL AFTER thumb_location,
  ADD COLUMN thumb_generated_at TIMESTAMP NULL AFTER thumb_key,
  ADD INDEX idx_files_media_status (media_status);
