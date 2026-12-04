// Live media-info (library thumbnail) updates in the API process. The worker
// reports through BullMQ (job.updateProgress); this forwards each update to
// SSE listeners - the web dashboard's /api/jobs/events stream, as
// `event: media-info`. The Windows app polls GET /api/files/media-info/active
// instead, which reads the database.
const { EventEmitter } = require('events');
const { createQueueEvents } = require('../queues/mediaInfoQueue');

const bus = new EventEmitter();
bus.setMaxListeners(0);

function publish(snapshot) {
  if (!Number(snapshot?.file_id)) return;
  bus.emit('media-info', snapshot);
}

function subscribe(userId, listener) {
  const id = Number(userId);
  const handler = (snap) => {
    if (Number(snap.user_id) === id) listener(snap);
  };
  bus.on('media-info', handler);
  return () => bus.off('media-info', handler);
}

function start() {
  const queueEvents = createQueueEvents();
  queueEvents.on('progress', ({ data }) => {
    // Some BullMQ/Redis client versions hand this back as a JSON string.
    const snapshot = typeof data === 'string' ? JSON.parse(data) : data;
    if (snapshot && snapshot.file_id != null) publish(snapshot);
  });
  queueEvents.on('error', (err) => console.error('Media info QueueEvents error:', err.message));
}

module.exports = { start, publish, subscribe };
