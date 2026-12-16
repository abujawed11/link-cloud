// External subtitle files (.srt/.ass/.ssa/.vtt) a user loaded in a player,
// kept per video so every device gets them without loading them again.
// Rows in file_subtitles (migrations/009); the files on local disk at
// storage/.subtitles/<file_id>/<id>.<format>. They're a few KB each, so they
// never go to R2. One subtitle per video can be `selected`: the player turns
// it on by itself. Uploading one selects it.
const fs = require('fs');
const path = require('path');
const pool = require('../config/db');
const { findOwned } = require('./fileController');
const storage = require('../services/storageService');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const FORMATS = new Set(['srt', 'ass', 'ssa', 'vtt']);
const MAX_PER_FILE = 20;
const MAX_LABEL = 255;
exports.MAX_BYTES = 5 * 1024 * 1024;

const COLUMNS = 'id, label, format, size_bytes, selected, created_at';

function toPublic(row) {
  return { ...row, selected: !!row.selected };
}

function subtitleId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw httpError(404, 'Subtitle not found');
  return id;
}

async function findSubtitle(fileId, id) {
  const [rows] = await pool.query(`SELECT ${COLUMNS} FROM file_subtitles WHERE id = ? AND file_id = ?`, [
    subtitleId(id),
    fileId,
  ]);
  if (!rows[0]) throw httpError(404, 'Subtitle not found');
  return rows[0];
}

// GET /api/files/:id/subtitles
exports.list = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  const [rows] = await pool.query(`SELECT ${COLUMNS} FROM file_subtitles WHERE file_id = ? ORDER BY id`, [file.id]);
  res.json({ subtitles: rows.map(toPublic) });
};

// POST /api/files/:id/subtitles?name=<file name>
// Body: the subtitle file's raw bytes (any Content-Type). The format comes
// from the name's extension. The new subtitle becomes the selected one.
exports.upload = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);

  const name = String(req.query.name || '').trim();
  const format = path.extname(name).slice(1).toLowerCase();
  if (!FORMATS.has(format)) throw httpError(400, 'Only .srt, .ass, .ssa and .vtt subtitle files can be saved');
  const body = Buffer.isBuffer(req.body) ? req.body : null;
  if (!body || body.length === 0) throw httpError(400, 'The subtitle file is empty');

  const [[{ count }]] = await pool.query('SELECT COUNT(*) AS count FROM file_subtitles WHERE file_id = ?', [file.id]);
  if (count >= MAX_PER_FILE) throw httpError(400, `A video can have at most ${MAX_PER_FILE} subtitle files`);

  let label = storage.sanitizeFilename(name);
  if (label.length > MAX_LABEL) label = label.slice(0, MAX_LABEL);

  const [result] = await pool.query(
    'INSERT INTO file_subtitles (file_id, label, format, size_bytes) VALUES (?, ?, ?, ?)',
    [file.id, label, format, body.length]
  );
  const id = result.insertId;
  const target = storage.subtitlePath(file.id, id, format);
  try {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(`${target}.tmp`, body);
    await fs.promises.rename(`${target}.tmp`, target);
  } catch (err) {
    await pool.query('DELETE FROM file_subtitles WHERE id = ?', [id]).catch(() => {});
    await fs.promises.rm(`${target}.tmp`, { force: true }).catch(() => {});
    throw err;
  }

  await pool.query('UPDATE file_subtitles SET selected = (id = ?) WHERE file_id = ?', [id, file.id]);
  res.status(201).json({ subtitle: toPublic(await findSubtitle(file.id, id)) });
};

// GET /api/files/:id/subtitles/:subId
// The file's bytes. A subtitle id never changes content, so it may be cached for good.
exports.download = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  const sub = await findSubtitle(file.id, req.params.subId);
  res.set('Cache-Control', 'private, max-age=31536000, immutable');
  res.set('Content-Type', 'application/octet-stream');
  // dotfiles: the files live under storage/.subtitles/, which send() would otherwise refuse.
  res.sendFile(storage.subtitlePath(file.id, sub.id, sub.format), { cacheControl: false, dotfiles: 'allow' }, (err) => {
    if (err && !res.headersSent) res.status(err.statusCode || 404).json({ error: 'Subtitle not found' });
  });
};

// PUT /api/files/:id/subtitles/selected  { subtitle_id: number | null }
// Which saved subtitle the player turns on by itself; null = none of them.
exports.select = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  const raw = req.body?.subtitle_id;
  if (raw === null || raw === undefined) {
    await pool.query('UPDATE file_subtitles SET selected = 0 WHERE file_id = ?', [file.id]);
  } else {
    const sub = await findSubtitle(file.id, raw);
    await pool.query('UPDATE file_subtitles SET selected = (id = ?) WHERE file_id = ?', [sub.id, file.id]);
  }
  const [rows] = await pool.query(`SELECT ${COLUMNS} FROM file_subtitles WHERE file_id = ? ORDER BY id`, [file.id]);
  res.json({ subtitles: rows.map(toPublic) });
};

// DELETE /api/files/:id/subtitles/:subId
exports.remove = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  const sub = await findSubtitle(file.id, req.params.subId);
  await pool.query('DELETE FROM file_subtitles WHERE id = ?', [sub.id]);
  await fs.promises.rm(storage.subtitlePath(file.id, sub.id, sub.format), { force: true }).catch(() => {});
  res.status(204).end();
};
