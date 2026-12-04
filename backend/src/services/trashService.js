// Trash: DELETE /api/files/:id only sets files.deleted_at. A trashed file is
// hidden from listings, its share links stop working and it can't be
// streamed, but its rows (state, list entries, links) are kept so a restore
// brings everything back. It still counts against the quota until purged.
// The sweep below permanently deletes files trashed longer than the
// retention period (TRASH_RETENTION_DAYS, default 30).
const pool = require('../config/db');
const env = require('../config/env');
const storage = require('./storageService');
const r2 = require('./r2Service');
const storyboards = require('../queues/storyboardQueue');
const mediaInfo = require('../queues/mediaInfoQueue');
const r2Uploads = require('../queues/r2UploadQueue');

/**
 * Deletes a file for good: its R2 object and R2 storyboard images, the local
 * file and local storyboard, then its row (cascades to file_state, list_items
 * and share_links). `file` needs at least { id }.
 *
 * If R2 can't be reached, this throws before anything is deleted, and the
 * file stays in the Trash for the next attempt. Otherwise the R2 objects
 * would be left behind with no row pointing at them. An upload still running
 * finds the row gone afterwards and deletes the object it made.
 */
async function purge(file) {
  const [rows] = await pool.query(
    'SELECT id, stored_name, r2_key, storyboard_location, storyboard_prefix, thumb_location, thumb_key FROM files WHERE id = ?',
    [file.id]
  );
  const row = rows[0];
  if (!row) return;

  // Stop work queued for it first (a job already running notices the row is gone).
  await r2Uploads.cancelUpload(row.id).catch(() => {});
  await storyboards.cancelStoryboard(row.id).catch(() => {});
  await mediaInfo.cancelMediaInfo(row.id).catch(() => {});

  // r2_key can be set on a row that isn't 'r2' (an upload that failed after
  // its object was written), so check the key, not storage_location.
  if (row.r2_key || row.storyboard_location === 'r2' || row.storyboard_prefix || row.thumb_key) {
    try {
      if (row.r2_key) await r2.deleteObject(row.r2_key);
      // Every storyboard version of this file, not just the current prefix.
      if (row.storyboard_location === 'r2' || row.storyboard_prefix) {
        await r2.deletePrefix(`storyboards/${Number(row.id)}/`);
      }
      // Every thumbnail version too.
      if (row.thumb_key) await r2.deletePrefix(`thumbnails/${Number(row.id)}/`);
    } catch (err) {
      throw Object.assign(new Error(`Could not delete the file from cloud storage: ${err.message}`), { status: 502, expose: true });
    }
  }

  await storage.removeFile(row.stored_name);
  await storage.removeStoryboard(row.id).catch(() => {});
  await storage.removeThumbnail(row.id).catch(() => {});
  await pool.query('DELETE FROM files WHERE id = ?', [row.id]);
}

/**
 * After files come back from the Trash: any that were waiting for their R2
 * upload when trashed (the upload job skips trashed files) are queued again.
 * Never throws; the next worker start would pick them up anyway.
 */
async function afterRestore(ids) {
  if (!ids || ids.length === 0) return;
  try {
    const [rows] = await pool.query(
      "SELECT id FROM files WHERE id IN (?) AND deleted_at IS NULL AND storage_location IN ('queued', 'uploading')",
      [ids]
    );
    for (const row of rows) await r2Uploads.addJob(row.id).catch(() => {});
  } catch (err) {
    console.error('R2: could not re-queue restored files:', err.message);
  }
}

async function purgeExpired() {
  const [rows] = await pool.query(
    `SELECT id FROM files
     WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL ? DAY`,
    [env.trashRetentionDays]
  );
  let purged = 0;
  for (const file of rows) {
    try {
      await purge(file);
      purged += 1;
    } catch (err) {
      console.error(`Trash sweep: could not purge file ${file.id}:`, err.message);
    }
  }
  if (purged > 0) console.log(`Trash sweep: purged ${purged} file(s)`);
}

module.exports = { purge, purgeExpired, afterRestore };
