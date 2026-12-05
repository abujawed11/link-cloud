// Per-file watch state: resume point, watched, favourite
// (link-cloud-windows/docs/feature-roadmap.md, Phase 2).
//
// Resume points are last-write-wins on the client's own timestamp
// (client_updated_at, stored as file_state.progress_updated_at), so a write
// queued while a PC was offline can't overwrite a newer one from another PC.
// Timestamps from the future are clamped to the server's clock, so one PC
// with a fast clock can't lock the others out.
const pool = require('../config/db');
// Not destructured: fileController requires this module too, so its exports
// are only complete once both have loaded.
const files = require('./fileController');

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Past this fraction a video counts as watched and its resume point is cleared.
const WATCHED_FRACTION = 0.95;
const MAX_IMPORT_ITEMS = 1000;
// Longer than any real video; guards against garbage values.
const MAX_MS = 7 * 24 * 3600 * 1000;

const STATE_COLUMNS = 'position_ms, duration_ms, watched, favorite, last_watched_at, progress_updated_at';

function toState(row) {
  if (!row) return null;
  return {
    position_ms: Number(row.position_ms),
    duration_ms: Number(row.duration_ms),
    watched: !!row.watched,
    favorite: !!row.favorite,
    last_watched_at: row.last_watched_at,
    progress_updated_at: row.progress_updated_at,
  };
}

async function loadState(fileId) {
  const [rows] = await pool.query(`SELECT ${STATE_COLUMNS} FROM file_state WHERE file_id = ?`, [fileId]);
  return toState(rows[0]);
}

// The client's timestamp, or now; never later than now.
function clientTime(value) {
  const now = new Date();
  if (value === undefined || value === null) return now;
  const t = new Date(value);
  if (Number.isNaN(t.getTime())) throw httpError(400, 'client_updated_at must be an ISO date');
  return t > now ? now : t;
}

function msValue(value, name) {
  if (value === undefined || value === null) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > MAX_MS) throw httpError(400, `${name} must be a number of milliseconds`);
  return Math.round(n);
}

// Writes a resume point if `at` is not older than the stored one.
// Past 95% the file is marked watched and the position goes back to 0.
// position 0 = "no resume point" (Remove from Continue Watching).
// `lastWatchedAt` null keeps the stored value.
async function writeProgress(fileId, { positionMs, durationMs, at, lastWatchedAt }) {
  const finished = durationMs > 0 && positionMs >= durationMs * WATCHED_FRACTION;
  const position = finished ? 0 : positionMs;
  const newer = 'progress_updated_at IS NULL OR VALUES(progress_updated_at) >= progress_updated_at';
  // MySQL applies these left to right, so progress_updated_at (read by
  // `newer`) must be the last one assigned.
  await pool.query(
    `INSERT INTO file_state (file_id, position_ms, duration_ms, watched, last_watched_at, progress_updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       watched = IF(${newer}, GREATEST(watched, VALUES(watched)), watched),
       position_ms = IF(${newer}, VALUES(position_ms), position_ms),
       duration_ms = IF((${newer}) AND VALUES(duration_ms) > 0, VALUES(duration_ms), duration_ms),
       last_watched_at = IF(${newer}, COALESCE(VALUES(last_watched_at), last_watched_at), last_watched_at),
       progress_updated_at = IF(${newer}, VALUES(progress_updated_at), progress_updated_at)`,
    [fileId, position, durationMs, finished ? 1 : 0, lastWatchedAt, at]
  );
}

exports.toState = toState;
exports.loadState = loadState;
exports.STATE_COLUMNS = STATE_COLUMNS;

// PUT /api/files/:id/state  { position_ms, duration_ms, client_updated_at?, last_watched_at? }
// Returns the stored state - which is the other PC's, if this write was older.
exports.putProgress = async (req, res) => {
  const file = await files.findOwned(req.params.id, req.user.id);
  const body = req.body || {};
  const at = clientTime(body.client_updated_at);
  const positionMs = msValue(body.position_ms, 'position_ms');
  // Undo of "Remove from Continue Watching" puts back the original time, so
  // the video returns to its old place in the row.
  const lastWatchedAt = positionMs > 0 ? (body.last_watched_at ? clientTime(body.last_watched_at) : at) : null;
  await writeProgress(file.id, { positionMs, durationMs: msValue(body.duration_ms, 'duration_ms'), at, lastWatchedAt });
  res.json({ state: await loadState(file.id) });
};

// DELETE /api/files/:id/state/progress  { client_updated_at? }
// "Remove from Continue Watching": clears the resume point, keeps watched/favourite.
exports.clearProgress = async (req, res) => {
  const file = await files.findOwned(req.params.id, req.user.id);
  const at = clientTime((req.body || {}).client_updated_at ?? req.query.client_updated_at);
  await writeProgress(file.id, { positionMs: 0, durationMs: 0, at, lastWatchedAt: null });
  res.json({ state: await loadState(file.id) });
};

// PATCH /api/files/:id/state  { watched?, favorite?, client_updated_at? }
// Marking watched or unwatched also clears the resume point.
exports.patchFlags = async (req, res) => {
  const file = await files.findOwned(req.params.id, req.user.id);
  const body = req.body || {};
  const sets = [];
  const params = [];

  if ('favorite' in body) {
    if (typeof body.favorite !== 'boolean') throw httpError(400, 'favorite must be true or false');
    sets.push('favorite = ?');
    params.push(body.favorite ? 1 : 0);
  }
  if ('watched' in body) {
    if (typeof body.watched !== 'boolean') throw httpError(400, 'watched must be true or false');
    const at = clientTime(body.client_updated_at);
    sets.push('watched = ?', 'position_ms = 0', 'progress_updated_at = GREATEST(COALESCE(progress_updated_at, ?), ?)');
    params.push(body.watched ? 1 : 0, at, at);
    if (body.watched) {
      sets.push('last_watched_at = COALESCE(last_watched_at, ?)');
      params.push(at);
    }
  }
  if (sets.length === 0) throw httpError(400, 'Nothing to change: send watched and/or favorite');

  await pool.query('INSERT IGNORE INTO file_state (file_id) VALUES (?)', [file.id]);
  await pool.query(`UPDATE file_state SET ${sets.join(', ')} WHERE file_id = ?`, [...params, file.id]);
  res.json({ state: await loadState(file.id) });
};

// POST /api/state/import  { items: [{ file_id, position_ms, duration_ms, updated_at }] }
// One-time upload of a PC's old local progress.json. Files that aren't the
// user's (or are trashed) are skipped, and it never overwrites newer data.
exports.importProgress = async (req, res) => {
  const items = (req.body || {}).items;
  if (!Array.isArray(items)) throw httpError(400, 'items must be an array');
  if (items.length > MAX_IMPORT_ITEMS) throw httpError(400, `At most ${MAX_IMPORT_ITEMS} items at a time`);

  const ids = [...new Set(items.map((i) => Number(i && i.file_id)).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) return res.json({ ok: true, imported: 0 });
  const [owned] = await pool.query(
    'SELECT id FROM files WHERE user_id = ? AND deleted_at IS NULL AND id IN (?)',
    [req.user.id, ids]
  );
  const ownedIds = new Set(owned.map((r) => r.id));

  let imported = 0;
  for (const item of items) {
    const fileId = Number(item && item.file_id);
    if (!ownedIds.has(fileId)) continue;
    let positionMs, durationMs, at;
    try {
      positionMs = msValue(item.position_ms, 'position_ms');
      durationMs = msValue(item.duration_ms, 'duration_ms');
      at = clientTime(item.updated_at);
    } catch {
      continue; // skip a malformed entry rather than fail the whole import
    }
    if (positionMs <= 0) continue;
    await writeProgress(fileId, { positionMs, durationMs, at, lastWatchedAt: at });
    imported++;
  }
  res.json({ ok: true, imported });
};
