// Sends a stored file to the client, used both by the owner's routes
// (/api/files/:id/stream, /download) and by public share links (/api/s/:token).
//
// Local files are served from disk with Range support. Files on R2
// (storage_location = 'r2', see R2_PLAN.md) are served by R2_SERVE_MODE:
//   redirect - 302 to a short-lived signed R2 URL; R2 handles Range itself, so
//              video bytes never pass through this server.
//   proxy    - streamed from R2 through this server, with the client's Range
//              header passed on. Same behaviour as a local file.
// Access checks happen in the callers before any of this runs.
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const pool = require('../config/db');
const env = require('../config/env');
const storage = require('./storageService');
const r2 = require('./r2Service');
const { guessMime } = require('../utils/mimeGuess');

// The name a download is saved under: the display name (if the user renamed
// the file) plus the original extension, else the original name.
// e.g. display "Sita Ramam", original "Sita.Ramam.2022.1080p.mkv" -> "Sita Ramam.mkv".
function downloadName(file) {
  const display = (file.display_name || '').trim();
  if (!display) return file.original_name;
  const ext = path.extname(file.original_name || '');
  const name = display.toLowerCase().endsWith(ext.toLowerCase()) ? display : display + ext;
  return storage.sanitizeFilename(name);
}

const mimeOf = (file) => guessMime(file.mime_type, file.original_name) || 'application/octet-stream';

/**
 * The local file is gone. The R2 upload worker sets storage_location = 'r2'
 * before it deletes the local copy, so a request that read the row just
 * before that can find it on R2 now. Returns the fresh row if so, else null.
 */
async function movedToR2(file) {
  try {
    const [rows] = await pool.query(
      'SELECT storage_location, r2_key, r2_keep_local FROM files WHERE id = ?',
      [file.id]
    );
    if (!rows[0]) return null;
    const fresh = { ...file, ...rows[0] };
    return storage.isOnR2(fresh) ? fresh : null;
  } catch {
    return null;
  }
}

// Parses a single "bytes=a-b" range against `size`. Returns { start, end },
// null for no Range header, or false when it can't be satisfied (416).
function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return false;
  const start = match[1] ? parseInt(match[1], 10) : size - parseInt(match[2], 10);
  const end = match[2] && match[1] ? Math.min(parseInt(match[2], 10), size - 1) : size - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0 || start >= size) return false;
  return { start, end };
}

// ------------------------------------------------------------------ R2

/**
 * `inline`: play in place (stream) vs save under downloadName (download).
 * `notAfter`: a Date the signed URL must not outlive (a share link's expiry).
 */
async function sendFromR2(req, res, file, { inline, notAfter }) {
  const mime = mimeOf(file);
  const name = downloadName(file);

  if (env.r2.serveMode === 'redirect') {
    let ttl = env.r2.signedUrlTtlSec;
    if (notAfter) {
      const left = Math.floor((new Date(notAfter).getTime() - Date.now()) / 1000);
      if (left < 1) return res.status(404).json({ error: 'This link has expired or does not exist.' });
      ttl = Math.min(ttl, left);
    }
    const url = await r2.signedGetUrl(file.r2_key, { fileName: name, contentType: mime, inline, expiresIn: ttl });
    // The redirect itself must never be cached: the URL inside it expires.
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, url);
  }

  // proxy
  const size = Number(file.size_bytes);
  const range = parseRange(req.headers.range, size);
  if (range === false) {
    res.setHeader('Content-Range', `bytes */${size}`);
    return res.status(416).end();
  }

  let obj;
  try {
    obj = await r2.getObjectStream(file.r2_key, range ? `bytes=${range.start}-${range.end}` : null);
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 416) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return res.status(416).end();
    }
    console.error(`R2: could not read file ${file.id}:`, err.message);
    return res.status(502).json({ error: 'Storage is not reachable right now, try again shortly' });
  }
  if (!obj) return res.status(404).json({ error: 'File missing from storage' });

  // No ETag/Last-Modified: local files never sent them, and the Windows
  // player treats a new one mid-playback as "the file changed".
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  if (inline) res.setHeader('Cache-Control', 'private, max-age=3600');
  else res.setHeader('Content-Disposition', r2.contentDisposition('attachment', name));
  if (obj.contentLength != null) res.setHeader('Content-Length', obj.contentLength);
  if (obj.status === 206 && obj.contentRange) {
    res.status(206);
    res.setHeader('Content-Range', obj.contentRange);
  }
  if (req.method === 'HEAD') {
    obj.body.destroy?.();
    return res.end();
  }
  pipeline(obj.body, res, (err) => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.warn(`R2: streaming file ${file.id} stopped: ${err.message}`);
    }
  });
}

// ------------------------------------------------------------------ public

// Serves the file inline (no Content-Disposition: attachment) with Range
// support, so <video>/<audio>/<img> tags and players can seek it directly.
async function sendInline(req, res, file, { notAfter } = {}) {
  if (storage.isOnR2(file)) return sendFromR2(req, res, file, { inline: true, notAfter });

  // Opening first means the worker deleting the local copy a moment later
  // can't break this response: the open handle keeps the data readable.
  let handle;
  try {
    handle = await fs.promises.open(storage.filePath(file.stored_name), 'r');
  } catch {
    const fresh = await movedToR2(file);
    if (fresh) return sendFromR2(req, res, fresh, { inline: true, notAfter });
    return res.status(404).json({ error: 'File missing on disk' });
  }

  let size;
  try {
    ({ size } = await handle.stat());
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }

  res.setHeader('Content-Type', mimeOf(file));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=3600');

  const range = parseRange(req.headers.range, size);
  if (range === false) {
    await handle.close().catch(() => {});
    res.setHeader('Content-Range', `bytes */${size}`);
    return res.status(416).end();
  }
  if (req.method === 'HEAD') {
    await handle.close().catch(() => {});
    res.setHeader('Content-Length', range ? range.end - range.start + 1 : size);
    if (range) {
      res.status(206);
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    }
    return res.end();
  }
  if (!range) {
    res.setHeader('Content-Length', size);
    return streamLocal(handle.createReadStream(), res, file);
  }
  res.status(206);
  res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  res.setHeader('Content-Length', range.end - range.start + 1);
  streamLocal(handle.createReadStream({ start: range.start, end: range.end }), res, file);
}

// pipeline (not .pipe): when the client goes away mid-response - browsers and
// the Windows player do this on every seek - the read stream is destroyed and
// its file handle closed at once, instead of staying open until garbage
// collection.
function streamLocal(source, res, file) {
  pipeline(source, res, (err) => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.warn(`Streaming file ${file.id} stopped: ${err.message}`);
    }
  });
}

// Content-Disposition: attachment, under downloadName(). Range requests are
// supported (express/send, or R2), so the Windows app can resume a broken download.
async function sendAttachment(req, res, file, { notAfter } = {}) {
  if (storage.isOnR2(file)) return sendFromR2(req, res, file, { inline: false, notAfter });

  await new Promise((resolve) => {
    res.download(storage.filePath(file.stored_name), downloadName(file), async (err) => {
      try {
        if (err && !res.headersSent) {
          const fresh = err.code === 'ENOENT' || err.status === 404 ? await movedToR2(file) : null;
          if (fresh) await sendFromR2(req, res, fresh, { inline: false, notAfter });
          else res.status(404).json({ error: 'File missing on disk' });
        }
      } catch (sendErr) {
        if (!res.headersSent) res.status(500).json({ error: 'Could not send the file' });
        console.error(`File ${file.id}: download failed:`, sendErr.message);
      }
      resolve();
    });
  });
}

module.exports = { downloadName, sendInline, sendAttachment };
