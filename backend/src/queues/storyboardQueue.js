// BullMQ queue for seek-bar preview thumbnails ("storyboards"). Separate from
// the downloads queue so a slow FFmpeg run never holds up a download. The API
// process and the download worker both add jobs here (new files, "Generate
// now"); the storyboard worker (workers/storyboardWorker.js) runs them, one at
// a time. See link-cloud-windows/docs/seek-preview-thumbnails.md.
const { Queue, QueueEvents } = require('bullmq');
const { connection } = require('../config/redis');
const pool = require('../config/db');
const { isVideoFile } = require('../utils/mimeGuess');

const QUEUE_NAME = 'storyboards';

const storyboardQueue = new Queue(QUEUE_NAME, {
  connection,
  defaultJobOptions: {
    // A failure becomes storyboard_status 'failed'; the user presses Retry.
    attempts: 1,
    removeOnComplete: { age: 24 * 60 * 60, count: 500 },
    removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
  },
});

// BullMQ refuses plain-integer custom ids. One id per file also means a file
// can't be queued twice (Generate pressed twice, or on two PCs).
const bullJobId = (fileId) => `sb-${Number(fileId)}`;

const PENDING_STATES = ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'];

function getStoryboardJob(fileId) {
  return storyboardQueue.getJob(bullJobId(fileId));
}

// Is a BullMQ job for this file waiting or running right now?
async function isPending(fileId) {
  const job = await getStoryboardJob(fileId);
  if (!job) return false;
  const state = await job.getState();
  return PENDING_STATES.includes(state);
}

/**
 * Queue a storyboard for a file and mark it 'queued'. Returns false when one
 * is already waiting or running for it. A finished or failed BullMQ job with
 * the same id is removed first (BullMQ would otherwise ignore the new add).
 */
async function enqueueStoryboard(fileId) {
  const existing = await getStoryboardJob(fileId);
  if (existing) {
    const state = await existing.getState();
    if (PENDING_STATES.includes(state)) return false;
    await existing.remove().catch(() => {});
  }
  await pool.query(
    "UPDATE files SET storyboard_status = 'queued', storyboard_progress = 0, storyboard_error = NULL WHERE id = ?",
    [fileId]
  );
  await storyboardQueue.add('storyboard', { fileId: Number(fileId) }, { jobId: bullJobId(fileId) });
  return true;
}

/**
 * Called right after a new file row is inserted (download, HLS, upload).
 * Only videos get a storyboard. Never throws: a queue problem must not fail
 * the download or upload - the file just stays 'none' and can be generated
 * later from the apps.
 */
async function autoEnqueue(fileId, mimeType, name) {
  if (!isVideoFile(mimeType, name)) return;
  try {
    await enqueueStoryboard(fileId);
  } catch (err) {
    console.error(`Storyboard: could not queue file ${fileId}:`, err.message);
  }
}

/** Drop a waiting job (the file is being deleted). A running one notices by itself. */
async function cancelStoryboard(fileId) {
  const job = await getStoryboardJob(fileId).catch(() => null);
  if (!job) return;
  const state = await job.getState().catch(() => null);
  if (state !== 'active') await job.remove().catch(() => {});
}

// The API process listens on this for the worker's progress pushes - see
// services/storyboardEvents.js. Created on demand so the worker process,
// which doesn't need it, doesn't open the extra Redis connection.
function createQueueEvents() {
  return new QueueEvents(QUEUE_NAME, { connection });
}

module.exports = {
  QUEUE_NAME,
  storyboardQueue,
  getStoryboardJob,
  isPending,
  enqueueStoryboard,
  autoEnqueue,
  cancelStoryboard,
  createQueueEvents,
};
