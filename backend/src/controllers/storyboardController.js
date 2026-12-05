// Seek-bar preview thumbnails ("storyboards"): status, "Generate now" /
// "Generate all missing", and serving the images. Generation itself runs in
// the worker (services/storyboardService.js).
// Design: link-cloud-windows/docs/seek-preview-thumbnails.md.
const { pipeline } = require('stream');
const pool = require('../config/db');
const { findOwned, PUBLIC_COLUMNS, toPublic } = require('./fileController');
const { isVideoFile } = require('../utils/mimeGuess');
const storyboards = require('../queues/storyboardQueue');
const storyboardEvents = require('../services/storyboardEvents');
const storyboardService = require('../services/storyboardService');
const r2 = require('../services/r2Service');

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Storyboards never change for a given generation; clients key their caches
// on the manifest's generatedAt, so a regenerated one is fetched fresh.
const CACHE = 'private, max-age=86400';

// Tell SSE listeners right away (the worker only reports once it starts).
function announceQueued(file) {
  storyboardEvents.publish({ file_id: file.id, user_id: file.user_id, status: 'queued', progress: 0, error: null });
}

const MAX_STATUS_IDS = 200;

// GET /api/files/storyboards/active[?ids=1,2,3]
// This user's files whose storyboard is queued or being made, with live
// progress - plus the files named in `ids` whatever their status, so a client
// that was watching them learns how they ended (ready / failed). The Windows
// app polls this while anything is in progress.
exports.active = async (req, res) => {
  const ids = String(req.query.ids || '')
    .split(',')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, MAX_STATUS_IDS);
  const [rows] = await pool.query(
    `SELECT id, storyboard_status, storyboard_progress, storyboard_error FROM files
     WHERE user_id = ? AND deleted_at IS NULL
       AND (storyboard_status IN ('queued', 'processing')${ids.length ? ' OR id IN (?)' : ''})`,
    ids.length ? [req.user.id, ids] : [req.user.id]
  );
  res.json({ files: rows.map(storyboardEvents.withLive) });
};

// POST /api/files/storyboards/generate-missing
// Queues every video of this user that has no storyboard (or a failed one).
exports.generateMissing = async (req, res) => {
  const [rows] = await pool.query(
    `SELECT id, user_id, mime_type, original_name FROM files
     WHERE user_id = ? AND deleted_at IS NULL AND storyboard_status IN ('none', 'failed')`,
    [req.user.id]
  );
  let queued = 0;
  for (const file of rows) {
    if (!isVideoFile(file.mime_type, file.original_name)) continue;
    if (await storyboards.enqueueStoryboard(file.id)) {
      announceQueued(file);
      queued += 1;
    }
  }
  res.json({ queued });
};

// POST /api/files/:id/storyboard   { force?: true }
// Generate now / Retry / Regenerate (a ready one needs force).
exports.generate = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  if (!isVideoFile(file.mime_type, file.original_name)) throw httpError(400, 'Only videos have storyboards');

  const busy = ['queued', 'processing'].includes(file.storyboard_status);
  // A row left 'queued'/'processing' with no job behind it (a lost job) may be started again.
  if (busy && (await storyboards.isPending(file.id))) throw httpError(409, 'A storyboard is already being made');
  if (file.storyboard_status === 'ready' && req.body?.force !== true) {
    throw httpError(409, 'This video already has a storyboard (send force to make it again)');
  }

  if (!(await storyboards.enqueueStoryboard(file.id))) throw httpError(409, 'A storyboard is already being made');
  announceQueued(file);

  const [rows] = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM files WHERE id = ?`, [file.id]);
  res.json({ file: toPublic(rows[0]) });
};

async function readyManifest(req) {
  const file = await findOwned(req.params.id, req.user.id);
  if (file.storyboard_status !== 'ready') throw httpError(404, 'No storyboard for this video yet');
  const manifest = await storyboardService.readManifest(file);
  if (!manifest) throw httpError(404, 'No storyboard for this video yet');
  return { file, manifest };
}

// GET /api/files/:id/storyboard -> index.json
exports.manifest = async (req, res) => {
  const { manifest } = await readyManifest(req);
  res.set('Cache-Control', CACHE);
  res.json(manifest);
};

// GET /api/files/:id/storyboard/:sheet  (e.g. 0.jpg)
// The path is built from the file id and the sheet number only.
exports.sheet = async (req, res) => {
  const match = /^(\d{1,4})\.jpg$/.exec(String(req.params.sheet || ''));
  if (!match) throw httpError(404, 'Not found');
  const { file, manifest } = await readyManifest(req);
  const sheet = Number(match[1]);
  if (sheet >= manifest.sheets) throw httpError(404, 'Not found');

  // On R2: passed through this API (small images), so URLs, login checks and
  // cache headers are exactly the same as for a local storyboard.
  const key = storyboardService.sheetKey(file, sheet);
  if (key) {
    let obj;
    try {
      obj = await r2.getObjectStream(key);
    } catch (err) {
      console.error(`Storyboard sheet ${key}: R2 read failed:`, err.message);
      throw Object.assign(httpError(502, 'Storage is not reachable right now'), { expose: true });
    }
    if (!obj) throw httpError(404, 'Not found');
    res.set('Cache-Control', CACHE);
    res.set('Content-Type', 'image/jpeg');
    if (obj.contentLength != null) res.set('Content-Length', String(obj.contentLength));
    if (req.method === 'HEAD') {
      obj.body.destroy?.();
      return res.end();
    }
    return pipeline(obj.body, res, () => {});
  }

  res.set('Cache-Control', CACHE);
  // dotfiles: storyboards live under storage/.storyboards/, which send()
  // would otherwise refuse to serve.
  res.sendFile(storyboardService.sheetPath(file.id, sheet), { cacheControl: false, dotfiles: 'allow' }, (err) => {
    if (err && !res.headersSent) res.status(err.statusCode || 404).json({ error: 'Not found' });
  });
};
