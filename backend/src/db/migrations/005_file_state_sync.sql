-- Phase 2 of link-cloud-windows/docs/feature-roadmap.md: watch state on the server.
-- progress_updated_at is the CLIENT's time of the last resume-point write
-- (clamped to the server's clock), used for last-write-wins so an older
-- offline write can't overwrite a newer one. updated_at stays the server's
-- own "row changed" time.
ALTER TABLE file_state
  ADD COLUMN progress_updated_at DATETIME(3) NULL AFTER last_watched_at;
