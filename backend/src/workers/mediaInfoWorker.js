// Runs media-info jobs (library thumbnails + duration, codecs, languages).
// Started from the download worker process (workers/downloadWorker.js), like
// the storyboard worker, but with its own queue.
// See link-cloud-windows/docs/library-thumbnails.md.
const { Worker } = require('bullmq');
const { connection } = require('../config/redis');
const pool = require('../config/db');
const { QUEUE_NAME, mediaInfoQueue, getMediaInfoJob, enqueueMediaInfo, PENDING_STATES } = require('../queues/mediaInfoQueue');
const mediaInfoService = require('../services/mediaInfoService');
const { isMediaFile } = require('../utils/mimeGuess');

const CONCURRENCY = 2;
const BACKFILL_BATCH = 200;

/**
 * Files left 'queued'/'processing' with no live BullMQ job behind them (the
 * worker was restarted mid-run, or Redis lost the job): queue them again.
 */
async function recover() {
  const [rows] = await pool.query("SELECT id, deleted_at FROM files WHERE media_status IN ('queued', 'processing')");
  let requeued = 0;
  for (const row of rows) {
    if (row.deleted_at) {
      await pool.query("UPDATE files SET media_status = 'none' WHERE id = ?", [row.id]);
      continue;
    }
    const job = await getMediaInfoJob(row.id);
    const state = job ? await job.getState() : null;
    if (state && PENDING_STATES.includes(state)) continue;
    await enqueueMediaInfo(row.id);
    requeued += 1;
  }
  if (requeued > 0) console.log(`Media info: re-queued ${requeued} unfinished job(s)`);
}

/**
 * Every live video/audio file that has never been processed ('none') - all
 * existing files right after migration 008, and any file whose automatic
 * enqueue failed (e.g. Redis was down). Queued behind new files, in batches
 * so Redis isn't sent thousands of jobs in one go. Failed files are not
 * retried here; "Regenerate" does that.
 */
async function backfill() {
  let lastId = 0;
  let queued = 0;
  for (;;) {
    const [rows] = await pool.query(
      `SELECT id, mime_type, original_name FROM files
       WHERE media_status = 'none' AND deleted_at IS NULL AND id > ?
       ORDER BY id LIMIT ?`,
      [lastId, BACKFILL_BATCH]
    );
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1].id;

    const ids = [];
    for (const row of rows) {
      if (!isMediaFile(row.mime_type, row.original_name)) continue;
      // A finished job with the same id would make BullMQ ignore the new add.
      const job = await getMediaInfoJob(row.id);
      if (job) {
        if (PENDING_STATES.includes(await job.getState())) continue;
        await job.remove().catch(() => {});
      }
      ids.push(row.id);
    }
    if (ids.length === 0) continue;
    await pool.query("UPDATE files SET media_status = 'queued', media_error = NULL WHERE id IN (?)", [ids]);
    await mediaInfoQueue.addBulk(
      ids.map((id) => ({
        name: 'media-info',
        data: { fileId: id },
        opts: { jobId: `mi-${id}`, priority: 10 },
      }))
    );
    queued += ids.length;
  }
  if (queued > 0) console.log(`Media info: queued ${queued} existing file(s) for thumbnails (backfill)`);
}

function start() {
  const worker = new Worker(
    QUEUE_NAME,
    (bullJob) => {
      // attemptsMade counts attempts before this one.
      const finalAttempt = bullJob.attemptsMade + 1 >= (bullJob.opts.attempts || 1);
      return mediaInfoService.generate(bullJob.data.fileId, (snapshot) => bullJob.updateProgress(snapshot), {
        finalAttempt,
      });
    },
    { connection, concurrency: CONCURRENCY, lockDuration: 60 * 1000 }
  );
  worker.on('error', (err) => console.error('Media info worker error:', err.message));

  mediaInfoService.checkTools();
  // Recovery first, so the backfill doesn't count rows it would re-queue anyway.
  recover()
    .then(backfill)
    .catch((err) => console.error('Media info recovery/backfill failed:', err.message));
  console.log(`Media info worker started (concurrency ${CONCURRENCY})`);

  return async function stop() {
    mediaInfoService.stopAll(); // kills FFmpeg; the job goes back to 'queued'
    await worker.close();
  };
}

module.exports = { start };
