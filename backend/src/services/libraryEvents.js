// "The file list changed" events for the API process's SSE stream
// (GET /api/jobs/events, as `event: library`). See SSE_PLAN.md section 4.
//
// Every change to the list happens in this process, or reaches it here
// (download/HLS 'done' arrives through queueBridge), so an in-process bus is
// enough - no Redis channel.
//
// Events carry ids only: clients fetch the rows themselves with
// GET /api/files?ids=..., so nothing leaks and the row is always current.
//
//   { user_id, type: 'added' | 'updated' | 'removed', file_ids: [..], reason }
//   reason: download | hls | upload | restore | rename | trash | delete
const { EventEmitter } = require('events');

const bus = new EventEmitter();
bus.setMaxListeners(0);

const TYPES = ['added', 'updated', 'removed'];

/** Never throws: a failed notification must not fail the action that caused it. */
function publish({ user_id, type, file_ids, reason }) {
  try {
    const userId = Number(user_id);
    const ids = [...new Set((Array.isArray(file_ids) ? file_ids : [file_ids]).map(Number))].filter(
      (n) => Number.isInteger(n) && n > 0
    );
    if (!userId || !TYPES.includes(type) || ids.length === 0) return;
    bus.emit('library', { type, file_ids: ids, reason: reason || null, user_id: userId });
  } catch (err) {
    console.error('libraryEvents.publish failed:', err.message);
  }
}

function subscribe(userId, listener) {
  const id = Number(userId);
  const handler = (event) => {
    if (event.user_id === id) listener(event);
  };
  bus.on('library', handler);
  return () => bus.off('library', handler);
}

module.exports = { publish, subscribe };
