-- Adds HLS stream jobs (sent from AJBrowser's "Send to Link Cloud"):
-- `kind` says which downloader runs the job, `title` is the name to save the
-- result under (an HLS playlist URL has no useful filename of its own).
-- The request headers and cookies a stream needs are deliberately NOT stored
-- here: they live only in the queue job's data and are wiped when it ends.
ALTER TABLE jobs
  ADD COLUMN kind ENUM('http','hls') NOT NULL DEFAULT 'http' AFTER user_id,
  ADD COLUMN title VARCHAR(512) NULL AFTER url;
