-- Seek-bar preview thumbnails ("storyboards"), see
-- link-cloud-windows/docs/seek-preview-thumbnails.md.
-- The images live on disk in storage/.storyboards/<file id>/; these columns
-- track whether they exist yet and how far generation has got, so both apps
-- can show progress and offer "Generate now".
ALTER TABLE files
  ADD COLUMN storyboard_status ENUM('none','queued','processing','ready','failed')
      NOT NULL DEFAULT 'none' AFTER deleted_at,
  ADD COLUMN storyboard_progress TINYINT UNSIGNED NOT NULL DEFAULT 0 AFTER storyboard_status,
  ADD COLUMN storyboard_error VARCHAR(255) NULL AFTER storyboard_progress;
