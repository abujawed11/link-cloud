-- Library features for the Windows player (link-cloud-windows/docs/feature-roadmap.md, section 3).
-- Everything the roadmap needs, in one migration; the endpoints using it are
-- added phase by phase:
--   Phase 1: files.display_name / files.deleted_at (rename, Trash), share_links
--   Phase 2: file_state (resume point, watched, favourite)
--   Phase 4: lists, list_items (collections, playlists)

-- Per-file user state. Files belong to exactly one user (files.user_id), so file_id is the key.
CREATE TABLE IF NOT EXISTS file_state (
  file_id         INT UNSIGNED NOT NULL PRIMARY KEY,
  position_ms     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  duration_ms     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  watched         TINYINT(1) NOT NULL DEFAULT 0,
  favorite        TINYINT(1) NOT NULL DEFAULT 0,
  last_watched_at TIMESTAMP NULL,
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

-- Rename (display only; the file on disk keeps its name) and Trash.
ALTER TABLE files
  ADD COLUMN display_name VARCHAR(512) NULL AFTER original_name,
  ADD COLUMN deleted_at   TIMESTAMP NULL,
  ADD INDEX idx_files_user_deleted (user_id, deleted_at);
