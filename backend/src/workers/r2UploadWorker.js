// Moves finished files to Cloudflare R2 (see R2_PLAN.md). Started from the
// download worker process (workers/downloadWorker.js), like the storyboard
// worker, so no extra PM2/systemd entry is needed.
//
// One job, for one files row at storage_location 'queued':
//   1. a video whose storyboard is still queued/processing waits (FFmpeg needs the local file)
//   2. storage_location = 'uploading'   (still served from local disk)
//   3. multipart upload to files/<id>/<uuid><ext>
//   4. HeadObject: size must equal size_bytes, else the object is deleted and the attempt fails
//   5. storage_location = 'r2'          (from here on it is served from R2)
//   6. delete the local copy, unless r2_keep_local
// Step 5 always comes before step 6, so a request that still finds the row at
// 'local' or 'uploading' can fall back to R2 when the local file is gone.
const path = require('path');
const fs = require('fs');
const { Worker, DelayedError, UnrecoverableError } = require('bullmq');
const { connection } = require('../config/redis');
const pool = require('../config/db');
const env = require('../config/env');
const { QUEUE_NAME, PENDING_STATES, getUploadJob, addJob } = require('../queues/r2UploadQueue');
const storage = require('../services/storageService');
const r2 = require('../services/r2Service');
const storyboardService = require('../services/storyboardService');
const { guessMime } = require('../utils/mimeGuess');

// How often a video's upload checks again whether its storyboard is done.
// storyboardService also promotes the job the moment the storyboard finishes.
const STORYBOARD_WAIT_MS = 60 * 1000;

// Upload progress events: at most this often, like downloadService.js.
const EVENT_INTERVAL_MS = 500;
const SPEED_WINDOW_MS = 5000; // sliding window for the reported speed

let shuttingDown = false;
const running = new Map(); // fileId -> AbortController

class PermanentError extends Error {}

const setRow = (fileId, fields, onlyIfIn) => {
  const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
  const where = onlyIfIn ? ` AND storage_location IN (${onlyIfIn.map(() => '?').join(', ')})` : '';
  return pool.query(`UPDATE files SET ${sets} WHERE id = ?${where}`, [
    ...Object.values(fields),
    fileId,
    ...(onlyIfIn || []),
  ]);
};

async function upload(bullJob, token) {
  const fileId = Number(bullJob.data.fileId);
  const [rows] = await pool.query(
    `SELECT id, user_id, stored_name, original_name, mime_type, size_bytes, deleted_at,
            storage_location, r2_key, r2_keep_local, storyboard_status
     FROM files WHERE id = ?`,
    [fileId]
  );
  const file = rows[0];
  if (!file) return { skipped: 'file no longer exists' };
  if (file.storage_location === 'r2') return { skipped: 'already on R2' };
  if (file.storage_location === 'local') return { skipped: 'no longer queued' };
  if (file.deleted_at) {
    // Stays 'queued'; restoring it from the Trash queues it again.
    await setRow(file.id, { storage_location: 'queued' }, ['uploading']);
    return { skipped: 'file is in the Trash' };
  }

  if (file.storyboard_status === 'queued' || file.storyboard_status === 'processing') {
    // Not an attempt: wait without using one up.
    await bullJob.moveToDelayed(Date.now() + STORYBOARD_WAIT_MS, token);
    throw new DelayedError();
  }

  const push = (status, progress, error = null, extra = {}) =>
    bullJob
      .updateProgress({ file_id: file.id, user_id: file.user_id, status, progress, error, ...extra })
      .catch(() => {});

  const localPath = storage.filePath(file.stored_name);
  const size = Number(file.size_bytes);
  let stat;
  try {
    stat = await fs.promises.stat(localPath);
  } catch {
    throw new PermanentError('Local file is missing, so it cannot be uploaded');
  }
  if (stat.size !== size) {
    throw new PermanentError(`Local file is ${stat.size} bytes but the database says ${size}`);
  }

  // An earlier attempt's key is reused: the new upload simply replaces it.
  const key = file.r2_key || storage.newR2Key(file.id, path.extname(file.stored_name));
  const [claimed] = await setRow(
    file.id,
    { storage_location: 'uploading', r2_key: key, r2_error: null },
    ['queued', 'uploading']
  );
  if (claimed.affectedRows === 0) return { skipped: 'no longer queued' };
  await push('uploading', 0);

  const controller = new AbortController();
  running.set(file.id, controller);
  const started = Date.now();
  try {
    // The SDK reports once per finished part (R2_PART_SIZE_MB), not per byte:
    // checked in @aws-sdk/lib-storage 3.1184.0 on Node. Report one decimal, at
    // most every EVENT_INTERVAL_MS, with the speed over a sliding window.
    // Capped at 99.9: only the final push('r2', 100) says 100.
    let lastEvent = 0;
    const samples = [{ at: started, bytes: 0 }];
    const speedBps = (loaded, now) => {
      samples.push({ at: now, bytes: loaded });
      while (samples.length > 1 && now - samples[0].at > SPEED_WINDOW_MS) samples.shift();
      const span = now - samples[0].at;
      return span > 250 ? Math.max(0, Math.round(((loaded - samples[0].bytes) / span) * 1000)) : 0;
    };
    await r2.uploadFile(localPath, key, {
      contentType: guessMime(file.mime_type, file.original_name) || 'application/octet-stream',
      abortController: controller,
      onProgress: (loaded, total) => {
        const now = Date.now();
        const speed = speedBps(loaded, now);
        if (now - lastEvent < EVENT_INTERVAL_MS) return;
        lastEvent = now;
        const pct = total ? Math.min(99.9, Math.round((loaded / total) * 1000) / 10) : 0;
        push('uploading', pct, null, { bytes_uploaded: loaded, bytes_total: total, speed_bps: speed });
      },
    });
  } finally {
    running.delete(file.id);
  }

  const head = await r2.headObject(key);
  if (!head || head.size !== size) {
    await r2.deleteObject(key).catch(() => {});
    throw new Error(`R2 has ${head ? head.size : 'no'} bytes for this file, expected ${size}`);
  }

  const [done] = await pool.query(
    `UPDATE files SET storage_location = 'r2', r2_uploaded_at = NOW(), r2_error = NULL
     WHERE id = ? AND storage_location = 'uploading' AND r2_key = ?`,
    [file.id, key]
  );
  if (done.affectedRows === 0) {
    // Deleted for good while uploading (or reset by hand): the object is nobody's.
    const [still] = await pool.query('SELECT storage_location, r2_key FROM files WHERE id = ?', [file.id]);
    if (!still[0] || still[0].r2_key !== key) await r2.deleteObject(key).catch(() => {});
    return { skipped: still[0] ? 'state changed while uploading' : 'file was deleted while uploading' };
  }

  // Read again: "Copy to R2" may have been chosen while it was uploading.
  const [latest] = await pool.query('SELECT r2_keep_local FROM files WHERE id = ?', [file.id]);
  let localKept = !!latest[0]?.r2_keep_local;
  if (!localKept) {
    try {
      await storage.removeFile(file.stored_name);
    } catch (err) {
      // Served from R2 either way; record that a local spare is still there.
      console.warn(`R2: file ${file.id} uploaded, but the local copy could not be deleted: ${err.message}`);
      await setRow(file.id, { r2_keep_local: 1 }).catch(() => {});
      localKept = true;
    }
  }

  // Its seek-bar previews follow it (a storyboard made while the video was
  // 'queued' is already on R2; this covers one made earlier). Not fatal.
  await storyboardService.moveToR2(file.id).catch((err) =>
    console.warn(`R2: file ${file.id} storyboard stays on local disk: ${err.message}`)
  );

  await push('r2', 100);
  const secs = Math.max(1, Math.round((Date.now() - started) / 1000));
  console.log(
    `R2: file ${file.id} uploaded (${(size / 1048576).toFixed(1)} MB in ${secs}s)` +
      (localKept ? ', local copy kept' : ', local copy deleted')
  );
  return { key, size, localKept };
}

async function processJob(bullJob, token) {
  const fileId = Number(bullJob.data.fileId);
  try {
    return await upload(bullJob, token);
  } catch (err) {
    if (err instanceof DelayedError) throw err;

    if (shuttingDown) {
      // Not the file's fault: back in line for the next worker start.
      await setRow(fileId, { storage_location: 'queued' }, ['uploading']).catch(() => {});
      throw err;
    }

    const permanent = err instanceof PermanentError;
    const exhausted = bullJob.attemptsMade + 1 >= (bullJob.opts.attempts || 1);
    const message = String(err?.message || 'R2 upload failed').slice(0, 255);

    if (permanent || exhausted) {
      // Gives up: the file stays local and keeps working; Retry queues it again.
      await setRow(fileId, { storage_location: 'local', r2_error: message }, ['queued', 'uploading']).catch(() => {});
      console.error(`R2: file ${fileId} not uploaded: ${message}`);
    } else {
      await setRow(fileId, { r2_error: message }).catch(() => {});
      console.warn(`R2: file ${fileId} attempt ${bullJob.attemptsMade + 1}/${bullJob.opts.attempts} failed, will retry: ${message}`);
    }

    const [rows] = await pool.query('SELECT user_id FROM files WHERE id = ?', [fileId]).catch(() => [[]]);
    if (rows[0]) {
      await bullJob
        .updateProgress({
          file_id: fileId,
          user_id: rows[0].user_id,
          status: permanent || exhausted ? 'local' : 'uploading',
          progress: 0,
          error: message,
        })
        .catch(() => {});
    }

    if (permanent) throw new UnrecoverableError(message);
    throw err;
  }
}

/**
 * Rows left at 'queued'/'uploading' with no live job behind them (the worker
 * restarted mid-upload, or Redis lost the job): queue them again. A multipart
 * upload that was cut off starts over; its unfinished parts are cleared by the
 * bucket's lifecycle rule (see DEPLOY.md).
 */
async function recover() {
  const [rows] = await pool.query(
    "SELECT id FROM files WHERE storage_location IN ('queued', 'uploading') AND deleted_at IS NULL"
  );
  let requeued = 0;
  for (const row of rows) {
    const job = await getUploadJob(row.id);
    const state = job ? await job.getState() : null;
    if (state && PENDING_STATES.includes(state)) continue;
    if (await addJob(row.id)) requeued += 1;
  }
  if (requeued > 0) console.log(`R2: re-queued ${requeued} unfinished upload(s)`);
}

function start() {
  if (!r2.isConfigured()) {
    // Nothing can be uploaded; rows that are waiting stay 'queued' until keys are set.
    if (env.r2.enabled) console.error('R2 upload worker not started: R2 keys are missing');
    return async () => {};
  }

  const worker = new Worker(QUEUE_NAME, processJob, {
    connection,
    concurrency: env.r2.uploadConcurrency,
    lockDuration: 60 * 1000,
  });
  worker.on('error', (err) => console.error('R2 upload worker error:', err.message));

  recover().catch((err) => console.error('R2 upload recovery failed:', err.message));
  console.log(`R2 upload worker started (concurrency ${env.r2.uploadConcurrency})`);

  return async function stop() {
    shuttingDown = true;
    for (const controller of running.values()) controller.abort();
    await worker.close();
  };
}

module.exports = { start, processJob };
