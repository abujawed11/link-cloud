// Sends a stored file to the client, used both by the owner's routes
// (/api/files/:id/stream, /download) and by public share links (/api/s/:token).
const fs = require('fs');
const path = require('path');
const storage = require('./storageService');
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

// Serves the file inline (no Content-Disposition: attachment) with Range
// support, so <video>/<audio>/<img> tags and players can seek it directly.
async function sendInline(req, res, file) {
  const filePath = storage.filePath(file.stored_name);

  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return res.status(404).json({ error: 'File missing on disk' });
  }

  const mime = guessMime(file.mime_type, file.original_name) || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=3600');

  const range = req.headers.range;
  if (!range) {
    res.setHeader('Content-Length', stat.size);
    return fs.createReadStream(filePath).pipe(res);
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) {
    res.setHeader('Content-Range', `bytes */${stat.size}`);
    return res.status(416).end();
  }

  const start = match[1] ? parseInt(match[1], 10) : stat.size - parseInt(match[2], 10);
  const end = match[2] && match[1] ? parseInt(match[2], 10) : stat.size - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0 || end >= stat.size) {
    res.setHeader('Content-Range', `bytes */${stat.size}`);
    return res.status(416).end();
  }

  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
  res.setHeader('Content-Length', end - start + 1);
  fs.createReadStream(filePath, { start, end }).pipe(res);
}

// Content-Disposition: attachment, under downloadName(). Range requests are
// supported (express/send), so the Windows app can resume a broken download.
function sendAttachment(res, file) {
  res.download(storage.filePath(file.stored_name), downloadName(file), (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'File missing on disk' });
  });
}

module.exports = { downloadName, sendInline, sendAttachment };
