-- External subtitle files (.srt/.ass/.ssa/.vtt) the user loaded in a player,
-- kept on the server so every device gets them without loading them again.
-- The file itself lives on local disk at
-- storage/.subtitles/<file_id>/<id>.<format>. `selected` marks the one the
-- player turns on by itself (at most one per file).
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
