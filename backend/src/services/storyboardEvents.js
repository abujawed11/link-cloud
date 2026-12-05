// Live storyboard progress in the API process. The worker reports through
// BullMQ (job.updateProgress); this forwards each update to:
//  - SSE listeners (the web dashboard's /api/jobs/events stream), and
//  - an in-memory map, so GET /api/files/storyboards/active (polled by the
//    Windows app) shows whole-percent progress instead of the database's
//    5% steps.
const { EventEmitter } = require('events');
const { createQueueEvents } = require('../queues/storyboardQueue');

const bus = new EventEmitter();
bus.setMaxListeners(0);

const TERMINAL = ['ready', 'failed', 'none'];
const live = new Map(); // fileId -> { status, progress }

function publish(snapshot) {
  const fileId = Number(snapshot.file_id);
  if (!fileId) return;
  if (TERMINAL.includes(snapshot.status)) live.delete(fileId);
  else live.set(fileId, { status: snapshot.status, progress: snapshot.progress ?? 0 });
  bus.emit('storyboard', snapshot);
}

/** Overlay live numbers on a files row ({ id, storyboard_status, storyboard_progress }). */
function withLive(row) {
  const s = live.get(Number(row.id));
  if (!s || TERMINAL.includes(row.storyboard_status)) return row;
  return { ...row, storyboard_status: s.status, storyboard_progress: s.progress };
}

function subscribe(userId, listener) {
  const id = Number(userId);
  const handler = (snap) => {
    if (Number(snap.user_id) === id) listener(snap);
  };
  bus.on('storyboard', handler);
  return () => bus.off('storyboard', handler);
}

function start() {
  const queueEvents = createQueueEvents();
  queueEvents.on('progress', ({ data }) => {
    // Some BullMQ/Redis client versions hand this back as a JSON string.
    const snapshot = typeof data === 'string' ? JSON.parse(data) : data;
    if (snapshot && snapshot.file_id != null) publish(snapshot);
  });
  queueEvents.on('error', (err) => console.error('Storyboard QueueEvents error:', err.message));
}

module.exports = { start, publish, withLive, subscribe };
