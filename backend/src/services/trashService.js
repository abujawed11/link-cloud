// Trash: DELETE /api/files/:id only sets files.deleted_at. A trashed file is
// hidden from listings, its share links stop working and it can't be
// streamed, but its rows (state, list entries, links) are kept so a restore
// brings everything back. It still counts against the quota until purged.
// The sweep below permanently deletes files trashed longer than the
// retention period (TRASH_RETENTION_DAYS, default 30).
const pool = require('../config/db');
const env = require('../config/env');
const storage = require('./storageService');
const storyboards = require('../queues/storyboardQueue');

// Removes the file from disk, then its row (cascades to file_state,
// list_items and share_links).
async function purge(file) {
  await storage.removeFile(file.stored_name);
  // Its seek-bar previews too (a job still running notices the row is gone).
  await storyboards.cancelStoryboard(file.id).catch(() => {});
  await storage.removeStoryboard(file.id).catch(() => {});
  await pool.query('DELETE FROM files WHERE id = ?', [file.id]);
}

async function purgeExpired() {
  const [rows] = await pool.query(
    `SELECT id, stored_name FROM files
     WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL ? DAY`,
    [env.trashRetentionDays]
  );
  for (const file of rows) {
    try {
      await purge(file);
    } catch (err) {
      console.error(`Trash sweep: could not purge file ${file.id}:`, err.message);
    }
  }
  if (rows.length > 0) console.log(`Trash sweep: purged ${rows.length} file(s)`);
}

module.exports = { purge, purgeExpired };
