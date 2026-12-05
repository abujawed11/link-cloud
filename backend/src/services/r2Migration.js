// Moving files that already exist to R2 by hand (see R2_PLAN.md section 8).
// Used by the web app's routes (a user's own files) and by the admin CLI
// (src/scripts/r2Migrate.js, any user). Nothing here runs on its own.
//
// Uploads go through the normal R2 upload queue (workers/r2UploadWorker.js),
// so they get the same verify-then-delete safety, retries and progress.
//   Move = upload, verify, delete the local copy
//   Copy = upload, verify, keep the local copy (r2_keep_local = 1)
const fs = require('fs');
const pool = require('../config/db');
const storage = require('./storageService');
const r2 = require('./r2Service');
// Loaded on first use: listing files (the CLI's --dry-run) must not need Redis.
const r2Uploads = () => require('../queues/r2UploadQueue');
const storyboardService = () => require('./storyboardService');

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

function assertConfigured() {
  if (!r2.isConfigured()) throw httpError(503, 'Cloud storage (R2) is not set up on this server');
}

async function localFileExists(storedName) {
  try {
    const stat = await fs.promises.stat(storage.filePath(storedName));
    return stat.isFile();
  } catch {
    return false;
  }
}

const ROW_COLUMNS = `id, user_id, original_name, display_name, stored_name, size_bytes, deleted_at,
                     storage_location, r2_key, r2_keep_local, r2_error,
                     storyboard_status, storyboard_location`;

/**
 * Queues files for R2. `keepLocal` = Copy instead of Move. `userId` limits it
 * to one user's files (always set by the web routes). Resolves to
 * { queued: [ids], skipped: [{ id, reason }] }.
 * - 'local': queued (only if the local file is really there).
 * - 'queued' / 'uploading': the Move/Copy choice is updated; the running job
 *   reads it again before deciding whether to delete the local copy.
 * - 'r2', trashed, missing, someone else's: skipped with a reason.
 */
async function queueFiles(ids, { keepLocal = false, userId = null } = {}) {
  assertConfigured();
  const clean = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const result = { queued: [], skipped: [] };
  if (clean.length === 0) return result;

  const [rows] = await pool.query(
    `SELECT ${ROW_COLUMNS} FROM files WHERE id IN (?)${userId != null ? ' AND user_id = ?' : ''}`,
    userId != null ? [clean, userId] : [clean]
  );
  const byId = new Map(rows.map((r) => [r.id, r]));

  for (const id of clean) {
    const file = byId.get(id);
    if (!file) {
      result.skipped.push({ id, reason: 'not found' });
    } else if (file.deleted_at) {
      result.skipped.push({ id, reason: 'in the Trash' });
    } else if (file.storage_location === 'r2') {
      result.skipped.push({ id, reason: 'already on R2' });
    } else if (file.storage_location === 'queued' || file.storage_location === 'uploading') {
      await pool.query('UPDATE files SET r2_keep_local = ? WHERE id = ?', [keepLocal ? 1 : 0, id]);
      if (file.storage_location === 'queued') await r2Uploads().addJob(id); // in case its job was lost
      result.queued.push(id);
    } else if (!(await localFileExists(file.stored_name))) {
      // Reported, never marked as uploaded.
      await pool.query("UPDATE files SET r2_error = 'Local file is missing' WHERE id = ?", [id]);
      result.skipped.push({ id, reason: 'local file is missing' });
    } else if (await r2Uploads().enqueueUpload(id, { keepLocal })) {
      result.queued.push(id);
    } else {
      result.skipped.push({ id, reason: 'already queued' });
    }
  }
  return result;
}

/** Files on R2 that still have a local spare (r2_keep_local), for "delete local copies". */
async function filesWithLocalCopy({ userId = null, ids = null, limit = null } = {}) {
  const where = ["storage_location = 'r2'", 'r2_keep_local = 1', 'deleted_at IS NULL'];
  const params = [];
  if (userId != null) {
    where.push('user_id = ?');
    params.push(userId);
  }
  if (ids && ids.length) {
    where.push('id IN (?)');
    params.push(ids);
  }
  let sql = `SELECT ${ROW_COLUMNS} FROM files WHERE ${where.join(' AND ')} ORDER BY id`;
  if (limit) {
    sql += ' LIMIT ?';
    params.push(Number(limit));
  }
  const [rows] = await pool.query(sql, params);
  return rows;
}

/** Every local, non-trashed file of a user (or of everyone if userId is null), oldest first. */
async function localFiles({ userId = null, ids = null, limit = null } = {}) {
  const where = ["storage_location = 'local'", 'deleted_at IS NULL'];
  const params = [];
  if (userId != null) {
    where.push('user_id = ?');
    params.push(userId);
  }
  if (ids && ids.length) {
    where.push('id IN (?)');
    params.push(ids);
  }
  let sql = `SELECT ${ROW_COLUMNS} FROM files WHERE ${where.join(' AND ')} ORDER BY id`;
  if (limit) {
    sql += ' LIMIT ?';
    params.push(Number(limit));
  }
  const [rows] = await pool.query(sql, params);
  return rows;
}

/**
 * Deletes the local spare of a file that is on R2 ("Delete local copy"). Only
 * after checking that R2 really has the whole file. Throws a 4xx/5xx error
 * with a readable message otherwise.
 */
async function deleteLocalCopy(file) {
  if (file.storage_location !== 'r2' || !file.r2_key) {
    throw httpError(409, 'This file is not on R2 yet, so its local copy is the only one');
  }
  assertConfigured();
  let head;
  try {
    head = await r2.headObject(file.r2_key);
  } catch (err) {
    throw httpError(502, `Could not check the R2 copy: ${err.message}`);
  }
  if (!head || head.size !== Number(file.size_bytes)) {
    throw httpError(409, 'The R2 copy could not be verified, so the local copy was kept');
  }
  await storage.removeFile(file.stored_name);
  await pool.query('UPDATE files SET r2_keep_local = 0 WHERE id = ?', [file.id]);
  return { deleted: true };
}

/** Storage totals for a user (or everyone): what is still on local disk and what is on R2. */
async function summary(userId = null) {
  const [rows] = await pool.query(
    `SELECT storage_location AS loc, COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes,
            SUM(storage_location = 'r2' AND r2_keep_local = 1) AS spares,
            SUM(storage_location = 'local' AND r2_error IS NOT NULL) AS errors
     FROM files WHERE deleted_at IS NULL${userId != null ? ' AND user_id = ?' : ''}
     GROUP BY storage_location`,
    userId != null ? [userId] : []
  );
  const out = {
    local: { count: 0, bytes: 0, failed: 0 },
    uploading: { count: 0, bytes: 0 },
    r2: { count: 0, bytes: 0, with_local_copy: 0 },
    r2_configured: r2.isConfigured(),
  };
  for (const r of rows) {
    const n = Number(r.n);
    const bytes = Number(r.bytes);
    if (r.loc === 'local') Object.assign(out.local, { count: n, bytes, failed: Number(r.errors) || 0 });
    else if (r.loc === 'r2') Object.assign(out.r2, { count: n, bytes, with_local_copy: Number(r.spares) || 0 });
    else {
      out.uploading.count += n;
      out.uploading.bytes += bytes;
    }
  }
  return out;
}

/**
 * Files on R2 whose storyboard is still on local disk (made before storyboards
 * could live on R2): moves each storyboard to R2. Used by the CLI's --storyboards.
 */
async function moveStoryboards({ userId = null, ids = null, limit = null, dryRun = false, log = () => {} } = {}) {
  const where = [
    "storage_location = 'r2'",
    "storyboard_status = 'ready'",
    "(storyboard_location IS NULL OR storyboard_location = 'local')",
  ];
  const params = [];
  if (userId != null) {
    where.push('user_id = ?');
    params.push(userId);
  }
  if (ids && ids.length) {
    where.push('id IN (?)');
    params.push(ids);
  }
  let sql = `SELECT id FROM files WHERE ${where.join(' AND ')} ORDER BY id`;
  if (limit) {
    sql += ' LIMIT ?';
    params.push(Number(limit));
  }
  const [rows] = await pool.query(sql, params);
  const result = { moved: 0, failed: 0, candidates: rows.length };
  if (dryRun) return result;
  for (const row of rows) {
    try {
      const out = await storyboardService().moveToR2(row.id);
      if (out.moved) {
        result.moved += 1;
        log(`storyboard ${row.id}: moved to ${out.prefix}`);
      }
    } catch (err) {
      result.failed += 1;
      log(`storyboard ${row.id}: FAILED ${err.message}`);
    }
  }
  return result;
}

module.exports = {
  assertConfigured,
  localFileExists,
  queueFiles,
  localFiles,
  filesWithLocalCopy,
  deleteLocalCopy,
  summary,
  moveStoryboards,
};
