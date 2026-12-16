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
const libraryEvents = require('./libraryEvents');

/**
 * Deletes a file for good: its R2 object and R2 storyboard images, the local
 * file and local storyboard, then its row (cascades to file_state, list_items
 * and share_links). `file` needs at least { id }.
 *
 * If R2 can't be reached, this throws before anything is deleted, and the
 * file stays in the Trash for the next attempt. Otherwise the R2 objects
 * would be left behind with no row pointing at them. An upload still running
 * finds the row gone afterwards and deletes the object it made.
 *
 * Sends a `removed`/`delete` library event unless `notify` is false; callers
 * purging many files pass false and send one event with every id instead
 * (see notifyDeleted). Returns { id, user_id } when a row was deleted, else null.
 */
async function purge(file, { notify = true } = {}) {
  const [rows] = await pool.query(
    'SELECT id, user_id, stored_name, r2_key, storyboard_location, storyboard_prefix, thumb_location, thumb_key FROM files WHERE id = ?',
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
  await storage.removeSubtitles(row.id).catch(() => {});
  await pool.query('DELETE FROM files WHERE id = ?', [row.id]);
  if (notify) notifyDeleted([row]);
  return { id: row.id, user_id: row.user_id };
}

/** One `removed`/`delete` library event per user for purged rows ({ id, user_id }). Never throws. */
function notifyDeleted(purged) {
  const byUser = new Map();
  for (const p of purged) {
    if (!p) continue;
    if (!byUser.has(p.user_id)) byUser.set(p.user_id, []);
    byUser.get(p.user_id).push(p.id);
  }
  for (const [userId, ids] of byUser) {
    libraryEvents.publish({ user_id: userId, type: 'removed', file_ids: ids, reason: 'delete' });
  }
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
  const purged = [];
  for (const file of rows) {
    try {
      const done = await purge(file, { notify: false });
      if (done) purged.push(done);
    } catch (err) {
      console.error(`Trash sweep: could not purge file ${file.id}:`, err.message);
    }
  }
  notifyDeleted(purged);
  if (purged.length > 0) console.log(`Trash sweep: purged ${purged.length} file(s)`);
}

module.exports = { purge, purgeExpired, afterRestore, notifyDeleted };
