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
async function generateSheets(file, dir, { mode, interval, duration, onPercent }) {
  const passthrough = await passthroughArgs();

  // 1. Tiles. High JPEG quality: they are re-encoded once more in step 2.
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

  const frames = (await fs.promises.readdir(dir)).filter((n) => /^f_\d{5}\.jpg$/.test(n)).length;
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
  for (const name of await fs.promises.readdir(dir)) {
    if (name.startsWith('f_')) await fs.promises.unlink(path.join(dir, name));
  }
  return frames;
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
    'SELECT id, user_id, stored_name, original_name, mime_type, deleted_at FROM files WHERE id = ?',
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

  const source = storage.filePath(file.stored_name);
  const tmp = storage.storyboardTempDir(file.id);
  const finalDir = storage.storyboardDir(file.id);
  const started = Date.now();

  try {
    await fs.promises.rm(tmp, { recursive: true, force: true });
    await fs.promises.mkdir(tmp, { recursive: true });

    const duration = await probeDuration(source);
    const interval = duration < SHORT_VIDEO_SEC ? SHORT_INTERVAL_SEC : INTERVAL_SEC;
    const gap = await averageKeyframeGap(source);
    const mode = gap <= interval ? 'fast' : 'exact';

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

    const count = await generateSheets(source, tmp, { mode, interval, duration, onPercent });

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

    // Swap into place: a player never sees a half-written storyboard.
    await fs.promises.rm(finalDir, { recursive: true, force: true });
    await fs.promises.rename(tmp, finalDir);

    // Deleted for good while we worked? Don't leave the images behind.
    const [still] = await pool.query('SELECT id FROM files WHERE id = ?', [file.id]);
    if (!still[0]) {
      await storage.removeStoryboard(file.id).catch(() => {});
      return { skipped: 'file was deleted while generating' };
    }

    await setStatus(file.id, 'ready', 100);
    await push('ready', 100);
    await r2Uploads.promote(file.id); // an R2 upload waiting on this storyboard can go now
    const secs = Math.round((Date.now() - started) / 1000);
    console.log(
      `Storyboard for file ${file.id}: ${count} frames, ${sheets} sheet(s), ${mode} mode ` +
        `(keyframe gap ${Number.isFinite(gap) ? gap.toFixed(2) : 'n/a'}s), ${secs}s`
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
  }
}

/** Reads a ready storyboard's manifest, or null. */
async function readManifest(fileId) {
  try {
    const text = await fs.promises.readFile(path.join(storage.storyboardDir(fileId), 'index.json'), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Absolute path of one sheet image (number already validated by the caller). */
function sheetPath(fileId, sheet) {
  return path.join(storage.storyboardDir(fileId), `sb_${String(sheet).padStart(3, '0')}.jpg`);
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

module.exports = { generate, readManifest, sheetPath, stopAll, checkTools };
