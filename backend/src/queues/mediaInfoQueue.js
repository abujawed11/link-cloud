// BullMQ queue for library thumbnails and media info (duration, resolution,
// codecs, languages). Separate from the storyboard queue: this job takes
// about a second, and must never wait behind a long storyboard run. The API
// process and the download worker add jobs; the media-info worker
// (workers/mediaInfoWorker.js) runs them.
// See link-cloud-windows/docs/library-thumbnails.md.
const { Queue, QueueEvents } = require('bullmq');
const { connection } = require('../config/redis');
const pool = require('../config/db');
const { isMediaFile } = require('../utils/mimeGuess');

const QUEUE_NAME = 'media-info';

// BullMQ runs jobs without a priority before prioritized ones, so new files
// (no priority) always go ahead of the backfill of existing ones.
const BACKFILL_PRIORITY = 10;

const mediaInfoQueue = new Queue(QUEUE_NAME, {
  connection,
  defaultJobOptions: {
    // A second try covers a brief R2/network hiccup, or the local copy being
    // deleted mid-read by the R2 upload (the retry reads from R2).
    attempts: 2,
    backoff: { type: 'fixed', delay: 30 * 1000 },
    removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
    removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
  },
});

// BullMQ refuses plain-integer custom ids. One id per file also means a file
// can't be queued twice.
const bullJobId = (fileId) => `mi-${Number(fileId)}`;

const PENDING_STATES = ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'];

function getMediaInfoJob(fileId) {
  return mediaInfoQueue.getJob(bullJobId(fileId));
}

async function isPending(fileId) {
  const job = await getMediaInfoJob(fileId);
  if (!job) return false;
  return PENDING_STATES.includes(await job.getState());
}

/**
 * Queue the media-info job for a file and mark it 'queued'. Returns false
 * when one is already waiting or running for it. A finished or failed BullMQ
 * job with the same id is removed first (BullMQ would otherwise ignore the
 * new add). `backfill` puts it behind new files.
 */
async function enqueueMediaInfo(fileId, { backfill = false } = {}) {
  const existing = await getMediaInfoJob(fileId);
  if (existing) {
    const state = await existing.getState();
    if (PENDING_STATES.includes(state)) return false;
    await existing.remove().catch(() => {});
  }
  await pool.query("UPDATE files SET media_status = 'queued', media_error = NULL WHERE id = ?", [fileId]);
  await mediaInfoQueue.add(
    'media-info',
    { fileId: Number(fileId) },
    { jobId: bullJobId(fileId), ...(backfill ? { priority: BACKFILL_PRIORITY } : {}) }
  );
  return true;
}

/**
 * Called right after a new file row is inserted (download, HLS, upload).
 * Only video and audio files get media info. Never throws: a queue problem
 * must not fail the download or upload - the file stays 'none' and the next
 * worker start backfills it.
 */
async function autoEnqueue(fileId, mimeType, name) {
  if (!isMediaFile(mimeType, name)) return;
  try {
    await enqueueMediaInfo(fileId);
  } catch (err) {
    console.error(`Media info: could not queue file ${fileId}:`, err.message);
  }
}

/** Drop a waiting job (the file is being deleted). A running one notices by itself. */
async function cancelMediaInfo(fileId) {
  const job = await getMediaInfoJob(fileId).catch(() => null);
  if (!job) return;
  const state = await job.getState().catch(() => null);
  if (state !== 'active') await job.remove().catch(() => {});
}

// The API process listens on this for the worker's status pushes - see
// services/mediaInfoEvents.js. Created on demand so the worker process
// doesn't open the extra Redis connection.
function createQueueEvents() {
  return new QueueEvents(QUEUE_NAME, { connection });
}

module.exports = {
  QUEUE_NAME,
  mediaInfoQueue,
  getMediaInfoJob,
  isPending,
  enqueueMediaInfo,
  autoEnqueue,
  cancelMediaInfo,
  createQueueEvents,
  PENDING_STATES,
};
