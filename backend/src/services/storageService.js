const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const env = require('../config/env');

const storageRoot = path.resolve(env.storageDir);

// Windows reserves these names (with or without an extension) regardless of
// case - CON, CON.txt, com1.mkv etc. all behave oddly or fail outright.
const RESERVED_WINDOWS_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

function ensureStorage() {
  fs.mkdirSync(storageRoot, { recursive: true });
}

// A real extension makes files browsable/openable straight from the storage
// folder (e.g. in Explorer) without exposing anything about the original
// name. Only a short alphanumeric suffix is trusted; anything else (an
// extension-looking string pulled from an untrusted filename) is dropped
// rather than appended to a path we construct.
function safeExtension(ext) {
  const match = /^\.[a-zA-Z0-9]{1,10}$/.exec(String(ext || ''));
  return match ? match[0].toLowerCase() : '';
}

// Fallback for when nothing usable is known about the file at all.
function newStoredName(ext) {
  return crypto.randomUUID() + safeExtension(ext);
}

function filePath(storedName) {
  // Guard against traversal regardless of where the name came from (a random
  // id, or - since stored names are now the sanitised real filename - text
  // that ultimately traces back to a remote server's response headers).
  const full = path.resolve(storageRoot, path.basename(storedName));
  if (path.dirname(full) !== storageRoot) throw new Error('Invalid stored name');
  return full;
}

// Strip path separators, control chars and reserved characters so the result
// is safe to use directly as a filename - not just inside Content-Disposition
// (where it always went) but now as the actual on-disk name too.
function sanitizeFilename(name) {
  let clean = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (clean.length > 200) {
    const ext = path.extname(clean).slice(0, 20);
    clean = clean.slice(0, 200 - ext.length) + ext;
  }
  // Windows silently drops trailing dots/spaces, which would desync the name
  // we think we wrote from the name actually on disk.
  clean = clean.replace(/[.\s]+$/, '');

  if (!clean) return 'download';

  const ext = path.extname(clean);
  const stem = clean.slice(0, clean.length - ext.length);
  if (RESERVED_WINDOWS_NAMES.has(stem.toLowerCase())) {
    clean = `_${stem}${ext}`;
  }
  return clean;
}

// Is `name` already some file row's stored_name? A file moved to R2 has no
// local copy any more, but its row keeps the name (files.stored_name is
// UNIQUE), so the disk alone can't tell whether a name is free. The query
// uses the column's collation, so it also catches names MySQL treats as equal
// (e.g. "Movie.mp4" vs "movie.mp4").
async function nameInDatabase(name) {
  // Loaded here, not at the top: keeps this module free of a load-time DB dependency.
  const pool = require('../config/db');
  const [rows] = await pool.query('SELECT 1 FROM files WHERE stored_name = ? LIMIT 1', [name]);
  return rows.length > 0;
}

// Picks a name close to `preferredName` that nothing is using yet - neither a
// file on disk nor a files row (see nameInDatabase) - so most downloads land
// under their real name; " (1)", " (2)", ... are appended only on an actual
// collision, the same convention Explorer uses.
// Not perfectly race-proof (a second download finishing the exact same
// millisecond could in principle pick the same candidate) - acceptable here
// since this app is not meant to serve heavy concurrent traffic; the write
// stream is still opened safely regardless of which name wins.
async function uniqueStoredName(preferredName) {
  const clean = sanitizeFilename(preferredName);
  const ext = path.extname(clean);
  const stem = clean.slice(0, clean.length - ext.length) || 'download';

  for (let n = 0; n <= 9999; n++) {
    const candidate = n === 0 ? clean : `${stem} (${n})${ext}`;
    if (fs.existsSync(filePath(candidate))) continue;
    if (await nameInDatabase(candidate)) continue;
    return candidate;
  }
  // Astronomically unlikely, but never loop forever or silently overwrite.
  return `${stem}-${crypto.randomUUID()}${ext}`;
}

// Free bytes on the volume holding the storage directory.
async function freeBytes() {
  try {
    const stats = await fs.promises.statfs(storageRoot);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null; // unknown: callers treat this as "do not block"
  }
}

// Does writing `bytes` more keep us above the configured free-space floor?
async function hasRoomFor(bytes) {
  const free = await freeBytes();
  if (free === null) return { ok: true, free: null };
  const needed = Number(bytes || 0) + env.limits.minFreeDiskBytes;
  return { ok: free >= needed, free };
}

// A private working folder for one job (HLS pieces before they are joined),
// inside the storage volume so the final rename into place is instant. The
// leading dot keeps it apart from real files (which never start with a dot -
// sanitizeFilename strips leading dots).
function jobTempDir(jobId) {
  return path.join(storageRoot, '.tmp', `job-${Number(jobId)}`);
}

async function removeJobTempDir(jobId) {
  await fs.promises.rm(jobTempDir(jobId), { recursive: true, force: true });
}

// Seek-bar preview thumbnails for one file (see services/storyboardService.js).
// Keyed by the numeric file id only, so no file name ever reaches this path.
// Dot-prefixed like .tmp, so it can't clash with a stored file.
function storyboardDir(fileId) {
  const id = Number(fileId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid file id');
  return path.join(storageRoot, '.storyboards', String(id));
}

// Where a storyboard is built before it is swapped into place.
function storyboardTempDir(fileId) {
  return `${storyboardDir(fileId)}.tmp`;
}

// Where the storyboard worker puts its own copy of the video while FFmpeg
// reads it: a hard link to the local file, or a download from R2.
function storyboardSourceDir(fileId) {
  const id = Number(fileId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid file id');
  return path.join(storageRoot, '.tmp', `sb-${id}`);
}

async function removeStoryboard(fileId) {
  await fs.promises.rm(storyboardDir(fileId), { recursive: true, force: true });
  await fs.promises.rm(storyboardTempDir(fileId), { recursive: true, force: true });
  await fs.promises.rm(storyboardSourceDir(fileId), { recursive: true, force: true });
}

// Library thumbnail of one file (see services/mediaInfoService.js): one JPEG,
// keyed by the numeric file id only, in a dot-prefixed folder like .storyboards.
function thumbnailPath(fileId) {
  const id = Number(fileId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid file id');
  return path.join(storageRoot, '.thumbnails', `${id}.jpg`);
}

async function removeThumbnail(fileId) {
  await fs.promises.rm(thumbnailPath(fileId), { force: true });
  await fs.promises.rm(`${thumbnailPath(fileId)}.tmp`, { force: true });
}

// External subtitle files of one video (see controllers/subtitleController.js):
// <id>.<format>, keyed by numeric ids only, in a dot-prefixed folder like .thumbnails.
function subtitleDir(fileId) {
  const id = Number(fileId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid file id');
  return path.join(storageRoot, '.subtitles', String(id));
}

function subtitlePath(fileId, subtitleId, format) {
  const id = Number(subtitleId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid subtitle id');
  if (!/^[a-z]{2,4}$/.test(String(format))) throw new Error('Invalid subtitle format');
  return path.join(subtitleDir(fileId), `${id}.${format}`);
}

async function removeSubtitles(fileId) {
  await fs.promises.rm(subtitleDir(fileId), { recursive: true, force: true });
}

// R2 (see services/r2Service.js). A file's bytes are on R2 only once the
// upload is verified; 'queued' and 'uploading' rows are still served locally.
function isOnR2(file) {
  return file?.storage_location === 'r2' && !!file.r2_key;
}

// R2 object key for a file: files/<id>/<uuid><ext>. Never contains the user's file name.
function newR2Key(fileId, ext) {
  const id = Number(fileId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid file id');
  return `files/${id}/${crypto.randomUUID()}${safeExtension(ext)}`;
}

async function removeFile(storedName) {
  try {
    await fs.promises.unlink(filePath(storedName));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

module.exports = {
  ensureStorage,
  newStoredName,
  uniqueStoredName,
  filePath,
  sanitizeFilename,
  safeExtension,
  removeFile,
  freeBytes,
  hasRoomFor,
  storageRoot,
  jobTempDir,
  removeJobTempDir,
  storyboardDir,
  storyboardTempDir,
  storyboardSourceDir,
  thumbnailPath,
  removeThumbnail,
  removeStoryboard,
  subtitleDir,
  subtitlePath,
  removeSubtitles,
  isOnR2,
  newR2Key,
};
