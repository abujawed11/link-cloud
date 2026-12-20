// Downloads an HLS stream sent from AJBrowser ("Send to Link Cloud") and saves
// it as one video file.
//
//   1. Read the playlist with the page's headers and cookie (a master playlist
//      picks its best quality and that quality's separate sound track).
//   2. Fetch every piece through the same SSRF-guarded client as normal
//      downloads, a few at a time, decrypting AES-128 pieces. Finished pieces
//      stay in the job's temp folder, so a BullMQ retry carries on instead of
//      starting over.
//   3. Join the pieces in order (MPEG-TS and fragmented MP4 both join by plain
//      concatenation), then let FFmpeg copy them into an .mp4, merging the
//      separate sound track if there is one. FFmpeg only reads these local
//      files - it never touches the network, the headers or the cookie.
//   4. Move the result into storage and record it as a normal `files` row.
//
// The cookie is sent only to the playlist's own host (where AJBrowser got it
// for), re-checked on every redirect - pieces often come from CDN hosts that
// must not receive the site's cookies. Like downloadService, a thrown error
// is the worker's to classify (retry / fail / cancelled).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const pool = require('../../config/db');
const env = require('../../config/env');
const storage = require('../storageService');
const storyboards = require('../../queues/storyboardQueue');
const mediaInfo = require('../../queues/mediaInfoQueue');
const r2Uploads = require('../../queues/r2UploadQueue');
const activeJobs = require('../activeJobs');
const { safeGet } = require('../httpClient');
const { httpError } = require('../ssrfGuard');
const { updateJob, assertCanStore } = require('../downloadService');
const hls = require('./hlsParser');
const { explainRemoteError } = require('../remoteErrors');

const DB_WRITE_INTERVAL_MS = 1000;
const EVENT_INTERVAL_MS = 500;
const SPEED_WINDOW_MS = 5000;
const DISK_RECHECK_MS = 10000;
const MAX_PIECE_BYTES = 512 * 1024 * 1024;
const MAX_KEY_BYTES = 1024;

const formatMb = (bytes) => `${Math.round(Number(bytes) / (1024 * 1024))} MB`;
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

// ---------------------------------------------------------------- network

function createFetcher(job, signal) {
  const headers = job.headers || {};
  const cookie = job.cookie || null;
  const cookieHost = cookie ? new URL(job.url).hostname.toLowerCase() : null;

  async function readBody(res, maxBytes) {
    res.setTimeout(env.limits.idleTimeoutMs, () => {
      res.destroy(httpError(504, 'Remote server stopped sending data', { retryable: true }));
    });
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      res.destroy();
      throw httpError(413, 'A piece of the stream is unexpectedly large');
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of res) {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy();
        throw httpError(413, 'A piece of the stream is unexpectedly large');
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }

  // One GET with retries for network hiccups and 5xx; 4xx fails at once.
  async function get(url, { range, maxBytes = MAX_PIECE_BYTES } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= env.hls.segmentAttempts; attempt += 1) {
      if (signal.aborted) throw signal.reason;
      try {
        const rangeHeader = range ? `bytes=${range.offset}-${range.offset + range.length - 1}` : undefined;
        const { res } = await safeGet(url, { signal, range: rangeHeader, headers, cookie, cookieHost });
        const ignoredRange = range && res.statusCode !== 206;
        // A server that ignores Range sends the whole file: cut our slice out of it.
        const body = await readBody(res, ignoredRange ? MAX_PIECE_BYTES : maxBytes);
        if (!ignoredRange) return body;
        if (body.length < range.offset + range.length) {
          throw httpError(502, 'The video site sent less data than the playlist promised', { retryable: true });
        }
        return body.subarray(range.offset, range.offset + range.length);
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        lastErr = explainRemoteError(err);
        if (lastErr.retryable === false) throw lastErr;
        await sleep(1000 * 2 ** (attempt - 1), signal);
      }
    }
    throw lastErr;
  }

  async function getText(url) {
    const body = await get(url, { maxBytes: hls.MAX_PLAYLIST_CHARS });
    return body.toString('utf8');
  }

  return { get, getText };
}

// ---------------------------------------------------------------- playlists

// The playlist(s) to download: picture (or picture + sound) and an optional separate sound track.
async function loadTracks(job, fetcher) {
  let playlist = hls.parsePlaylist(await fetcher.getText(job.url), job.url);
  let audioUri = job.audioUrl || null;

  if (playlist.type === 'master') {
    const picked = hls.pickVariant(playlist);
    audioUri = audioUri || picked.audioUri;
    playlist = hls.parsePlaylist(await fetcher.getText(picked.variant.uri), picked.variant.uri);
    if (playlist.type !== 'media') throw new hls.HlsError('The stream playlist could not be read');
  }
  hls.assertDownloadable(playlist);

  const tracks = [{ name: 'video', media: playlist }];
  if (audioUri) {
    const audio = hls.parsePlaylist(await fetcher.getText(audioUri), audioUri);
    if (audio.type !== 'media') throw new hls.HlsError('The stream sound track could not be read');
    hls.assertDownloadable(audio);
    tracks.push({ name: 'audio', media: audio });
  }
  return tracks;
}

// ---------------------------------------------------------------- pieces

const mapKey = (map) => (map ? `${map.uri}#${map.range ? `${map.range.offset}:${map.range.length}` : ''}` : '');

/**
 * Downloads one track's pieces into `<dir>/<name>/`, skipping pieces a previous
 * attempt already finished. Returns a function that joins them into one file
 * and resolves to its path - called later, once every track has downloaded,
 * so the job can show 'processing' for the whole join + FFmpeg stage.
 */
async function downloadTrack(track, dir, fetcher, progress, signal) {
  const folder = path.join(dir, track.name);
  await fs.promises.mkdir(folder, { recursive: true });
  const { segments } = track.media;
  const keys = new Map(); // key URI -> Promise<Buffer>, fetched once and shared
  const maps = new Map(); // mapKey -> file path

  const keyFor = (uri) => {
    if (!keys.has(uri)) {
      const p = fetcher.get(uri, { maxBytes: MAX_KEY_BYTES }).then((buf) => {
        if (buf.length !== 16) throw new hls.HlsError('The stream encryption key is not valid (the link may have expired)');
        return buf;
      });
      p.catch(() => keys.delete(uri)); // a failed key fetch may be retried by the next piece
      keys.set(uri, p);
    }
    return keys.get(uri);
  };

  // Init sections (fragmented MP4) are shared by many pieces: one file each.
  const distinctMaps = [...new Map(segments.filter((s) => s.map).map((s) => [mapKey(s.map), s.map])).values()];
  for (const [i, map] of distinctMaps.entries()) {
    const file = path.join(folder, `map-${i}.seg`);
    maps.set(mapKey(map), file);
    if (fs.existsSync(file)) continue;
    const data = await fetcher.get(map.uri, { range: map.range });
    await fs.promises.writeFile(`${file}.part`, data);
    await fs.promises.rename(`${file}.part`, file);
  }

  const pieceFile = (i) => path.join(folder, `${String(i).padStart(6, '0')}.seg`);

  // Pieces finished by an earlier attempt still count towards progress.
  for (let i = 0; i < segments.length; i += 1) {
    const stat = await fs.promises.stat(pieceFile(i)).catch(() => null);
    if (stat) progress.pieceDone(stat.size, false);
  }

  let cursor = 0;
  let failure = null;
  async function worker() {
    while (!failure && !signal.aborted) {
      const i = cursor;
      cursor += 1;
      if (i >= segments.length) return;
      const file = pieceFile(i);
      if (fs.existsSync(file)) continue;
      const segment = segments[i];
      try {
        let data = await fetcher.get(segment.uri, { range: segment.range });
        if (segment.key) {
          const key = await keyFor(segment.key.uri);
          const decipher = crypto.createDecipheriv('aes-128-cbc', key, hls.ivFor(segment));
          try {
            data = Buffer.concat([decipher.update(data), decipher.final()]);
          } catch {
            throw new hls.HlsError('A piece of the stream could not be decrypted (wrong or expired key)');
          }
        }
        await fs.promises.writeFile(`${file}.part`, data);
        await fs.promises.rename(`${file}.part`, file);
        progress.pieceDone(data.length, true);
      } catch (err) {
        failure = failure || err;
      }
    }
  }
  await Promise.all(Array.from({ length: env.hls.segmentConcurrency }, worker));
  if (signal.aborted) throw signal.reason;
  if (failure) throw failure;

  // Join in order; an init section goes in front of the pieces that use it.
  // Each piece is deleted as soon as it's appended, so disk use stays ~1x.
  // (One file handle written chunk by chunk: piping thousands of pieces into a
  // single stream would pile up listeners on it.)
  return async function join() {
    const joined = path.join(dir, `${track.name}.${track.media.isFragmentedMp4 ? 'mp4' : 'ts'}`);
    const out = await fs.promises.open(joined, 'w');
    const append = async (file) => {
      for await (const chunk of fs.createReadStream(file)) await out.write(chunk);
    };
    try {
      let currentMap = null;
      for (let i = 0; i < segments.length; i += 1) {
        if (signal.aborted) throw signal.reason;
        const key = mapKey(segments[i].map);
        if (segments[i].map && key !== currentMap) {
          await append(maps.get(key));
          currentMap = key;
        }
        await append(pieceFile(i));
        await fs.promises.unlink(pieceFile(i));
      }
    } finally {
      await out.close();
    }
    return joined;
  };
}

// ---------------------------------------------------------------- ffmpeg

function runFfmpeg(args, signal) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(env.hls.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (err) {
      return reject(err);
    }
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    const onAbort = () => child.kill('SIGKILL');
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) return reject(signal.reason);
      if (code === 0) return resolve();
      reject(Object.assign(new Error(`FFmpeg failed (exit ${code}): ${stderr.trim().split('\n').pop() || 'no output'}`), { ffmpegFailed: true }));
    });
  });
}

/**
 * Copies the joined track(s) into one .mp4 (no re-encoding). Returns the final
 * file and its extension. Without FFmpeg (or if it can't handle the file), a
 * single-track stream is kept as it is (.ts / fragmented .mp4) so the user still
 * gets their video; picture + separate sound can't be delivered without it.
 */
async function assemble(joinedFiles, dir, jobId, signal) {
  const output = path.join(dir, 'output.mp4');
  const input = (file) => ['-protocol_whitelist', 'file', '-i', file];
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
  if (joinedFiles.length === 1) {
    args.push(...input(joinedFiles[0]), '-map', '0:v?', '-map', '0:a?');
  } else {
    args.push(...input(joinedFiles[0]), ...input(joinedFiles[1]), '-map', '0:v:0?', '-map', '1:a:0');
  }
  args.push('-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', output);

  try {
    await runFfmpeg(args, signal);
    return { file: output, ext: '.mp4', mime: 'video/mp4' };
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    const missing = err.code === 'ENOENT';
    if (joinedFiles.length > 1) {
      throw httpError(
        500,
        missing
          ? 'FFmpeg is not installed on the server; it is needed to merge this stream\'s picture and sound'
          : `Could not merge the stream's picture and sound. ${err.message}`,
        { retryable: false }
      );
    }
    console.warn(`Job ${jobId}: ${missing ? 'FFmpeg not found' : err.message}; keeping the stream as downloaded`);
    const joined = joinedFiles[0];
    const isMp4 = joined.endsWith('.mp4');
    return { file: joined, ext: isMp4 ? '.mp4' : '.ts', mime: isMp4 ? 'video/mp4' : 'video/mp2t' };
  }
}

// ---------------------------------------------------------------- the job

function filenameFor(job, ext) {
  let base = String(job.title || '').trim();
  if (!base) {
    try {
      base = path.posix.basename(new URL(job.url).pathname).replace(/\.m3u8$/i, '');
    } catch {
      base = '';
    }
  }
  base = storage.sanitizeFilename(base || 'video').replace(/\.(m3u8|mp4|ts|mkv|webm)$/i, '');
  return `${base}${ext}`;
}

// What an abort really meant: cancel, the time limit, a disk problem... A
// pause is not offered for streams (the API refuses it), but if one arrives
// anyway it is treated as a cancel - there is no partial file to resume from.
function abortReason(controller) {
  const reason = controller.signal.reason;
  if (reason?.paused) return Object.assign(new Error('Stream downloads cannot be paused'), { cancelled: true, retryable: false });
  if (reason instanceof Error) return reason;
  return Object.assign(new Error('Download cancelled'), { cancelled: true, retryable: false });
}

/**
 * Run one attempt of an HLS job.
 *
 * @param {object} job - `{id, user_id, url, audioUrl?, title?, pageUrl?, headers?, cookie?}`;
 *   `url` is the (media or master) playlist.
 * @param {{progress(snapshot): void}} [reporter]
 *
 * The temp folder is removed on success, cancel and any non-retryable failure;
 * after a retryable one it is kept for the next attempt - the worker calls
 * cleanup() if no attempt is left.
 */
async function run(job, reporter = { progress() {} }) {
  const report = (snapshot) => {
    try {
      reporter.progress(snapshot);
    } catch {
      /* a broken reporter must not break the download */
    }
  };

  const controller = new AbortController();
  const { signal } = controller;
  activeJobs.registerController(job.id, controller);
  await activeJobs.markStarted(job.user_id, job.id).catch(() => {});
  const totalTimer = env.limits.totalTimeoutMs
    ? setTimeout(
        () => controller.abort(Object.assign(new Error('Download exceeded the time limit'), { retryable: true })),
        env.limits.totalTimeoutMs
      )
    : null;

  const dir = storage.jobTempDir(job.id);
  let keepTemp = false;
  let diskTimer = null;
  try {
    await updateJob(job.id, { status: 'downloading', error: null, progress: 0, bytes_downloaded: 0, bytes_total: null });
    report({ id: job.id, user_id: job.user_id, status: 'downloading', progress: 0, bytes_downloaded: 0, bytes_total: null, speed_bps: 0 });

    const { quotaRemaining } = await assertCanStore(job.user_id, null, { excludeJobId: job.id });
    await fs.promises.mkdir(dir, { recursive: true });

    const fetcher = createFetcher(job, signal);
    const tracks = await loadTracks(job, fetcher);
    const totalPieces = tracks.reduce((n, t) => n + t.media.segments.length, 0);

    // ---- progress: pieces done drive the percentage; bytes are extrapolated
    let piecesDone = 0;
    let received = 0;
    let lastEvent = 0;
    let lastDbWrite = 0;
    const window = [{ at: Date.now(), bytes: 0 }];
    const speedBps = () => {
      const now = Date.now();
      while (window.length > 1 && now - window[0].at > SPEED_WINDOW_MS) window.shift();
      const span = now - window[0].at;
      return span > 250 ? Math.max(0, Math.round(((received - window[0].bytes) / span) * 1000)) : 0;
    };
    const progress = {
      pieceDone(bytes, fresh) {
        piecesDone += 1;
        received += bytes;
        if (env.limits.maxFileBytes && received > env.limits.maxFileBytes) {
          controller.abort(httpError(413, `Video is larger than the ${formatMb(env.limits.maxFileBytes)} limit`));
          return;
        }
        if (quotaRemaining != null && received > quotaRemaining) {
          controller.abort(httpError(507, 'Storage quota reached'));
          return;
        }
        if (fresh) window.push({ at: Date.now(), bytes: received });
        const pct = Math.min(99, Math.floor((piecesDone / totalPieces) * 100));
        const estimate = piecesDone ? Math.round((received / piecesDone) * totalPieces) : null;
        const now = Date.now();
        if (now - lastEvent >= EVENT_INTERVAL_MS) {
          lastEvent = now;
          report({
            id: job.id,
            user_id: job.user_id,
            status: 'downloading',
            progress: pct,
            bytes_downloaded: received,
            bytes_total: estimate,
            speed_bps: speedBps(),
          });
        }
        if (now - lastDbWrite >= DB_WRITE_INTERVAL_MS) {
          lastDbWrite = now;
          updateJob(job.id, { progress: pct, bytes_downloaded: received, bytes_total: estimate }).catch(() => {});
        }
      },
    };

    diskTimer = setInterval(() => {
      storage
        .hasRoomFor(0)
        .then((room) => {
          if (!room.ok) controller.abort(Object.assign(new Error('Server ran out of disk space'), { retryable: true }));
        })
        .catch(() => {});
    }, DISK_RECHECK_MS);

    const joiners = [];
    for (const track of tracks) {
      joiners.push(await downloadTrack(track, dir, fetcher, progress, signal));
    }
    clearInterval(diskTimer);
    diskTimer = null;

    // Everything is downloaded; joining the pieces and FFmpeg can take a while
    // on a big stream, so say so instead of leaving the bar frozen at ~99%.
    await updateJob(job.id, { status: 'processing', progress: 100, bytes_downloaded: received, bytes_total: received });
    report({
      id: job.id,
      user_id: job.user_id,
      status: 'processing',
      progress: 100,
      bytes_downloaded: received,
      bytes_total: received,
      speed_bps: null,
    });

    const joinedFiles = [];
    for (const join of joiners) joinedFiles.push(await join());

    // Copying into .mp4 briefly needs about as much room again.
    const joinedBytes = (await Promise.all(joinedFiles.map((f) => fs.promises.stat(f)))).reduce((n, s) => n + s.size, 0);
    const room = await storage.hasRoomFor(joinedBytes);
    if (!room.ok) throw httpError(507, 'Not enough free disk space on the server', { retryable: true });

    const result = await assemble(joinedFiles, dir, job.id, signal);
    const originalName = filenameFor(job, result.ext);
    const storedName = await storage.uniqueStoredName(originalName);
    await fs.promises.rename(result.file, storage.filePath(storedName));
    const { size } = await fs.promises.stat(storage.filePath(storedName));

    let fileId;
    try {
      const [row] = await pool.query(
        `INSERT INTO files (user_id, original_name, stored_name, size_bytes, mime_type, source_url)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [job.user_id, originalName, storedName, size, result.mime, job.pageUrl || job.url]
      );
      fileId = row.insertId;
    } catch (err) {
      await storage.removeFile(storedName).catch(() => {});
      throw err;
    }

    await storyboards.autoEnqueue(fileId, result.mime, originalName); // seek-bar previews; never throws
    await mediaInfo.autoEnqueue(fileId, result.mime, originalName); // library thumbnail + media info; never throws
    await r2Uploads.onNewFile(fileId); // after the storyboard, which it waits for; never throws

    const done = {
      id: job.id,
      user_id: job.user_id,
      status: 'done',
      progress: 100,
      bytes_downloaded: size,
      bytes_total: size,
      file_id: fileId,
      kind: 'hls', // the API's library event uses it as the reason
    };
    await updateJob(job.id, { status: 'done', progress: 100, bytes_downloaded: size, bytes_total: size, file_id: fileId });
    report(done);
    return done;
  } catch (err) {
    const final = signal.aborted ? abortReason(controller) : err;
    // A retryable failure keeps the finished pieces for the next attempt.
    keepTemp = !final.cancelled && final.retryable !== false;
    throw final;
  } finally {
    if (totalTimer) clearTimeout(totalTimer);
    if (diskTimer) clearInterval(diskTimer);
    activeJobs.unregisterController(job.id);
    await activeJobs.markFinished(job.user_id, job.id).catch(() => {});
    if (!keepTemp) await storage.removeJobTempDir(job.id).catch(() => {});
  }
}

/** Drops a job's leftover pieces (the worker calls this when no retry is coming). */
const cleanup = (jobId) => storage.removeJobTempDir(jobId);

module.exports = { run, cleanup, filenameFor };
