// Builds a video's seek-bar preview thumbnails ("storyboard"): one small frame
// every few seconds, packed into JPEG sprite sheets, plus an index.json the
// players use to find the frame for any time. Runs in the worker process (see
// workers/storyboardWorker.js), one video at a time.
// Design: link-cloud-windows/docs/seek-preview-thumbnails.md.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const pool = require('../config/db');
const env = require('../config/env');
const storage = require('./storageService');
const r2 = require('./r2Service');
const r2Uploads = require('../queues/r2UploadQueue');
const { isVideoFile } = require('../utils/mimeGuess');

const TILE_WIDTH = 160;
const TILE_HEIGHT = 90;
const COLUMNS = 10;
const ROWS = 10;
const INTERVAL_SEC = 5;
const SHORT_VIDEO_SEC = 5 * 60; // shorter than this: a frame every SHORT_INTERVAL_SEC
const SHORT_INTERVAL_SEC = 2;
const KEYFRAME_PROBE_SEC = 300; // how much of the file to look at for keyframe spacing
const MANIFEST_VERSION = 1;

// Children currently running, so a worker shutdown can stop them.
const running = new Set();
let shuttingDown = false;

class StoryboardError extends Error {}

// ------------------------------------------------------------------ processes

/**
 * Runs a program (argument array, never a shell). Resolves with its stdout;
 * rejects with the tail of stderr. `onStdoutLine` sees stdout line by line.
 */
function run(cmd, args, { onStdoutLine, lowPriority = false } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    running.add(child);
    if (lowPriority && child.pid) {
      // Background work: never compete with streaming or downloads for CPU.
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
      } catch {
        /* not allowed on this system - run at normal priority */
      }
    }

    let stdout = '';
    let stderr = '';
    let pending = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      if (!onStdoutLine) {
        stdout += text;
        return;
      }
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) onStdoutLine(line.trim());
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on('error', (err) => {
      running.delete(child);
      if (err.code === 'ENOENT') reject(new StoryboardError(`${path.basename(cmd)} is not installed on the server`));
      else reject(err);
    });
    child.on('close', (code, signal) => {
      running.delete(child);
      if (code === 0) resolve(stdout);
      else {
        const why = signal ? `was stopped (${signal})` : `exited with code ${code}`;
        const detail = stderr.trim().split('\n').slice(-3).join(' ').trim();
        reject(new StoryboardError(`${path.basename(cmd)} ${why}${detail ? `: ${detail}` : ''}`));
      }
    });
  });
}

/** Stops every running FFmpeg/FFprobe (worker shutdown). */
function stopAll() {
  shuttingDown = true;
  for (const child of running) child.kill('SIGKILL');
  sourceDownload?.abort();
}

// ------------------------------------------------------------------ probing

async function probeDuration(file) {
  const out = await run(env.storyboards.ffprobePath, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    file,
  ]);
  const duration = Number.parseFloat(out.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new StoryboardError('Could not read the video length');
  return duration;
}

/**
 * Average gap between keyframes in the first few minutes, from the packet
 * flags (no decoding, so it takes about a second). Infinity when there are
 * fewer than two keyframes in that stretch.
 */
async function averageKeyframeGap(file) {
  const out = await run(env.storyboards.ffprobePath, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-read_intervals', `%+${KEYFRAME_PROBE_SEC}`,
    '-show_entries', 'packet=pts_time,flags',
    '-of', 'csv=p=0',
    file,
  ]);
  const times = [];
  for (const line of out.split('\n')) {
    const [time, flags] = line.trim().split(',');
    if (flags && flags.includes('K')) {
      const t = Number.parseFloat(time);
      if (Number.isFinite(t)) times.push(t);
    }
  }
  times.sort((a, b) => a - b);
  if (times.length < 2) return Infinity;
  return (times[times.length - 1] - times[0]) / (times.length - 1);
}

// ------------------------------------------------------------------ generating

// FFmpeg 5 renamed -vsync to -fps_mode. Passthrough keeps one output image per
// sheet; the default could duplicate sheets to fill a constant frame rate.
let fpsModeArgs = null;
async function passthroughArgs() {
  if (fpsModeArgs) return fpsModeArgs;
  let major = Infinity; // git builds ("N-12345-g...") are new
  try {
    const out = await run(env.hls.ffmpegPath, ['-hide_banner', '-version']);
    const m = /ffmpeg version n?(\d+)\./i.exec(out);
    if (m) major = Number(m[1]);
  } catch {
    /* the real run reports the error */
  }
  fpsModeArgs = major >= 5 ? ['-fps_mode', 'passthrough'] : ['-vsync', 'passthrough'];
  return fpsModeArgs;
}

/**
 * Two FFmpeg runs:
 *  1. pick a frame every `interval` seconds and write it as a letterboxed
 *     tile image - one output per frame, so -progress moves smoothly;
 *  2. pack the tiles 10x10 per JPEG sheet (takes a second or two).
 * Returns the number of frames. How step 1 decodes:
 *  - fast:  decode keyframes only. Right when keyframes are at least as dense
 *           as the interval (most web releases: every 1-2 s).
 *  - exact: decode every frame (deblocking skipped - invisible at 160x90),
 *           for files with sparse keyframes, where fast mode would repeat tiles.
 */
async function generateSheets(file, dir, { mode, interval, duration, onPercent, onRestart }) {
  const passthrough = await passthroughArgs();
  const removeTiles = async () => {
    for (const name of await fs.promises.readdir(dir)) {
      if (name.startsWith('f_')) await fs.promises.unlink(path.join(dir, name));
    }
  };
  const countTiles = async () =>
    (await fs.promises.readdir(dir)).filter((n) => /^f_\d{5}\.jpg$/.test(n)).length;

  // 1. Tiles. Fast mode trusts the container's keyframe flags; some encodes
  // flag frames the decoder doesn't treat as keyframes, so -skip_frame nokey
  // yields almost nothing (or nothing, and FFmpeg then fails opening the
  // encoder). Then the whole video is done again in exact mode.
  let usedMode = mode;
  if (mode === 'fast') {
    const wanted = Math.max(1, Math.floor(duration / interval));
    let fastFrames = 0;
    let fastError = null;
    try {
      await makeTiles(file, dir, { mode, interval, duration, onPercent, passthrough });
      fastFrames = await countTiles();
    } catch (err) {
      if (shuttingDown) throw err;
      fastError = err;
    }
    if (fastError || fastFrames < wanted * 0.9) {
      console.warn(
        `Storyboard: fast mode gave ${fastFrames}/${wanted} frames` +
          `${fastError ? ` (${fastError.message.slice(0, 200)})` : ''}; retrying in exact mode`
      );
      await removeTiles();
      onRestart?.();
      usedMode = 'exact';
      await makeTiles(file, dir, { mode: usedMode, interval, duration, onPercent, passthrough });
    }
  } else {
    await makeTiles(file, dir, { mode, interval, duration, onPercent, passthrough });
  }

  const frames = await countTiles();
  if (frames === 0) throw new StoryboardError('FFmpeg produced no images');

  // 2. Sheets of 10x10 tiles (the last one padded with black).
  await run(
    env.hls.ffmpegPath,
    [
      '-hide_banner', '-loglevel', 'error', '-nostats',
      '-framerate', '1',
      '-start_number', '0',
      '-i', path.join(dir, 'f_%05d.jpg'),
      '-vf', `tile=${COLUMNS}x${ROWS}`,
      ...passthrough,
      '-q:v', '5',
      '-start_number', '0',
      '-y',
      path.join(dir, 'sb_%03d.jpg'),
    ],
    { lowPriority: true }
  );
  onPercent(99);

  // The tiles are inside the sheets now.
  await removeTiles();
  return { frames, mode: usedMode };
}

/** Step 1 of generateSheets: one letterboxed tile image per `interval` seconds. */
async function makeTiles(file, dir, { mode, interval, duration, onPercent, passthrough }) {
  // High JPEG quality: they are re-encoded once more in step 2.
  const filter = [
    `fps=1/${interval}`,
    `scale=${TILE_WIDTH}:${TILE_HEIGHT}:force_original_aspect_ratio=decrease`,
    `pad=${TILE_WIDTH}:${TILE_HEIGHT}:(ow-iw)/2:(oh-ih)/2`,
  ].join(',');
  const decode = mode === 'fast' ? ['-skip_frame', 'nokey'] : ['-skip_loop_filter', 'all'];
  await run(
    env.hls.ffmpegPath,
    [
      '-hide_banner', '-loglevel', 'error', '-nostats',
      '-progress', 'pipe:1',
      ...decode,
      '-i', file,
      '-map', '0:v:0', '-an', '-sn', '-dn',
      '-vf', filter,
      ...passthrough,
      '-q:v', '2',
      '-start_number', '0',
      '-y',
      path.join(dir, 'f_%05d.jpg'),
    ],
    {
      lowPriority: true,
      onStdoutLine: (line) => {
        // -progress writes key=value lines; out_time_us is how far it has got.
        // (out_time_ms is also microseconds, despite the name - older FFmpeg.)
        const match = /^out_time_(?:us|ms)=(\d+)$/.exec(line);
        if (match) onPercent(Math.min(98, Math.floor((Number(match[1]) / 1e6 / duration) * 100)));
      },
    }
  );
}

// ------------------------------------------------------------------ source

// Cancels an R2 download in progress (worker shutdown).
let sourceDownload = null;

/**
 * The local file FFmpeg should read, and how to tidy up afterwards.
 * - 'local' row: the stored file itself, as before.
 * - any other state: a hard link to the local file in .tmp/sb-<id>/, so the R2
 *   upload worker (or "Delete local copy") deleting the original mid-run can't
 *   pull it out from under FFmpeg.
 * - no local file, but on R2: downloaded from R2 into .tmp/sb-<id>/ first.
 */
async function prepareSource(file) {
  const local = storage.filePath(file.stored_name);
  const noop = async () => {};
  if (!file.storage_location || file.storage_location === 'local') return { source: local, cleanup: noop };

  const dir = storage.storyboardSourceDir(file.id);
  const cleanup = () => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  await cleanup();
  await fs.promises.mkdir(dir, { recursive: true });
  const dest = path.join(dir, `source${storage.safeExtension(path.extname(file.stored_name))}`);

  try {
    await fs.promises.link(local, dest);
    return { source: dest, cleanup };
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Hard links not possible here: read the original, as before.
      await cleanup();
      return { source: local, cleanup: noop };
    }
  }

  if (!storage.isOnR2(file)) {
    await cleanup();
    throw new StoryboardError('The video file is missing');
  }
  const room = await storage.hasRoomFor(file.size_bytes);
  if (!room.ok) {
    await cleanup();
    throw new StoryboardError('Not enough free disk space to make previews for this video');
  }
  sourceDownload = new AbortController();
  try {
    await r2.downloadToFile(file.r2_key, dest, { expectedSize: file.size_bytes, abortSignal: sourceDownload.signal });
  } catch (err) {
    await cleanup();
    if (shuttingDown) throw err;
    throw new StoryboardError(`Could not fetch the video from cloud storage: ${err.message}`);
  } finally {
    sourceDownload = null;
  }
  return { source: dest, cleanup };
}

// ------------------------------------------------------------------ R2 storage

// Should this video's storyboard live on R2? Yes when the video itself is on
// R2 or on its way there, and R2 is configured.
const storyboardGoesToR2 = (file) =>
  r2.isConfigured() && !!file.storage_location && file.storage_location !== 'local';

const sheetName = (sheet) => `sb_${String(sheet).padStart(3, '0')}.jpg`;

// storyboards/<id>/<generatedAt>/ - a new prefix per generation, so a client
// still fetching the old sheets never gets a mix of two versions.
function r2Prefix(fileId, generatedAt) {
  const stamp = String(generatedAt).replace(/[^0-9TZ]/g, '');
  return `storyboards/${Number(fileId)}/${stamp}/`;
}

/** Uploads a built storyboard folder (sheets + index.json) to `prefix`. */
async function uploadFolder(dir, prefix, manifest) {
  for (let i = 0; i < manifest.sheets; i += 1) {
    const body = await fs.promises.readFile(path.join(dir, sheetName(i)));
    await r2.putBuffer(prefix + sheetName(i), body, 'image/jpeg');
  }
  await r2.putBuffer(prefix + 'index.json', Buffer.from(JSON.stringify(manifest, null, 2)), 'application/json');
}

/** Deletes an older storyboard version on R2, unless it is `keep`. Never throws. */
async function dropOldPrefix(oldPrefix, keep) {
  if (!oldPrefix || oldPrefix === keep) return;
  await r2.deletePrefix(oldPrefix).catch((err) =>
    console.warn(`Storyboards: could not delete old R2 images ${oldPrefix}: ${err.message}`)
  );
}

// ------------------------------------------------------------------ status

async function setStatus(fileId, status, progress, error = null) {
  await pool.query(
    'UPDATE files SET storyboard_status = ?, storyboard_progress = ?, storyboard_error = ? WHERE id = ?',
    [status, progress, error ? String(error).slice(0, 255) : null, fileId]
  );
}

// ------------------------------------------------------------------ job

/**
 * Generates the storyboard for bullJob.data.fileId. `report(snapshot)` pushes
 * live progress to the API process (job.updateProgress).
 */
async function generate(fileId, report) {
  const [rows] = await pool.query(
    `SELECT id, user_id, stored_name, original_name, mime_type, size_bytes, deleted_at,
            storage_location, r2_key
     FROM files WHERE id = ?`,
    [fileId]
  );
  const file = rows[0];
  if (!file) return { skipped: 'file no longer exists' };

  const push = (status, progress, error = null) =>
    Promise.resolve(report({ file_id: file.id, user_id: file.user_id, status, progress, error })).catch(() => {});

  if (file.deleted_at || !isVideoFile(file.mime_type, file.original_name)) {
    await setStatus(file.id, 'none', 0);
    await push('none', 0);
    return { skipped: file.deleted_at ? 'file is in the Trash' : 'not a video' };
  }

  await setStatus(file.id, 'processing', 0);
  await push('processing', 0);

  const tmp = storage.storyboardTempDir(file.id);
  const finalDir = storage.storyboardDir(file.id);
  const started = Date.now();
  let cleanupSource = async () => {};

  try {
    const prepared = await prepareSource(file);
    cleanupSource = prepared.cleanup;
    const source = prepared.source;

    await fs.promises.rm(tmp, { recursive: true, force: true });
    await fs.promises.mkdir(tmp, { recursive: true });

    const duration = await probeDuration(source);
    const interval = duration < SHORT_VIDEO_SEC ? SHORT_INTERVAL_SEC : INTERVAL_SEC;
    const gap = await averageKeyframeGap(source);
    let mode = gap <= interval ? 'fast' : 'exact';

    // Live progress on every whole percent; the database only every 5%.
    let lastPushed = 0;
    let lastSaved = 0;
    const onPercent = (pct) => {
      if (pct <= lastPushed) return;
      lastPushed = pct;
      push('processing', pct);
      if (pct - lastSaved >= 5) {
        lastSaved = pct;
        setStatus(file.id, 'processing', pct).catch(() => {});
      }
    };

    // Fast mode fell back to exact: progress starts over from 0.
    const onRestart = () => {
      lastPushed = 0;
      lastSaved = 0;
      push('processing', 0);
      setStatus(file.id, 'processing', 0).catch(() => {});
    };

    const built = await generateSheets(source, tmp, { mode, interval, duration, onPercent, onRestart });
    const count = built.frames;
    mode = built.mode;
    await cleanupSource(); // FFmpeg is done with it: free the space before uploading

    const sheets = (await fs.promises.readdir(tmp)).filter((n) => /^sb_\d{3}\.jpg$/.test(n)).length;
    const expected = Math.ceil(count / (COLUMNS * ROWS));
    if (sheets !== expected) throw new StoryboardError(`Expected ${expected} sheet(s), FFmpeg made ${sheets}`);

    const manifest = {
      version: MANIFEST_VERSION,
      generatedAt: new Date().toISOString(),
      mode,
      intervalSec: interval,
      tileWidth: TILE_WIDTH,
      tileHeight: TILE_HEIGHT,
      columns: COLUMNS,
      rows: ROWS,
      count,
      durationSec: Math.round(duration * 1000) / 1000,
      sheets,
    };
    await fs.promises.writeFile(path.join(tmp, 'index.json'), JSON.stringify(manifest, null, 2));

    // Where it was before (read now, not at the start: the R2 upload worker
    // may have moved the old one meanwhile).
    const [before] = await pool.query('SELECT storyboard_location, storyboard_prefix FROM files WHERE id = ?', [file.id]);
    const oldPrefix = before[0]?.storyboard_location === 'r2' ? before[0].storyboard_prefix : null;

    // On R2 when the video is; if that upload fails, keep it on local disk -
    // a working preview matters more than where it lives.
    let location = 'local';
    let prefix = null;
    if (storyboardGoesToR2(file)) {
      const candidate = r2Prefix(file.id, manifest.generatedAt);
      try {
        await uploadFolder(tmp, candidate, manifest);
        location = 'r2';
        prefix = candidate;
      } catch (err) {
        console.warn(`Storyboard for file ${file.id}: R2 upload failed, keeping it on local disk: ${err.message}`);
        await r2.deletePrefix(candidate).catch(() => {});
      }
    }

    await fs.promises.rm(finalDir, { recursive: true, force: true });
    if (location === 'local') {
      // Swap into place: a player never sees a half-written storyboard.
      await fs.promises.rename(tmp, finalDir);
    } else {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }

    // Deleted for good while we worked? Don't leave the images behind.
    const [result] = await pool.query(
      `UPDATE files SET storyboard_status = 'ready', storyboard_progress = 100, storyboard_error = NULL,
              storyboard_location = ?, storyboard_prefix = ?, storyboard_manifest = ?
       WHERE id = ?`,
      [location, prefix, JSON.stringify(manifest), file.id]
    );
    if (result.affectedRows === 0) {
      await storage.removeStoryboard(file.id).catch(() => {});
      if (prefix) await r2.deletePrefix(prefix).catch(() => {});
      return { skipped: 'file was deleted while generating' };
    }
    await dropOldPrefix(oldPrefix, prefix);

    await push('ready', 100);
    await r2Uploads.promote(file.id); // an R2 upload waiting on this storyboard can go now
    const secs = Math.round((Date.now() - started) / 1000);
    console.log(
      `Storyboard for file ${file.id}: ${count} frames, ${sheets} sheet(s), ${mode} mode ` +
        `(keyframe gap ${Number.isFinite(gap) ? gap.toFixed(2) : 'n/a'}s), ${secs}s, stored ${location}`
    );
    return manifest;
  } catch (err) {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
    if (shuttingDown) {
      // Not the video's fault: the worker is restarting. Back to 'queued';
      // the next worker start queues it again (workers/storyboardWorker.js).
      await setStatus(file.id, 'queued', 0).catch(() => {});
      await push('queued', 0);
      throw err;
    }
    const message = err instanceof StoryboardError ? err.message : `Storyboard failed: ${err.message}`;
    console.error(`Storyboard for file ${file.id} failed:`, err.message);
    await setStatus(file.id, 'failed', 0, message).catch(() => {});
    await push('failed', 0, message.slice(0, 255));
    await r2Uploads.promote(file.id); // a failed preview must not hold back the R2 upload
    throw err;
  } finally {
    await cleanupSource();
  }
}

/**
 * Moves a ready local storyboard to R2 (called by the R2 upload worker once
 * the video itself is on R2, and by the manual migration). Does nothing if
 * there is no ready local storyboard. If a new storyboard is being made
 * meanwhile, the copy is thrown away. Throws on R2 errors (the local one stays).
 */
async function moveToR2(fileId) {
  const [rows] = await pool.query(
    'SELECT id, storyboard_status, storyboard_location, storyboard_manifest FROM files WHERE id = ?',
    [fileId]
  );
  const row = rows[0];
  if (!row || row.storyboard_status !== 'ready' || row.storyboard_location === 'r2') return { moved: false };
  const manifest = await readManifest(row);
  if (!manifest) return { moved: false };

  const dir = storage.storyboardDir(row.id);
  const prefix = r2Prefix(row.id, manifest.generatedAt);
  try {
    await uploadFolder(dir, prefix, manifest);
  } catch (err) {
    await r2.deletePrefix(prefix).catch(() => {});
    throw err;
  }

  const [result] = await pool.query(
    `UPDATE files SET storyboard_location = 'r2', storyboard_prefix = ?, storyboard_manifest = ?
     WHERE id = ? AND storyboard_status = 'ready' AND (storyboard_location IS NULL OR storyboard_location = 'local')`,
    [prefix, JSON.stringify(manifest), row.id]
  );
  if (result.affectedRows === 0) {
    // Regenerated, deleted or already moved while we uploaded.
    await r2.deletePrefix(prefix).catch(() => {});
    return { moved: false };
  }
  await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  return { moved: true, prefix };
}

/**
 * A ready storyboard's manifest, or null. Takes a files row (with
 * storyboard_location and storyboard_manifest) or a file id. Storyboards made
 * before the manifest moved into the database are read from index.json on disk.
 */
async function readManifest(fileOrId) {
  let row = fileOrId;
  if (typeof fileOrId !== 'object' || fileOrId === null) {
    const [rows] = await pool.query(
      'SELECT id, storyboard_location, storyboard_manifest FROM files WHERE id = ?',
      [fileOrId]
    );
    row = rows[0];
    if (!row) return null;
  }
  const stored = row.storyboard_manifest;
  if (stored) {
    try {
      // MySQL hands JSON columns back parsed; MariaDB (JSON = LONGTEXT) as text.
      return typeof stored === 'string' ? JSON.parse(stored) : stored;
    } catch {
      return null;
    }
  }
  if (row.storyboard_location === 'r2') return null;
  try {
    const text = await fs.promises.readFile(path.join(storage.storyboardDir(row.id), 'index.json'), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Absolute path of one local sheet image (number already validated by the caller). */
function sheetPath(fileId, sheet) {
  return path.join(storage.storyboardDir(fileId), sheetName(sheet));
}

/** R2 key of one sheet image of a storyboard stored on R2, or null. */
function sheetKey(file, sheet) {
  if (file.storyboard_location !== 'r2' || !file.storyboard_prefix) return null;
  return file.storyboard_prefix + sheetName(sheet);
}

/** Startup check: logs a warning if FFmpeg/FFprobe can't be run. */
async function checkTools() {
  for (const [tool, args] of [
    [env.hls.ffmpegPath, ['-version']],
    [env.storyboards.ffprobePath, ['-version']],
  ]) {
    try {
      await run(tool, args);
    } catch (err) {
      console.warn(`Storyboards: ${tool} not usable (${err.message}). Storyboard jobs will fail until it is installed.`);
    }
  }
}

module.exports = { generate, moveToR2, readManifest, sheetPath, sheetKey, stopAll, checkTools };
