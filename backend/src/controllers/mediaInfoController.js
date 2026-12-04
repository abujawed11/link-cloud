// Library thumbnails and media info: serving the thumbnail, "Regenerate", and
// a status endpoint the Windows app polls while files are being processed.
// The work itself runs in the worker (services/mediaInfoService.js).
// Design: link-cloud-windows/docs/library-thumbnails.md.
const { pipeline } = require('stream');
const pool = require('../config/db');
const { findOwned, PUBLIC_COLUMNS, toPublic } = require('./fileController');
const { isMediaFile } = require('../utils/mimeGuess');
const mediaInfo = require('../queues/mediaInfoQueue');
const mediaInfoEvents = require('../services/mediaInfoEvents');
const storage = require('../services/storageService');
const r2 = require('../services/r2Service');

const httpError = (status, message) => Object.assign(new Error(message), { status });

// With ?v=<thumb_generated_at> the URL names one exact image, which never
// changes (a regeneration gets a new v). Without it, cache briefly.
const CACHE_VERSIONED = 'private, max-age=31536000, immutable';
const CACHE_PLAIN = 'private, max-age=300';

const MAX_STATUS_IDS = 200;

// Columns a client needs to update a card once processing finishes.
const STATUS_COLUMNS = 'id, media_status, media_error, media_info, duration_ms, thumb_generated_at';

function parseInfo(row) {
  const value = row.media_info;
  if (typeof value !== 'string') return row;
  try {
    return { ...row, media_info: JSON.parse(value) }; // MariaDB returns JSON columns as text
  } catch {
    return { ...row, media_info: null };
  }
}

// GET /api/files/media-info/active[?ids=1,2,3]
// This user's files that are queued or being processed, plus the files named
// in `ids` whatever their status, so a client watching them learns how they
// ended (with the new thumbnail and info).
exports.active = async (req, res) => {
  const ids = String(req.query.ids || '')
    .split(',')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, MAX_STATUS_IDS);
  const [rows] = await pool.query(
    `SELECT ${STATUS_COLUMNS} FROM files
     WHERE user_id = ? AND deleted_at IS NULL
       AND (media_status IN ('queued', 'processing')${ids.length ? ' OR id IN (?)' : ''})`,
    ids.length ? [req.user.id, ids] : [req.user.id]
  );
  res.json({ files: rows.map(parseInfo) });
};

// POST /api/files/:id/media-info
// Makes the thumbnail and media info again (e.g. after a failure).
exports.regenerate = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  if (!isMediaFile(file.mime_type, file.original_name)) throw httpError(400, 'Only video and audio files have media info');

  const busy = ['queued', 'processing'].includes(file.media_status);
  // A row left 'queued'/'processing' with no job behind it (a lost job) may be started again.
  if (busy && (await mediaInfo.isPending(file.id))) throw httpError(409, 'This file is already being processed');
  if (!(await mediaInfo.enqueueMediaInfo(file.id))) throw httpError(409, 'This file is already being processed');
  mediaInfoEvents.publish({ file_id: file.id, user_id: file.user_id, media_status: 'queued', error: null });

  const [rows] = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM files WHERE id = ?`, [file.id]);
  res.json({ file: toPublic(rows[0]) });
};

// GET /api/files/:id/thumbnail[?v=<thumb_generated_at>]
// The library thumbnail (JPEG). Files in the Trash keep theirs, so the Trash
// view can show them too. The path is built from the file id only.
exports.thumbnail = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id, { trashed: 'any' });
  if (!file.thumb_location || !file.thumb_generated_at) throw httpError(404, 'No thumbnail for this file');
  res.set('Cache-Control', req.query.v ? CACHE_VERSIONED : CACHE_PLAIN);

  if (file.thumb_location === 'r2') {
    // Passed through this API (it's small), so login checks and cache headers
    // are the same wherever the image lives.
    let obj;
    try {
      obj = await r2.getObjectStream(file.thumb_key);
    } catch (err) {
      console.error(`Thumbnail ${file.thumb_key}: R2 read failed:`, err.message);
      throw Object.assign(httpError(502, 'Storage is not reachable right now'), { expose: true });
    }
    if (!obj) throw httpError(404, 'No thumbnail for this file');
    res.set('Content-Type', 'image/jpeg');
    if (obj.contentLength != null) res.set('Content-Length', String(obj.contentLength));
    if (req.method === 'HEAD') {
      obj.body.destroy?.();
      return res.end();
    }
    return pipeline(obj.body, res, () => {});
  }

  // dotfiles: thumbnails live under storage/.thumbnails/, which send() would
  // otherwise refuse to serve.
  res.sendFile(storage.thumbnailPath(file.id), { cacheControl: false, dotfiles: 'allow' }, (err) => {
    if (err && !res.headersSent) res.status(err.statusCode || 404).json({ error: 'Not found' });
  });
};
