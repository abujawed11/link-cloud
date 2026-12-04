const env = require('./config/env');
const app = require('./app');
const { ensureStorage } = require('./services/storageService');
const { recoverOrphanedJobs, expireStalePaused } = require('./db/recovery');
const queueBridge = require('./services/queueBridge');
const storyboardEvents = require('./services/storyboardEvents');
const mediaInfoEvents = require('./services/mediaInfoEvents');
const r2Events = require('./services/r2Events');
const uploads = require('./services/uploadService');
const trash = require('./services/trashService');
const r2 = require('./services/r2Service');

if (!env.jwtSecret || env.jwtSecret === 'change-me') {
  console.error('Set a strong JWT_SECRET in .env');
  process.exit(1);
}
if (env.allowPrivateTargets && env.nodeEnv === 'production') {
  console.error('ALLOW_PRIVATE_TARGETS must not be enabled in production (SSRF risk)');
  process.exit(1);
}
ensureStorage();
// Exits if R2_ENABLED=true without keys; otherwise logs whether the bucket is reachable.
r2.startupCheck('api');

// Forward the worker's progress pushes (via BullMQ) into this process's SSE bus.
queueBridge.start();
// Same for storyboard (seek-bar preview) progress.
storyboardEvents.start();
// And library thumbnail / media info updates.
mediaInfoEvents.start();
// And R2 upload progress.
r2Events.start();

// Reconcile DB rows against the queue: see db/recovery.js for why this is no
// longer "every downloading row is dead" like it was before the worker split out.
// SKIP_RECOVERY=true lets a test instance share the real database without its
// boot-time sweep touching rows it does not own (it has no way to tell "no
// matching queue job" apart from "a different environment's queue").
if (process.env.SKIP_RECOVERY !== 'true') {
  recoverOrphanedJobs().catch((err) => console.error('Job recovery failed:', err.message));
  expireStalePaused().catch((err) => console.error('Paused-job sweep failed:', err.message));
}

// Unfinished uploads nobody came back to: free their disk space and quota.
const sweepUploads = () => uploads.expireStale().catch((err) => console.error('Upload sweep failed:', err.message));
sweepUploads();
setInterval(sweepUploads, 60 * 60 * 1000).unref();

// Files left in the Trash past the retention period: delete them for good.
const sweepTrash = () => trash.purgeExpired().catch((err) => console.error('Trash sweep failed:', err.message));
sweepTrash();
setInterval(sweepTrash, 60 * 60 * 1000).unref();

const server = app.listen(env.port, env.host, () => {
  console.log(`API listening on http://${env.host}:${env.port}`);
});
// SSE connections and slow downloads must not be cut by the default header timeout.
server.requestTimeout = 0;
server.headersTimeout = 60000;
