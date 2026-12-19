const pool = require('../config/db');
const env = require('../config/env');
const trash = require('../services/trashService');
const { sendInline, sendAttachment } = require('../services/fileSend');
const { guessMime } = require('../utils/mimeGuess');
const state = require('./stateController');
const r2Events = require('../services/r2Events');
const libraryEvents = require('../services/libraryEvents');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const MAX_DISPLAY_NAME = 200;
const MAX_SERIES_NAME = 200;
const MAX_SEASON = 999;
const MAX_EPISODE = 9999;
const MAX_BULK_IDS = 500;
const MAX_LIST_IDS = 200;

// `trashed`: false = only live files (default), true = only trashed, 'any' = both.
async function findOwned(id, userId, { trashed = false } = {}) {
  const where =
    trashed === 'any' ? '' : trashed ? ' AND deleted_at IS NOT NULL' : ' AND deleted_at IS NULL';
  const [rows] = await pool.query(`SELECT * FROM files WHERE id = ? AND user_id = ?${where}`, [
    id,
    userId,
  ]);
  if (!rows[0]) throw httpError(404, 'File not found');
  return rows[0];
}

const PUBLIC_COLUMNS =
  'id, original_name, display_name, series_name, series_season, series_episode, size_bytes, mime_type, source_url, created_at, ' +
  'storyboard_status, storyboard_progress, storyboard_error, ' +
  'storage_location, r2_error, r2_keep_local, ' +
  'media_status, media_error, media_info, duration_ms, thumb_generated_at';

function toPublic(f) {
  // r2_progress: live upload percentage for 'queued'/'uploading' files (see services/r2Events.js).
  const out = r2Events.withLive({ ...f, mime_type: guessMime(f.mime_type, f.original_name) });
  if ('r2_keep_local' in out) out.r2_keep_local = !!out.r2_keep_local;
  if (typeof out.media_info === 'string') {
    // MySQL hands JSON columns back parsed; MariaDB (JSON = LONGTEXT) as text.
    try {
      out.media_info = JSON.parse(out.media_info);
    } catch {
      out.media_info = null;
    }
  }
  return out;
}

exports.findOwned = findOwned;
exports.PUBLIC_COLUMNS = PUBLIC_COLUMNS;
exports.toPublic = toPublic;

// `?ids=1,2,3` -> [1, 2, 3] (unique positive integers, at most MAX_LIST_IDS), or null when absent.
function parseIdsParam(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\d+(,\d+)*$/.test(value)) {
    throw httpError(400, 'ids must be a comma-separated list of positive integers');
  }
  const ids = [...new Set(value.split(',').map(Number))];
  if (ids.some((n) => !Number.isSafeInteger(n) || n <= 0)) {
    throw httpError(400, 'ids must be a comma-separated list of positive integers');
  }
  if (ids.length > MAX_LIST_IDS) throw httpError(400, `At most ${MAX_LIST_IDS} ids at a time`);
  return ids;
}

// GET /api/files[?include=state][&ids=1,2,3]
// With include=state, each file has `state`: its resume point, watched and
// favourite flags (null when it has never been played or marked).
// With ids, only those files (the user's own, not trashed) are returned; an id
// that is missing from the answer is gone. Clients use it after a `library`
// SSE event (SSE_PLAN.md section 5).
exports.list = async (req, res) => {
  const includeState = String(req.query.include || '').split(',').includes('state');
  const ids = parseIdsParam(req.query.ids);
  const idFilter = ids ? ' AND id IN (?)' : '';
  if (!includeState) {
    const [rows] = await pool.query(
      `SELECT ${PUBLIC_COLUMNS}
       FROM files WHERE user_id = ? AND deleted_at IS NULL${idFilter} ORDER BY id DESC`,
      ids ? [req.user.id, ids] : [req.user.id]
    );
    return res.json({ files: rows.map(toPublic) });
  }

  const fileCols = PUBLIC_COLUMNS.split(', ').map((c) => `f.${c}`).join(', ');
  const stateCols = state.STATE_COLUMNS.split(', ').map((c) => `s.${c} AS s_${c}`).join(', ');
  const [rows] = await pool.query(
    `SELECT ${fileCols}, s.file_id AS s_file_id, ${stateCols}
     FROM files f LEFT JOIN file_state s ON s.file_id = f.id
     WHERE f.user_id = ? AND f.deleted_at IS NULL${ids ? ' AND f.id IN (?)' : ''} ORDER BY f.id DESC`,
    ids ? [req.user.id, ids] : [req.user.id]
  );
  res.json({
    files: rows.map((row) => {
      const file = {};
      const st = {};
      for (const [key, value] of Object.entries(row)) {
        if (key.startsWith('s_')) st[key.slice(2)] = value;
        else file[key] = value;
      }
      return { ...toPublic(file), state: st.file_id ? state.toState(st) : null };
    }),
  });
};

exports.download = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  await sendAttachment(req, res, file);
};

exports.stream = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  await sendInline(req, res, file);
};

// PATCH /api/files/:id  { display_name: string | null }
exports.rename = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  if (!req.body || !('display_name' in req.body)) throw httpError(400, 'display_name is required');

  let name = req.body.display_name;
  if (name !== null) {
    if (typeof name !== 'string') throw httpError(400, 'display_name must be a string or null');
    name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (name.length > MAX_DISPLAY_NAME) throw httpError(400, `Name is too long (max ${MAX_DISPLAY_NAME} characters)`);
    if (!name || name === file.original_name) name = null; // same as "reset to original"
  }

  await pool.query('UPDATE files SET display_name = ? WHERE id = ?', [name, file.id]);
  libraryEvents.publish({ user_id: req.user.id, type: 'updated', file_ids: [file.id], reason: 'rename' });
  const [rows] = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM files WHERE id = ?`, [file.id]);
  res.json({ file: { ...toPublic(rows[0]), state: await state.loadState(file.id) } });
};

// POST /api/files/series  { items: [{ id, series_name, series_season?, series_episode? }] }
// Puts files into a show by hand, or takes them out (migrations/010):
//   series_name: null = automatic (apps read it from the file name),
//                ''   = not part of any show, text = in this show.
//   series_season / series_episode: whole numbers, or null = from the file
//                name. Ignored (stored as null) unless series_name is text.
// All items are checked before anything is saved. Files that aren't the
// user's or are in the Trash are skipped; the answer has the saved files.
exports.setSeries = async (req, res) => {
  const items = req.body && req.body.items;
  if (!Array.isArray(items) || items.length === 0) throw httpError(400, 'items must be a non-empty array');
  if (items.length > MAX_BULK_IDS) throw httpError(400, `At most ${MAX_BULK_IDS} items at a time`);

  const byId = new Map();
  for (const item of items) {
    const id = Number(item && item.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw httpError(400, 'Each item needs a positive integer id');
    if (!('series_name' in item)) throw httpError(400, 'Each item needs series_name (null, "" or a name)');

    let name = item.series_name;
    if (name !== null) {
      if (typeof name !== 'string') throw httpError(400, 'series_name must be a string or null');
      name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
      if (name.length > MAX_SERIES_NAME) throw httpError(400, `Series name is too long (max ${MAX_SERIES_NAME} characters)`);
    }
    const named = typeof name === 'string' && name.length > 0;
    const season = named ? wholeNumber(item.series_season, 'series_season', MAX_SEASON) : null;
    const episode = named ? wholeNumber(item.series_episode, 'series_episode', MAX_EPISODE) : null;
    byId.set(id, [name, season, episode]);
  }

  const [rows] = await pool.query(
    'SELECT id FROM files WHERE user_id = ? AND deleted_at IS NULL AND id IN (?)',
    [req.user.id, [...byId.keys()]]
  );
  const ids = rows.map((r) => r.id);
  for (const id of ids) {
    const [name, season, episode] = byId.get(id);
    await pool.query(
      'UPDATE files SET series_name = ?, series_season = ?, series_episode = ? WHERE id = ?',
      [name, season, episode, id]
    );
  }
  if (ids.length > 0) {
    libraryEvents.publish({ user_id: req.user.id, type: 'updated', file_ids: ids, reason: 'series' });
  }

  const [files] = ids.length
    ? await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM files WHERE id IN (?)`, [ids])
    : [[]];
  res.json({ files: files.map(toPublic) });
};

// null/undefined -> null; otherwise a whole number in 0..max, or a 400.
function wholeNumber(value, field, max) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max) throw httpError(400, `${field} must be a whole number from 0 to ${max}, or null`);
  return n;
}

// DELETE /api/files/:id             -> move to Trash
// DELETE /api/files/:id?permanent=1 -> delete for good (from the library or from the Trash)
exports.remove = async (req, res) => {
  if (isTrue(req.query.permanent)) {
    const file = await findOwned(req.params.id, req.user.id, { trashed: 'any' });
    await trash.purge(file);
    return res.json({ ok: true, permanent: true });
  }
  const file = await findOwned(req.params.id, req.user.id);
  await pool.query('UPDATE files SET deleted_at = NOW() WHERE id = ?', [file.id]);
  libraryEvents.publish({ user_id: req.user.id, type: 'removed', file_ids: [file.id], reason: 'trash' });
  res.json({ ok: true, permanent: false });
};

// GET /api/files/trash
exports.listTrash = async (req, res) => {
  const [rows] = await pool.query(
    `SELECT ${PUBLIC_COLUMNS}, deleted_at,
            deleted_at + INTERVAL ? DAY AS purge_at
     FROM files WHERE user_id = ? AND deleted_at IS NOT NULL
     ORDER BY deleted_at DESC`,
    [env.trashRetentionDays, req.user.id]
  );
  res.json({ files: rows.map(toPublic), retention_days: env.trashRetentionDays });
};

// POST /api/files/:id/restore
exports.restore = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id, { trashed: true });
  await pool.query('UPDATE files SET deleted_at = NULL WHERE id = ?', [file.id]);
  await trash.afterRestore([file.id]);
  libraryEvents.publish({ user_id: req.user.id, type: 'added', file_ids: [file.id], reason: 'restore' });
  const [rows] = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM files WHERE id = ?`, [file.id]);
  res.json({ file: { ...toPublic(rows[0]), state: await state.loadState(file.id) } });
};

// DELETE /api/files/trash
exports.emptyTrash = async (req, res) => {
  const [rows] = await pool.query(
    'SELECT id, stored_name FROM files WHERE user_id = ? AND deleted_at IS NOT NULL',
    [req.user.id]
  );
  await purgeAll(rows);
  res.json({ ok: true, deleted: rows.length });
};

// POST /api/files/bulk  { action: 'trash' | 'restore' | 'delete', ids: [] }
// Ids that don't exist, aren't the user's, or are in the wrong state are
// skipped; the response lists which ids were actually changed.
exports.bulk = async (req, res) => {
  const { action, ids } = req.body || {};
  if (!['trash', 'restore', 'delete'].includes(action)) throw httpError(400, 'Unknown action');
  if (!Array.isArray(ids) || ids.length === 0) throw httpError(400, 'ids must be a non-empty array');
  if (ids.length > MAX_BULK_IDS) throw httpError(400, `At most ${MAX_BULK_IDS} ids at a time`);
  const clean = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (clean.length === 0) throw httpError(400, 'ids must be positive integers');

  const stateFilter =
    action === 'trash' ? 'AND deleted_at IS NULL' : action === 'restore' ? 'AND deleted_at IS NOT NULL' : '';
  const [rows] = await pool.query(
    `SELECT id, stored_name FROM files WHERE user_id = ? AND id IN (?) ${stateFilter}`,
    [req.user.id, clean]
  );
  const affected = rows.map((r) => r.id);

  if (affected.length > 0) {
    if (action === 'trash') {
      await pool.query('UPDATE files SET deleted_at = NOW() WHERE id IN (?)', [affected]);
      libraryEvents.publish({ user_id: req.user.id, type: 'removed', file_ids: affected, reason: 'trash' });
    } else if (action === 'restore') {
      await pool.query('UPDATE files SET deleted_at = NULL WHERE id IN (?)', [affected]);
      await trash.afterRestore(affected);
      libraryEvents.publish({ user_id: req.user.id, type: 'added', file_ids: affected, reason: 'restore' });
    } else {
      await purgeAll(rows);
    }
  }
  res.json({ ok: true, ids: affected });
};

// Purges files one by one and sends a single `removed`/`delete` event for the
// ones that went, even if a later one fails (its error still reaches the client).
async function purgeAll(files) {
  const purged = [];
  try {
    for (const file of files) purged.push(await trash.purge(file, { notify: false }));
  } finally {
    trash.notifyDeleted(purged);
  }
}

function isTrue(value) {
  return value === '1' || value === 'true';
}
