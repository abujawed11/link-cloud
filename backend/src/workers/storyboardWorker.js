// Runs storyboard jobs (seek-bar preview thumbnails), one at a time. Started
// from the download worker process (workers/downloadWorker.js) so no extra
// PM2/systemd entry is needed, but it has its own queue: a long FFmpeg run
// never delays a download.
const { Worker } = require('bullmq');
const { connection } = require('../config/redis');
const pool = require('../config/db');
const { QUEUE_NAME, getStoryboardJob, enqueueStoryboard } = require('../queues/storyboardQueue');
const storyboardService = require('../services/storyboardService');

/**
 * Files left 'queued'/'processing' with no live BullMQ job behind them (the
 * worker was restarted mid-run, or Redis lost the job): queue them again.
 * A job BullMQ still sees as active belonged to the previous worker; BullMQ's
 * stalled-job check hands it back to us by itself.
 */
async function recover() {
  const [rows] = await pool.query(
    "SELECT id, deleted_at FROM files WHERE storyboard_status IN ('queued', 'processing')"
  );
  let requeued = 0;
  for (const row of rows) {
    if (row.deleted_at) {
      await pool.query("UPDATE files SET storyboard_status = 'none', storyboard_progress = 0 WHERE id = ?", [row.id]);
      continue;
    }
    const job = await getStoryboardJob(row.id);
    const state = job ? await job.getState() : null;
    if (state && ['waiting', 'active', 'delayed', 'prioritized'].includes(state)) continue;
    await enqueueStoryboard(row.id);
    requeued += 1;
  }
  if (requeued > 0) console.log(`Storyboards: re-queued ${requeued} unfinished job(s)`);
}

function start() {
  const worker = new Worker(
    QUEUE_NAME,
    (bullJob) => storyboardService.generate(bullJob.data.fileId, (snapshot) => bullJob.updateProgress(snapshot)),
    {
      connection,
      concurrency: 1,
      // FFmpeg runs in a child process, so the event loop stays free to renew
      // the lock; this only matters if the whole process hangs.
      lockDuration: 60 * 1000,
    }
  );
  worker.on('error', (err) => console.error('Storyboard worker error:', err.message));

  storyboardService.checkTools();
  recover().catch((err) => console.error('Storyboard recovery failed:', err.message));
  console.log('Storyboard worker started (concurrency 1)');

  return async function stop() {
    storyboardService.stopAll(); // kills FFmpeg; the job goes back to 'queued'
    await worker.close();
  };
}

module.exports = { start };
