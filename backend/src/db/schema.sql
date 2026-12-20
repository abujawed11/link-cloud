CREATE DATABASE IF NOT EXISTS link_cloud CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE link_cloud;

CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('admin','user') NOT NULL DEFAULT 'user',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS files (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  original_name VARCHAR(512) NOT NULL,
  -- Name shown in the apps and used for downloads; NULL = original_name (see migrations/004).
  display_name VARCHAR(512) NULL,
  -- Show set by hand (see migrations/010): NULL = from the name, '' = not in any show.
  series_name VARCHAR(200) NULL,
  series_season SMALLINT UNSIGNED NULL,
  series_episode SMALLINT UNSIGNED NULL,
  stored_name VARCHAR(255) NOT NULL UNIQUE,
  -- Where the bytes live (see migrations/007): 'local' = STORAGE_DIR/<stored_name>,
  -- 'queued' = local, waiting for its R2 upload, 'uploading' = still served
  -- locally while the R2 upload runs, 'r2' = at r2_key.
  storage_location ENUM('local','queued','uploading','r2') NOT NULL DEFAULT 'local',
  r2_key VARCHAR(255) NULL,
  r2_uploaded_at TIMESTAMP NULL,
  r2_error VARCHAR(255) NULL,
  -- Keep the local copy after uploading ("Copy to R2"); on an 'r2' row, a local spare exists.
  r2_keep_local BOOLEAN NOT NULL DEFAULT FALSE,
  size_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
  mime_type VARCHAR(255) NULL,
  source_url TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Set while the file is in the Trash; purged after the retention period.
  deleted_at TIMESTAMP NULL,
  -- Seek-bar preview thumbnails (see migrations/006): files on disk in
  -- storage/.storyboards/<id>/, these track their generation.
  storyboard_status ENUM('none','queued','processing','ready','failed') NOT NULL DEFAULT 'none',
  storyboard_progress TINYINT UNSIGNED NOT NULL DEFAULT 0,
  storyboard_error VARCHAR(255) NULL,
  -- Where the sheets live ('local' or 'r2'), their R2 key prefix, and the
  -- manifest (replaces reading index.json from disk).
  storyboard_location ENUM('local','r2') NULL,
  storyboard_prefix VARCHAR(255) NULL,
  storyboard_manifest JSON NULL,
  -- Library thumbnail + media info (see migrations/008): made once per file
  -- by the media-info job. The thumbnail is storage/.thumbnails/<id>.jpg
  -- ('local') or thumb_key on R2.
  media_status ENUM('none','queued','processing','ready','failed') NOT NULL DEFAULT 'none',
  media_error VARCHAR(255) NULL,
  media_info JSON NULL,
  duration_ms BIGINT UNSIGNED NULL,
  thumb_location ENUM('local','r2') NULL,
  thumb_key VARCHAR(255) NULL,
  thumb_generated_at TIMESTAMP NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_files_user_deleted (user_id, deleted_at),
  INDEX idx_files_storage (storage_location),
  INDEX idx_files_media_status (media_status)
);

CREATE TABLE IF NOT EXISTS jobs (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  -- 'http': a single file. 'hls': a stream sent from AJBrowser (see migrations/002_hls_jobs.sql).
  kind ENUM('http','hls') NOT NULL DEFAULT 'http',
  url TEXT NOT NULL,
  -- Name to save an HLS result under; NULL for plain downloads.
  title VARCHAR(512) NULL,
  -- 'processing': a stream's pieces are all downloaded and being joined / remuxed (migrations/011).
  status ENUM('queued','downloading','processing','paused','done','failed','cancelled') NOT NULL DEFAULT 'queued',
  progress TINYINT UNSIGNED NOT NULL DEFAULT 0,
  bytes_downloaded BIGINT UNSIGNED NOT NULL DEFAULT 0,
  bytes_total BIGINT UNSIGNED NULL,
  error TEXT NULL,
  file_id INT UNSIGNED NULL,
  -- The on-disk partial file while status = 'paused', so a resume can append
  -- to it instead of starting over. Cleared once the job finishes or is
  -- cancelled outright.
  partial_stored_name VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE SET NULL
);

-- Uploads from the user's own device, sent in resumable pieces (see migrations/003_uploads.sql).
CREATE TABLE IF NOT EXISTS uploads (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  upload_key CHAR(32) NOT NULL UNIQUE,
  original_name VARCHAR(512) NOT NULL,
  size_bytes BIGINT UNSIGNED NOT NULL,
  received_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
  mime_type VARCHAR(255) NULL,
  status ENUM('uploading','done') NOT NULL DEFAULT 'uploading',
  file_id INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE SET NULL,
  INDEX idx_uploads_user_status (user_id, status)
);

-- Library features for the Windows player (see migrations/004_library_features.sql).
-- Per-file user state. Files belong to exactly one user (files.user_id), so file_id is the key.
CREATE TABLE IF NOT EXISTS file_state (
  file_id         INT UNSIGNED NOT NULL PRIMARY KEY,
  position_ms     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  duration_ms     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  watched         TINYINT(1) NOT NULL DEFAULT 0,
  favorite        TINYINT(1) NOT NULL DEFAULT 0,
  last_watched_at TIMESTAMP NULL,
  progress_updated_at DATETIME(3) NULL, -- client time of the last resume-point write (last-write-wins)
  updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
);

-- Collections (unordered) and playlists (ordered) share one table.
CREATE TABLE IF NOT EXISTS lists (
  id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id       INT UNSIGNED NOT NULL,
  kind          ENUM('collection','playlist') NOT NULL,
  name          VARCHAR(200) NOT NULL,
  description   VARCHAR(1000) NULL,
  cover_file_id INT UNSIGNED NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (cover_file_id) REFERENCES files(id) ON DELETE SET NULL,
  UNIQUE KEY uq_lists_user_kind_name (user_id, kind, name)
);

CREATE TABLE IF NOT EXISTS list_items (
  list_id  INT UNSIGNED NOT NULL,
  file_id  INT UNSIGNED NOT NULL,
  position INT UNSIGNED NOT NULL DEFAULT 0,
  added_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (list_id, file_id),
  FOREIGN KEY (list_id) REFERENCES lists(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
  INDEX idx_list_items_order (list_id, position)
);

-- Share links: one file, expiring, revocable. Only sha256(token) is stored;
-- the raw token exists only in the URL handed to the user.
CREATE TABLE IF NOT EXISTS share_links (
  id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id        INT UNSIGNED NOT NULL,
  file_id        INT UNSIGNED NOT NULL,
  token_hash     CHAR(64) NOT NULL UNIQUE,
  allow_download TINYINT(1) NOT NULL DEFAULT 1,
  expires_at     TIMESTAMP NULL,
  revoked_at     TIMESTAMP NULL,
  hits           INT UNSIGNED NOT NULL DEFAULT 0,
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
  INDEX idx_share_links_file (file_id)
);

-- External subtitle files loaded in a player (see migrations/009). The file
-- is storage/.subtitles/<file_id>/<id>.<format>; `selected` = turned on by itself.
CREATE TABLE IF NOT EXISTS file_subtitles (
  id         INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  file_id    INT UNSIGNED NOT NULL,
  label      VARCHAR(255) NOT NULL,
  format     ENUM('srt','ass','ssa','vtt') NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  selected   TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
  INDEX idx_file_subtitles_file (file_id)
);

-- Tracks which files in db/migrations/ have been applied (see db/migrate.js).
CREATE TABLE IF NOT EXISTS schema_migrations (
  id VARCHAR(255) PRIMARY KEY,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
