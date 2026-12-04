// Library thumbnail ("poster") and media info for one file: FFprobe reads the
// duration, resolution, codecs and audio/subtitle languages; FFmpeg grabs one
// frame ~10% in (30% if that one is nearly black) as a small JPEG. Runs in the
// worker process (workers/mediaInfoWorker.js), once per file, so every client
// just downloads the result instead of streaming the video to work it out.
// Design: link-cloud-windows/docs/library-thumbnails.md.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const pool = require('../config/db');
const env = require('../config/env');
const storage = require('./storageService');
const r2 = require('./r2Service');
const { isMediaFile, isVideoFile } = require('../utils/mimeGuess');

const INFO_VERSION = 1;
const THUMB_MAX_WIDTH = 640;
const FIRST_GRAB = 0.1; // fraction of the duration
const SECOND_GRAB = 0.3; // used when the first frame is nearly black
// Average luma (full range, 0-255) below this counts as "nearly black": a fade
// or a title card. The same rule the Windows app used.
const DARK_LUMA = 18;
const RUN_TIMEOUT_MS = 60 * 1000;
// FFmpeg reads R2 files over HTTPS through a signed URL; ample for a 60 s run.
const SIGNED_URL_TTL_SEC = 10 * 60;

const running = new Set();
let shuttingDown = false;

class MediaInfoError extends Error {}

// ------------------------------------------------------------------ processes

/**
 * Runs a program (argument array, never a shell). Resolves with
 * { stdout, stderr }; rejects with the tail of stderr. Killed after
 * RUN_TIMEOUT_MS.
 */
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    running.add(child);
    if (child.pid) {
      // Background work: never compete with streaming or downloads for CPU.
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
      } catch {
        /* not allowed on this system - run at normal priority */
      }
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, RUN_TIMEOUT_MS);

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-64 * 1024);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      running.delete(child);
      if (err.code === 'ENOENT') reject(new MediaInfoError(`${path.basename(cmd)} is not installed on the server`));
      else reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      running.delete(child);
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const why = timedOut
        ? `took longer than ${RUN_TIMEOUT_MS / 1000}s`
        : signal
          ? `was stopped (${signal})`
          : `exited with code ${code}`;
      const detail = stderr.trim().split('\n').slice(-3).join(' ').trim();
      reject(new MediaInfoError(`${path.basename(cmd)} ${why}${detail ? `: ${detail}` : ''}`));
    });
  });
}

/** Stops every running FFmpeg/FFprobe (worker shutdown). */
function stopAll() {
  shuttingDown = true;
  for (const child of running) child.kill('SIGKILL');
}

// ------------------------------------------------------------------ source

/**
 * What FFmpeg/FFprobe should read: the local file when there is one (also a
 * local spare of an R2 file), otherwise a short-lived signed R2 URL. FFmpeg
 * seeks with range requests, so only a few MB of an R2 file are fetched.
 * `inputArgs` limits which protocols the input may open: a crafted file (for
 * example a playlist renamed to .mkv) must not make FFmpeg fetch other URLs
 * or read other local files.
 */
async function resolveSource(file) {
  const local = storage.filePath(file.stored_name);
  if (fs.existsSync(local)) {
    return { source: local, inputArgs: ['-protocol_whitelist', 'file'], where: 'local' };
  }
  if (storage.isOnR2(file) && r2.isConfigured()) {
    const url = await r2.signedGetUrl(file.r2_key, { expiresIn: SIGNED_URL_TTL_SEC });
    return { source: url, inputArgs: ['-protocol_whitelist', 'https,tls,tcp'], where: 'r2' };
  }
  throw new MediaInfoError('The file is missing');
}

// ------------------------------------------------------------------ probing

const language = (stream) => {
  const lang = String(stream.tags?.language || '').trim().toLowerCase();
  return lang && lang !== 'und' ? lang : null;
};

function parseRatio(text) {
  const m = /^(\d+):(\d+)$/.exec(String(text || ''));
  if (!m) return null;
  const num = Number(m[1]);
  const den = Number(m[2]);
  return num > 0 && den > 0 ? num / den : null;
}

function rotationOf(stream) {
  const fromSide = (stream.side_data_list || []).find((d) => d.rotation != null)?.rotation;
  const value = Number(fromSide ?? stream.tags?.rotate ?? 0);
  return Number.isFinite(value) ? Math.abs(Math.round(value)) % 180 : 0;
}

/**
 * Runs FFprobe and turns its streams into { durationMs, info, videoStream }.
 * `info.width`/`height` are the display size: corrected for the sample aspect
 * ratio and for rotation, the way the picture is actually shown.
 */
async function probe(source, inputArgs) {
  const { stdout } = await run(env.storyboards.ffprobePath, [
    '-v', 'error',
    ...inputArgs,
    '-show_format', '-show_streams',
    '-of', 'json',
    source,
  ]);
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new MediaInfoError('Could not read the file information');
  }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const format = data.format || {};

  // Cover art in audio/video files is a "video" stream too: skip it.
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);

  let seconds = Number.parseFloat(format.duration);
  if (!Number.isFinite(seconds) || seconds <= 0) seconds = Number.parseFloat(video?.duration);
  const durationMs = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;

  let width = null;
  let height = null;
  if (video && video.width > 0 && video.height > 0) {
    width = video.width;
    height = video.height;
    const sar = parseRatio(video.sample_aspect_ratio);
    if (sar && sar !== 1) width = Math.round(width * sar);
    if (rotationOf(video) === 90) [width, height] = [height, width];
  }

  const bitRate = Number.parseInt(format.bit_rate, 10);
  const info = {
    version: INFO_VERSION,
    width,
    height,
    videoCodec: video?.codec_name || null,
    audio: streams
      .filter((s) => s.codec_type === 'audio')
      .map((s) => ({ codec: s.codec_name || null, language: language(s), channels: s.channels || null })),
    subtitles: streams
      .filter((s) => s.codec_type === 'subtitle')
      .map((s) => ({ codec: s.codec_name || null, language: language(s) })),
    container: format.format_name || null,
    bitRate: Number.isFinite(bitRate) && bitRate > 0 ? bitRate : null,
  };
  return { durationMs, info, videoStream: video || null };
}

// ------------------------------------------------------------------ thumbnail

/**
 * Grabs one frame at `atSec` into `dest` (JPEG, w x h). Input seeking (-ss
 * before -i) jumps straight to the nearest keyframe, so this decodes only a
 * frame or two. Resolves with the frame's average luma, or null when FFmpeg
 * wrote nothing (e.g. a seek past the real end of the file).
 */
async function grabFrame(source, inputArgs, streamIndex, atSec, w, h, dest) {
  await fs.promises.rm(dest, { force: true });
  const { stderr } = await run(env.hls.ffmpegPath, [
    '-hide_banner', '-nostats',
    // 'info' so the metadata filter's YAVG line reaches stderr.
    '-loglevel', 'info',
    ...inputArgs,
    '-ss', atSec.toFixed(3),
    '-i', source,
    '-map', `0:${streamIndex}`,
    '-an', '-sn', '-dn',
    '-frames:v', '1',
    // yuvj420p: full-range 8-bit, so HDR/10-bit sources give a normal JPEG and
    // YAVG is on the same 0-255 scale for every file.
    '-vf', `scale=${w}:${h},setsar=1,format=yuvj420p,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG`,
    '-c:v', 'mjpeg', '-q:v', '3',
    '-f', 'image2', '-update', '1',
    '-y', dest,
  ]);
  const stat = await fs.promises.stat(dest).catch(() => null);
  if (!stat || stat.size === 0) return null;
  const matches = [...stderr.matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)];
  const luma = matches.length ? Number.parseFloat(matches[matches.length - 1][1]) : NaN;
  return Number.isFinite(luma) ? luma : 255; // unknown: treat as bright enough
}

/** Thumbnail size: at most THUMB_MAX_WIDTH wide, never upscaled, even numbers. */
function thumbSize(width, height) {
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const w = even(Math.min(THUMB_MAX_WIDTH, width));
  return { w, h: even((w * height) / width) };
}

/**
 * Makes the thumbnail into `dest`. Returns true when one was written. Tries
 * 10% in, then 30% if that frame is nearly black (and keeps the 30% frame
 * even if it is dark too), then the very start if seeking produced nothing.
 */
async function makeThumbnail(source, inputArgs, videoStream, info, durationMs, dest) {
  const { w, h } = thumbSize(info.width, info.height);
  const seconds = (durationMs || 0) / 1000;
  const alt = `${dest}.alt`;
  try {
    const first = seconds >= 1 ? seconds * FIRST_GRAB : 0;
    let luma = await grabFrame(source, inputArgs, videoStream.index, first, w, h, dest);
    if (luma !== null && luma < DARK_LUMA && seconds >= 1 && !shuttingDown) {
      const second = await grabFrame(source, inputArgs, videoStream.index, seconds * SECOND_GRAB, w, h, alt);
      if (second !== null) await fs.promises.rename(alt, dest);
    }
    if (luma === null && first > 0 && !shuttingDown) {
      luma = await grabFrame(source, inputArgs, videoStream.index, 0, w, h, dest);
    }
    return luma !== null;
  } finally {
    await fs.promises.rm(alt, { force: true }).catch(() => {});
  }
}

// ------------------------------------------------------------------ storage

// Should this file's thumbnail live on R2? Yes when the file itself is on R2
// or on its way there, and R2 is configured (same rule as storyboards).
const thumbGoesToR2 = (file) =>
  r2.isConfigured() && !!file.storage_location && file.storage_location !== 'local';

// thumbnails/<id>/<stamp>.jpg - a new key per generation, so a cached URL
// never shows a mix of old and new.
function r2Key(fileId, generatedAt) {
  const stamp = generatedAt.toISOString().replace(/[^0-9TZ]/g, '');
  return `thumbnails/${Number(fileId)}/${stamp}.jpg`;
}

// ------------------------------------------------------------------ status

async function setStatus(fileId, status, error = null) {
  await pool.query('UPDATE files SET media_status = ?, media_error = ? WHERE id = ?', [
    status,
    error ? String(error).slice(0, 255) : null,
    fileId,
  ]);
}

// ------------------------------------------------------------------ job

/**
 * Probes file `fileId` and makes its thumbnail. `report(snapshot)` pushes the
 * status to the API process (job.updateProgress). `finalAttempt` false means
 * BullMQ will try again after a failure, so the row goes back to 'queued'
 * instead of 'failed'.
 */
async function generate(fileId, report, { finalAttempt = true } = {}) {
  const [rows] = await pool.query(
    `SELECT id, user_id, stored_name, original_name, mime_type, deleted_at,
            storage_location, r2_key, thumb_location, thumb_key
     FROM files WHERE id = ?`,
    [fileId]
  );
  const file = rows[0];
  if (!file) return { skipped: 'file no longer exists' };

  const push = (snapshot) =>
    Promise.resolve(report({ file_id: file.id, user_id: file.user_id, error: null, ...snapshot })).catch(() => {});

  if (file.deleted_at || !isMediaFile(file.mime_type, file.original_name)) {
    await setStatus(file.id, 'none');
    await push({ media_status: 'none' });
    return { skipped: file.deleted_at ? 'file is in the Trash' : 'not a video or audio file' };
  }

  await setStatus(file.id, 'processing');
  await push({ media_status: 'processing' });

  const started = Date.now();
  const tmp = `${storage.thumbnailPath(file.id)}.tmp`;
  let uploadedKey = null;

  try {
    const { source, inputArgs, where } = await resolveSource(file);
    const { durationMs, info, videoStream } = await probe(source, inputArgs);

    // The thumbnail: only for videos with a real picture. If the frame grab
    // fails, the media info is still worth keeping - the card just shows the
    // placeholder.
    let hasThumb = false;
    if (videoStream && info.width && info.height && isVideoFile(file.mime_type, file.original_name)) {
      await fs.promises.mkdir(path.dirname(tmp), { recursive: true });
      try {
        hasThumb = await makeThumbnail(source, inputArgs, videoStream, info, durationMs, tmp);
      } catch (err) {
        if (shuttingDown) throw err;
        console.warn(`Media info for file ${file.id}: no thumbnail (${err.message})`);
      }
    }

    // Whole seconds: the TIMESTAMP column has no fractions, and clients key
    // their caches on the value they get back.
    const generatedAt = hasThumb ? new Date(Math.floor(Date.now() / 1000) * 1000) : null;
    let location = null;
    if (hasThumb) {
      location = 'local';
      if (thumbGoesToR2(file)) {
        const key = r2Key(file.id, generatedAt);
        try {
          await r2.putBuffer(key, await fs.promises.readFile(tmp), 'image/jpeg');
          uploadedKey = key;
          location = 'r2';
        } catch (err) {
          // A working thumbnail matters more than where it lives.
          console.warn(`Media info for file ${file.id}: R2 upload failed, keeping the thumbnail on local disk: ${err.message}`);
        }
      }
      if (location === 'local') await fs.promises.rename(tmp, storage.thumbnailPath(file.id));
    }
    await fs.promises.rm(tmp, { force: true }).catch(() => {});

    // Where the previous thumbnail was (read now: a regeneration may have
    // finished meanwhile).
    const [before] = await pool.query('SELECT thumb_location, thumb_key FROM files WHERE id = ?', [file.id]);
    const old = before[0] || {};

    const [result] = await pool.query(
      `UPDATE files SET media_status = 'ready', media_error = NULL, media_info = ?, duration_ms = ?,
              thumb_location = ?, thumb_key = ?, thumb_generated_at = ?
       WHERE id = ?`,
      [JSON.stringify(info), durationMs, location, uploadedKey, generatedAt, file.id]
    );
    if (result.affectedRows === 0) {
      // Deleted for good while we worked: don't leave the image behind.
      await storage.removeThumbnail(file.id).catch(() => {});
      if (uploadedKey) await r2.deleteObject(uploadedKey).catch(() => {});
      return { skipped: 'file was deleted while generating' };
    }

    // Drop the previous version (unless it is the very file we just wrote).
    if (old.thumb_location === 'r2' && old.thumb_key && old.thumb_key !== uploadedKey) {
      await r2.deleteObject(old.thumb_key).catch((err) =>
        console.warn(`Media info: could not delete old thumbnail ${old.thumb_key}: ${err.message}`)
      );
    }
    if (old.thumb_location === 'local' && location !== 'local') {
      await storage.removeThumbnail(file.id).catch(() => {});
    }

    await push({
      media_status: 'ready',
      media_info: info,
      duration_ms: durationMs,
      thumb_generated_at: generatedAt ? generatedAt.toISOString() : null,
    });
    const ms = Date.now() - started;
    console.log(
      `Media info for file ${file.id}: ${durationMs ? `${Math.round(durationMs / 1000)}s` : 'no duration'}, ` +
        `${info.width ? `${info.width}x${info.height}` : 'no video'}, ` +
        `thumbnail ${hasThumb ? `stored ${location}` : 'none'}, read from ${where}, ${ms}ms`
    );
    return { ready: true, hasThumb };
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    if (uploadedKey) await r2.deleteObject(uploadedKey).catch(() => {});
    if (shuttingDown || !finalAttempt) {
      // Not the end: the worker is restarting (the next start queues it
      // again), or BullMQ will retry in a moment.
      await setStatus(file.id, 'queued').catch(() => {});
      await push({ media_status: 'queued' });
      throw err;
    }
    const message = err instanceof MediaInfoError ? err.message : `Could not read the file: ${err.message}`;
    console.error(`Media info for file ${file.id} failed:`, err.message);
    await setStatus(file.id, 'failed', message).catch(() => {});
    await push({ media_status: 'failed', error: message.slice(0, 255) });
    throw err;
  }
}

/** Startup check: logs a warning if FFmpeg/FFprobe can't be run. */
async function checkTools() {
  for (const tool of [env.hls.ffmpegPath, env.storyboards.ffprobePath]) {
    try {
      await run(tool, ['-version']);
    } catch (err) {
      console.warn(`Media info: ${tool} not usable (${err.message}). Thumbnails will fail until it is installed.`);
    }
  }
}

module.exports = { generate, stopAll, checkTools };
