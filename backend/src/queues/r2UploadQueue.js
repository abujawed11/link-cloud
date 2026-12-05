// BullMQ queue that moves finished files to Cloudflare R2 (see R2_PLAN.md and
// workers/r2UploadWorker.js). One job per file (`r2-<id>`). What the job
// should do is kept on the files row, not in the job, so nothing is lost if
// Redis drops a job: storage_location 'queued'/'uploading' means "upload this",
// and r2_keep_local says whether the local copy stays afterwards.
const { Queue, QueueEvents } = require('bullmq');
const { connection } = require('../config/redis');
const pool = require('../config/db');
const env = require('../config/env');

const QUEUE_NAME = 'r2-uploads';

const r2UploadQueue = new Queue(QUEUE_NAME, {
  connection,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 30 * 1000 }, // 30 s, 1 min, 2 min, 4 min
    removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
    removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
  },
});

const bullJobId = (fileId) => `r2-${Number(fileId)}`;
const PENDING_STATES = ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'];

function getUploadJob(fileId) {
  return r2UploadQueue.getJob(bullJobId(fileId));
}

async function isPending(fileId) {
  const job = await getUploadJob(fileId);
  if (!job) return false;
  return PENDING_STATES.includes(await job.getState());
}

/**
 * Marks a file 'queued' for R2 and adds its job. `keepLocal` keeps the local
 * copy after the upload ("Copy to R2"). Returns false if the file is already
 * on R2 or not found, or a job is already waiting or running for it. A finished
 * or failed job with the same id is removed first (BullMQ would otherwise
 * ignore the new add).
 */
async function enqueueUpload(fileId, { keepLocal = false } = {}) {
  const [result] = await pool.query(
    `UPDATE files SET storage_location = 'queued', r2_keep_local = ?, r2_error = NULL
     WHERE id = ? AND storage_location IN ('local', 'queued')`,
    [keepLocal ? 1 : 0, fileId]
  );
  if (result.affectedRows === 0) return false;
  return addJob(fileId);
}

/** Adds the BullMQ job for a row already at 'queued'/'uploading' (used by recovery). */
async function addJob(fileId) {
  const existing = await getUploadJob(fileId);
  if (existing) {
    if (PENDING_STATES.includes(await existing.getState())) return false;
    await existing.remove().catch(() => {});
  }
  await r2UploadQueue.add('upload', { fileId: Number(fileId) }, { jobId: bullJobId(fileId) });
  return true;
}

/**
 * Called right after a new file row is inserted (download, HLS, upload), AFTER
 * the storyboard has been queued: a video's upload job then waits until its
 * storyboard is done, since FFmpeg needs the local file. Does nothing when
 * R2_ENABLED is off. Never throws: a queue problem must not fail the download
 * or upload, and the row stays 'queued' so the next worker start picks it up.
 */
async function onNewFile(fileId) {
  if (!env.r2.enabled) return;
  try {
    await enqueueUpload(fileId);
  } catch (err) {
    console.error(`R2: could not queue file ${fileId}:`, err.message);
  }
}

/**
 * A storyboard just finished: if this file's upload job is waiting on it, run
 * it now instead of at its next check. Never creates a job. Never throws.
 */
async function promote(fileId) {
  try {
    const job = await getUploadJob(fileId);
    if (job && (await job.getState()) === 'delayed') await job.promote();
  } catch {
    // It runs at its next scheduled check anyway.
  }
}

/** Drop a waiting job (the file is being deleted). A running one notices by itself. */
async function cancelUpload(fileId) {
  const job = await getUploadJob(fileId).catch(() => null);
  if (!job) return;
  const state = await job.getState().catch(() => null);
  if (state !== 'active') await job.remove().catch(() => {});
}

// For the API process to forward live upload progress (like storyboardEvents).
function createQueueEvents() {
  return new QueueEvents(QUEUE_NAME, { connection });
}

module.exports = {
  QUEUE_NAME,
  PENDING_STATES,
  r2UploadQueue,
  getUploadJob,
  isPending,
  enqueueUpload,
  addJob,
  onNewFile,
  promote,
  cancelUpload,
  createQueueEvents,
};
