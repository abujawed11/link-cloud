// Separate process (run via `npm run worker` or PM2) that actually performs
// downloads. The API process only ever enqueues; this is the only thing that
// calls downloadService.run(). Splitting it out means an API restart (a
// deploy, a crash) no longer kills an in-flight download - only a worker
// restart does, and BullMQ's own retry/attempts bookkeeping covers that.
const { Worker, UnrecoverableError } = require('bullmq');
const env = require('../config/env');
const { connection } = require('../config/redis');
const { QUEUE_NAME } = require('../queues/downloadQueue');
const { ensureStorage } = require('../services/storageService');
const downloadService = require('../services/downloadService');
const hlsDownloadService = require('../services/hls/hlsDownloadService');
const jobSecrets = require('../services/jobSecrets');
const activeJobs = require('../services/activeJobs');
const storyboardWorker = require('./storyboardWorker');
const r2UploadWorker = require('./r2UploadWorker');
const mediaInfoWorker = require('./mediaInfoWorker');
const r2 = require('../services/r2Service');

if (env.allowPrivateTargets && env.nodeEnv === 'production') {
  console.error('ALLOW_PRIVATE_TARGETS must not be enabled in production (SSRF risk)');
  process.exit(1);
}
ensureStorage();
r2.startupCheck('worker');

// So a cancel/pause request from the API process (same box or not) reaches
// whichever attempt of whichever job is actually running here.
const stopListeningForSignals = activeJobs.listenForSignals();

// Seek-bar preview thumbnails: their own queue, run from this same process.
const stopStoryboards = storyboardWorker.start();
// Moving finished files to Cloudflare R2: also its own queue, same process.
const stopR2Uploads = r2UploadWorker.start();
// Library thumbnails + media info: its own queue, same process.
const stopMediaInfo = mediaInfoWorker.start();

const worker = new Worker(
  QUEUE_NAME,
  async (bullJob) => {
    const { dbJobId, userId, url, resumeFrom, partialStoredName, knownTotal } = bullJob.data;
    const isHls = bullJob.data.kind === 'hls';
    const job = isHls
      ? {
          id: dbJobId,
          user_id: userId,
          url,
          audioUrl: bullJob.data.audioUrl,
          title: bullJob.data.title,
          pageUrl: bullJob.data.pageUrl,
          headers: bullJob.data.headers,
          cookie: bullJob.data.cookie,
        }
      : { id: dbJobId, user_id: userId, url, resumeFrom, partialStoredName, knownTotal };
    if (!isHls) {
      // Sent from AJBrowser: the page's headers and the site's cookie (see services/jobSecrets.js).
      const secrets = await jobSecrets.get(dbJobId).catch(() => null);
      if (secrets) Object.assign(job, { headers: secrets.headers, cookie: secrets.cookie });
    }
    const reporter = { progress: (snapshot) => bullJob.updateProgress(snapshot) };

    try {
      const result = isHls ? await hlsDownloadService.run(job, reporter) : await downloadService.run(job, reporter);
      if (isHls) await forgetSecrets(bullJob);
      else await jobSecrets.remove(dbJobId).catch(() => {});
      return result;
    } catch (err) {
      if (err?.paused) {
        // downloadService already wrote the 'paused' DB row and reported it -
        // just stop BullMQ from retrying this attempt. This BullMQ version has
        // no job.discard(); the documented way to block a retry is to throw
        // (or rename to) an UnrecoverableError - shouldRetryJob() checks
        // `err.name === 'UnrecoverableError'`, so renaming keeps err.paused
        // and the original message intact for the logging below and for
        // worker.on('failed').
        err.name = 'UnrecoverableError';
        throw err;
      }

      const cancelled = err?.cancelled === true;
      // Cancelled: nothing will use the headers/cookie again. (After a final
      // failure they're kept until they expire, so Retry can use them.)
      if (cancelled && !isHls) await jobSecrets.remove(dbJobId).catch(() => {});
      const retryable = !cancelled && err?.retryable !== false;
      // attemptsMade here is the count BEFORE this attempt; BullMQ increments it
      // for *this* attempt only after the processor's promise rejects, so the
      // final count this failure will be recorded under is attemptsMade + 1.
      const attemptsAfterThis = bullJob.attemptsMade + 1;
      const exhausted = attemptsAfterThis >= (bullJob.opts.attempts || 1);
      const willRetry = retryable && !exhausted;

      const message = String(err?.message || 'Download failed').slice(0, 1000);
      const status = cancelled ? 'cancelled' : willRetry ? 'queued' : 'failed';

      await downloadService
        .updateJob(dbJobId, {
          status,
          error: cancelled ? null : message,
          progress: 0,
          bytes_downloaded: 0,
          bytes_total: null,
        })
        .catch((dbErr) => console.error(`Job ${dbJobId}: DB update failed:`, dbErr.message));

      await bullJob.updateProgress({ id: dbJobId, user_id: userId, status, error: message }).catch(() => {});

      if (!willRetry && isHls) {
        // No attempt is coming back for this stream: drop its finished pieces,
        // and its cookie/headers, which BullMQ would otherwise keep in Redis
        // with the failed job for days.
        await hlsDownloadService.cleanup(dbJobId).catch(() => {});
        await forgetSecrets(bullJob);
      }

      if (!willRetry) {
        // Tell BullMQ not to retry: we already decided (cancelled, non-retryable,
        // or genuinely out of attempts) and wrote the final DB status ourselves.
        // See the UnrecoverableError note in the `paused` branch above.
        err.name = 'UnrecoverableError';
      } else {
        console.warn(
          `Job ${dbJobId} attempt ${attemptsAfterThis}/${bullJob.opts.attempts} failed, will retry: ${message}`
        );
      }
      throw err;
    }
  },
  { connection, concurrency: env.queue.maxConcurrentGlobal }
);

// A stream's cookie and page headers are only needed while it can still run.
// BullMQ keeps finished jobs' data around (removeOnComplete/removeOnFail), so
// wipe them as soon as the job is over for good.
async function forgetSecrets(bullJob) {
  if (!bullJob.data.cookie && !bullJob.data.headers) return;
  await bullJob.updateData({ ...bullJob.data, cookie: null, headers: null }).catch(() => {});
}

worker.on('error', (err) => console.error('Worker error:', err.message));
worker.on('completed', (bullJob) => console.log(`Job ${bullJob.data.dbJobId} done`));
worker.on('failed', (bullJob, err) => {
  if (err?.cancelled) console.log(`Job ${bullJob?.data?.dbJobId} cancelled`);
  else if (err?.paused) console.log(`Job ${bullJob?.data?.dbJobId} paused`);
  else console.error(`Job ${bullJob?.data?.dbJobId} failed (attempt ${bullJob?.attemptsMade}): ${err?.message}`);
});

console.log(`Download worker started (concurrency ${env.queue.maxConcurrentGlobal})`);

async function shutdown() {
  console.log('Worker shutting down...');
  stopListeningForSignals();
  await Promise.all([worker.close(), stopStoryboards(), stopR2Uploads(), stopMediaInfo()]);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
