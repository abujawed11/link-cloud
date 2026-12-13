// Live R2 upload progress in the API process, the same way as
// storyboardEvents.js. The R2 upload worker reports through BullMQ
// (job.updateProgress({ file_id, user_id, status, progress, error })), with
// status 'uploading' (progress 0-99.9, one decimal, plus bytes_uploaded,
// bytes_total and speed_bps), 'r2' (done) or 'local' (gave up). This forwards
// each update to:
//  - SSE listeners (the web dashboard's /api/jobs/events, as `r2` events), and
//  - an in-memory map, so GET /api/files can include r2_progress and r2_speed_bps.
const { EventEmitter } = require('events');
const { createQueueEvents } = require('../queues/r2UploadQueue');

const bus = new EventEmitter();
bus.setMaxListeners(0);

const TERMINAL = ['r2', 'local'];
const live = new Map(); // fileId -> { progress, bytes_uploaded, bytes_total, speed_bps }

function publish(snapshot) {
  const fileId = Number(snapshot.file_id);
  if (!fileId) return;
  if (TERMINAL.includes(snapshot.status)) live.delete(fileId);
  else {
    live.set(fileId, {
      progress: snapshot.progress ?? 0,
      bytes_uploaded: snapshot.bytes_uploaded ?? null,
      bytes_total: snapshot.bytes_total ?? null,
      speed_bps: snapshot.speed_bps ?? 0,
    });
  }
  bus.emit('r2', snapshot);
}

/**
 * Adds r2_progress (0 when no live number is known yet) to a files row that is
 * queued or uploading, plus r2_speed_bps while it is uploading.
 */
function withLive(row) {
  if (row.storage_location === 'queued') return { ...row, r2_progress: 0 };
  if (row.storage_location !== 'uploading') return row;
  const snap = live.get(Number(row.id));
  return { ...row, r2_progress: snap?.progress ?? 0, r2_speed_bps: snap?.speed_bps ?? 0 };
}

function subscribe(userId, listener) {
  const id = Number(userId);
  const handler = (snap) => {
    if (Number(snap.user_id) === id) listener(snap);
  };
  bus.on('r2', handler);
  return () => bus.off('r2', handler);
}

function start() {
  const queueEvents = createQueueEvents();
  queueEvents.on('progress', ({ data }) => {
    const snapshot = typeof data === 'string' ? JSON.parse(data) : data;
    if (snapshot && snapshot.file_id != null) publish(snapshot);
  });
  queueEvents.on('error', (err) => console.error('R2 QueueEvents error:', err.message));
}

module.exports = { start, publish, withLive, subscribe };
