-- Uploads from the user's own device (web app "Upload", later AJBrowser).
-- A file goes up in pieces; `received_bytes` is how far it got, so an upload
-- that was interrupted continues from there. While it is unfinished its full
-- `size_bytes` is reserved against the user's quota. Once complete it becomes
-- a normal `files` row (file_id) and the upload row is kept only as history
-- until the stale-upload sweep removes it.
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
