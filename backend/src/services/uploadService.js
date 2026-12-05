// Uploads from the user's own device, sent in pieces so a big video survives a
// dropped connection or a closed laptop:
//
//   POST   /api/uploads               {name, size, type?} -> {upload}  (start, or resume
//                                      an unfinished upload of the same name + size)
//   PUT    /api/uploads/:key/chunk?offset=N   raw bytes      -> {upload} or {upload, file}
//   GET    /api/uploads/:key          -> {upload}  (how far it got)
//   GET    /api/uploads               -> {uploads} (this user's unfinished ones)
//   DELETE /api/uploads/:key          discard an unfinished upload
//
// A piece must start exactly where the last accepted one ended (`offset` ==
// received_bytes); anything else gets 409 with the real offset so the client
// can carry on from there. Pieces are appended to a temp file; a piece that
// breaks off half-way is cut back off, so the temp file always matches
// received_bytes. When the last byte arrives the file moves into storage and
// becomes a normal `files` row - playable in the web app and the Windows player.
//
// Limits: the same per-file limit, per-user quota and free-disk floor as
// downloads. An unfinished upload reserves its full size against the quota.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const pool = require('../config/db');
const env = require('../config/env');
const storage = require('./storageService');
const storyboards = require('../queues/storyboardQueue');
const mediaInfo = require('../queues/mediaInfoQueue');
const r2Uploads = require('../queues/r2UploadQueue');
const libraryEvents = require('./libraryEvents');
const { userUsageBytes } = require('./downloadService');
const { httpError } = require('./ssrfGuard');
const { guessMime } = require('../utils/mimeGuess');

const KEY_RE = /^[a-f0-9]{32}$/;
const formatMb = (bytes) => `${Math.round(Number(bytes) / (1024 * 1024))} MB`;

// One piece at a time per upload (the API runs as a single process).
const busy = new Set();

const uploadsDir = () => path.join(storage.storageRoot, '.uploads');
function tempPath(key) {
  if (!KEY_RE.test(key)) throw httpError(404, 'Upload not found');
  return path.join(uploadsDir(), `${key}.part`);
}

const view = (row) => ({
  key: row.upload_key,
  name: row.original_name,
  size: Number(row.size_bytes),
  offset: Number(row.received_bytes),
  status: row.status,
  chunkSize: env.uploads.chunkBytes,
  updated_at: row.updated_at,
});

async function findOwned(userId, key) {
  if (!KEY_RE.test(String(key))) throw httpError(404, 'Upload not found');
  const [rows] = await pool.query('SELECT * FROM uploads WHERE upload_key = ? AND user_id = ?', [key, userId]);
  if (!rows[0]) throw httpError(404, 'Upload not found');
  return rows[0];
}

// Make the temp file match what the database says was received: cut off a
// piece that broke off half-way, or start over if the file went missing.
async function reconcile(row) {
  const file = tempPath(row.upload_key);
  const stat = await fs.promises.stat(file).catch(() => null);
  const received = Number(row.received_bytes);
  if (!stat) {
    await fs.promises.mkdir(uploadsDir(), { recursive: true });
    await fs.promises.writeFile(file, '');
    if (received !== 0) {
      await pool.query('UPDATE uploads SET received_bytes = 0 WHERE id = ?', [row.id]);
      row.received_bytes = 0;
    }
  } else if (stat.size !== received) {
    if (stat.size > received) await fs.promises.truncate(file, received);
    else {
      await pool.query('UPDATE uploads SET received_bytes = ? WHERE id = ?', [stat.size, row.id]);
      row.received_bytes = stat.size;
    }
  }
  return row;
}

function cleanName(raw) {
  const name = storage.sanitizeFilename(String(raw ?? '').slice(0, 400));
  if (!name || name === 'download') throw httpError(400, 'The file needs a name');
  return name;
}

/** Start an upload, or pick up an unfinished one of the same file (same name and size). */
async function start(userId, body) {
  const name = cleanName(body?.name);
  const size = Number(body?.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw httpError(400, 'Invalid file size');
  const { maxFileBytes, userQuotaBytes } = env.limits;
  if (maxFileBytes && size > maxFileBytes) {
    throw httpError(413, `File is larger than the ${formatMb(maxFileBytes)} limit`);
  }

  const [existing] = await pool.query(
    "SELECT * FROM uploads WHERE user_id = ? AND original_name = ? AND size_bytes = ? AND status = 'uploading' ORDER BY id DESC LIMIT 1",
    [userId, name, size]
  );
  if (existing[0]) return view(await reconcile(existing[0]));

  if (userQuotaBytes) {
    const used = await userUsageBytes(userId);
    if (used + size > userQuotaBytes) {
      throw httpError(507, `Not enough storage quota (${formatMb(used)} of ${formatMb(userQuotaBytes)} used)`);
    }
  }
  const room = await storage.hasRoomFor(size);
  if (!room.ok) throw httpError(507, 'Not enough free disk space on the server');

  const key = crypto.randomBytes(16).toString('hex');
  await fs.promises.mkdir(uploadsDir(), { recursive: true });
  await fs.promises.writeFile(tempPath(key), '', { flag: 'wx' });
  const mime = guessMime(typeof body?.type === 'string' ? body.type.slice(0, 255) : null, name);
  try {
    await pool.query(
      'INSERT INTO uploads (user_id, upload_key, original_name, size_bytes, mime_type) VALUES (?, ?, ?, ?, ?)',
      [userId, key, name, size, mime]
    );
  } catch (err) {
    await fs.promises.unlink(tempPath(key)).catch(() => {});
    throw err;
  }
  return view(await findOwned(userId, key));
}

async function status(userId, key) {
  return view(await reconcile(await findOwned(userId, key)));
}

async function listUnfinished(userId) {
  const [rows] = await pool.query(
    "SELECT * FROM uploads WHERE user_id = ? AND status = 'uploading' ORDER BY updated_at DESC",
    [userId]
  );
  return rows.map(view);
}

/** The last byte arrived: move the file into storage and record it like any other file. */
async function finish(row) {
  const storedName = await storage.uniqueStoredName(row.original_name);
  await fs.promises.rename(tempPath(row.upload_key), storage.filePath(storedName));
  let fileId;
  try {
    const [result] = await pool.query(
      `INSERT INTO files (user_id, original_name, stored_name, size_bytes, mime_type, source_url)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [row.user_id, row.original_name, storedName, row.size_bytes, row.mime_type, 'upload']
    );
    fileId = result.insertId;
  } catch (err) {
    // Put it back so the upload can be finished again rather than lost.
    await fs.promises.rename(storage.filePath(storedName), tempPath(row.upload_key)).catch(() => {});
    throw err;
  }
  await pool.query("UPDATE uploads SET status = 'done', file_id = ? WHERE id = ?", [fileId, row.id]);
  await storyboards.autoEnqueue(fileId, row.mime_type, row.original_name); // seek-bar previews; never throws
  await mediaInfo.autoEnqueue(fileId, row.mime_type, row.original_name); // library thumbnail + media info; never throws
  await r2Uploads.onNewFile(fileId); // after the storyboard, which it waits for; never throws
  libraryEvents.publish({ user_id: row.user_id, type: 'added', file_ids: [fileId], reason: 'upload' }); // never throws
  const [files] = await pool.query(
    `SELECT id, original_name, size_bytes, mime_type, source_url, created_at,
            storyboard_status, storyboard_progress, storyboard_error
     FROM files WHERE id = ?`,
    [fileId]
  );
  return files[0];
}

/**
 * Appends one piece (the raw request body) at `offset`. Returns the upload, plus
 * the new file once the last piece is in.
 */
async function appendChunk(userId, key, offsetParam, req) {
  const row = await findOwned(userId, key);
  if (row.status !== 'uploading') throw httpError(409, 'This upload is already complete');
  if (busy.has(row.upload_key)) throw httpError(409, 'This upload is already receiving a piece');
  busy.add(row.upload_key);
  try {
    await reconcile(row);
    const received = Number(row.received_bytes);
    const size = Number(row.size_bytes);
    const offset = Number(offsetParam);
    if (offset !== received) {
      throw Object.assign(httpError(409, 'Upload position mismatch'), { body: { offset: received } });
    }
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length <= 0) throw httpError(411, 'Each piece needs a Content-Length');
    if (length > env.uploads.chunkBytes) throw httpError(413, `Pieces can be at most ${formatMb(env.uploads.chunkBytes)}`);
    if (offset + length > size) throw httpError(400, 'This piece goes past the end of the file');
    const room = await storage.hasRoomFor(length);
    if (!room.ok) throw httpError(507, 'Not enough free disk space on the server');

    let written = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        written += chunk.length;
        if (written > length) return cb(httpError(400, 'The piece is longer than its Content-Length'));
        cb(null, chunk);
      },
    });
    const file = tempPath(row.upload_key);
    try {
      await pipeline(req, counter, fs.createWriteStream(file, { flags: 'a' }));
    } catch (err) {
      await fs.promises.truncate(file, received).catch(() => {});
      throw err.status ? err : httpError(400, 'The piece did not arrive completely; send it again');
    }
    if (written !== length) {
      await fs.promises.truncate(file, received).catch(() => {});
      throw httpError(400, 'The piece did not arrive completely; send it again');
    }

    const now = received + length;
    await pool.query('UPDATE uploads SET received_bytes = ? WHERE id = ?', [now, row.id]);
    row.received_bytes = now;
    if (now < size) return { upload: view(row) };

    const fileRow = await finish(row);
    row.status = 'done';
    return { upload: view(row), file: { ...fileRow, mime_type: guessMime(fileRow.mime_type, fileRow.original_name) } };
  } finally {
    busy.delete(row.upload_key);
  }
}

async function discard(userId, key) {
  const row = await findOwned(userId, key);
  if (row.status !== 'uploading') throw httpError(409, 'This upload is already complete');
  if (busy.has(row.upload_key)) throw httpError(409, 'This upload is receiving a piece right now; try again');
  await fs.promises.unlink(tempPath(row.upload_key)).catch(() => {});
  await pool.query('DELETE FROM uploads WHERE id = ?', [row.id]);
}

/**
 * Drops uploads nobody has touched for a while (and their reserved quota), and
 * finished uploads' history rows. Run at startup and then hourly.
 */
async function expireStale() {
  const seconds = Math.round(env.uploads.expiryMs / 1000);
  const [rows] = await pool.query(
    "SELECT id, upload_key FROM uploads WHERE status = 'uploading' AND updated_at < (NOW() - INTERVAL ? SECOND)",
    [seconds]
  );
  for (const row of rows) {
    if (busy.has(row.upload_key)) continue;
    await fs.promises.unlink(tempPath(row.upload_key)).catch(() => {});
    await pool.query('DELETE FROM uploads WHERE id = ?', [row.id]);
  }
  await pool.query("DELETE FROM uploads WHERE status = 'done' AND updated_at < (NOW() - INTERVAL 1 DAY)");
  if (rows.length) console.log(`Expired ${rows.length} unfinished upload(s)`);
  return rows.length;
}

module.exports = { start, status, listUnfinished, appendChunk, discard, expireStale, KEY_RE };
