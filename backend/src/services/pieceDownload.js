// Multi-connection downloads: one file fetched as numbered pieces over several
// connections at once, each piece written at its own offset in the file.
//
// Why: video CDNs limit every connection to roughly playback speed (~110 KB/s
// for a 480p tube video), so one connection takes as long as watching it.
// N connections give ~N times the speed. Only used when the server honours
// Range and says how big the file is; everything else stays single-connection
// (see downloadService.openStream).
//
// Resume: how far each piece got is kept in a small JSON file in the job's
// private folder (storage/.tmp/job-<id>/pieces.json), written when the job is
// paused. A resume continues every piece where it stopped. If that file is
// missing, the partial file is not trusted (its bytes are not contiguous).
//
// Sites that refuse extra connections (403 / 429 / 503 on a second request)
// are handled by shrinking: the refused connection gives its piece back and
// stops, the others carry on. Only when the last connection is refused does
// the download fail.
const fs = require('fs');
const path = require('path');
const storage = require('./storageService');
const { httpError } = require('./ssrfGuard');

const MB = 1024 * 1024;
const MIN_PIECE_BYTES = 4 * MB;
const MAX_PIECE_BYTES = 64 * MB;
const PIECES_PER_CONNECTION = 4; // smaller pieces near the end keep all connections busy
const SHRINK_STATUSES = new Set([403, 429, 503]);
const STATE_FILE = 'pieces.json';

/**
 * Split a file of `total` bytes for `connections` connections. Returns null
 * when it isn't worth it (one connection, or a file smaller than two pieces).
 * State shape: { total, pieceBytes, done: [bytes written per piece] }.
 */
function plan(total, connections) {
  if (!(connections > 1) || !(total >= 2 * MIN_PIECE_BYTES)) return null;
  const wanted = Math.ceil(total / (connections * PIECES_PER_CONNECTION) / MB) * MB;
  const pieceBytes = Math.min(MAX_PIECE_BYTES, Math.max(MIN_PIECE_BYTES, wanted));
  const count = Math.ceil(total / pieceBytes);
  return { total, pieceBytes, done: new Array(count).fill(0) };
}

const pieceStart = (state, i) => i * state.pieceBytes;
const pieceEnd = (state, i) => Math.min(state.total, (i + 1) * state.pieceBytes); // exclusive
const pieceLength = (state, i) => pieceEnd(state, i) - pieceStart(state, i);
const doneBytes = (state) => state.done.reduce((a, b) => a + b, 0);
const pendingPieces = (state) =>
  state.done.map((d, i) => i).filter((i) => state.done[i] < pieceLength(state, i));

// "bytes=<first unwritten byte>-<last byte of the piece>"
const rangeFor = (state, i) =>
  `bytes=${pieceStart(state, i) + state.done[i]}-${pieceEnd(state, i) - 1}`;

/**
 * A piece's response must be a 206 starting exactly where we asked, for a
 * file of the size we planned. Anything else means the server stopped
 * honouring ranges or the file changed: never write it at an offset.
 */
function checkResponse(res, state, i) {
  if (res.statusCode !== 206) {
    throw Object.assign(httpError(502, 'Remote server stopped honouring range requests'), {
      retryable: true,
      rangeUnsupported: true,
    });
  }
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)\s*$/.exec(res.headers['content-range'] || '');
  const start = pieceStart(state, i) + state.done[i];
  if (!m || Number(m[1]) !== start) {
    throw Object.assign(httpError(502, 'Remote server sent the wrong part of the file'), {
      retryable: true,
      rangeUnsupported: true,
    });
  }
  if (Number(m[3]) !== state.total) {
    throw Object.assign(httpError(502, 'The remote file changed during the download'), {
      retryable: true,
      fileChanged: true,
    });
  }
}

// ---- saved state (for pause / resume) ------------------------------------

const statePath = (jobId) => path.join(storage.jobTempDir(jobId), STATE_FILE);

async function saveState(jobId, state) {
  await fs.promises.mkdir(storage.jobTempDir(jobId), { recursive: true });
  const { storedName, total, pieceBytes, done } = state;
  await fs.promises.writeFile(statePath(jobId), JSON.stringify({ storedName, total, pieceBytes, done }));
}

// Returns the saved state, or null if there is none or it doesn't make sense.
async function loadState(jobId) {
  let parsed;
  try {
    parsed = JSON.parse(await fs.promises.readFile(statePath(jobId), 'utf8'));
  } catch {
    return null;
  }
  const { storedName, total, pieceBytes, done } = parsed || {};
  const valid =
    typeof storedName === 'string' &&
    Number.isSafeInteger(total) &&
    total > 0 &&
    Number.isSafeInteger(pieceBytes) &&
    pieceBytes > 0 &&
    Array.isArray(done) &&
    done.length === Math.ceil(total / pieceBytes);
  if (!valid) return null;
  const state = { storedName, total, pieceBytes, done };
  const sane = done.every((d, i) => Number.isSafeInteger(d) && d >= 0 && d <= pieceLength(state, i));
  return sane ? state : null;
}

const removeState = (jobId) => storage.removeJobTempDir(jobId);

// ---- the download --------------------------------------------------------

/**
 * Download every unfinished piece of `state` into `dest`.
 *
 * @param {object} o
 * @param {object} o.state - from plan() or loadState(); `done` is updated in
 *   place, counting only bytes the OS has accepted, so after a pause it is
 *   exactly what is on disk.
 * @param {string} o.dest - file path; created when `fresh`, else opened r+.
 * @param {boolean} o.fresh
 * @param {object} [o.firstRes] - an already open response for piece
 *   `firstIndex` (checked by the caller). May run past the piece's end (an
 *   open-ended "bytes=0-" probe): it is cut off there.
 * @param {number} [o.firstIndex]
 * @param {(range: string, signal: AbortSignal) => Promise<object>} o.fetchRange -
 *   GETs one range and resolves to the response (headers in).
 * @param {AbortSignal} o.signal - the job's signal (cancel / pause / timeouts).
 * @param {(bytes: number) => void} o.onBytes - called after every write; may
 *   throw (quota, size limit) to stop the whole download.
 * @param {number} o.connections
 * @param {number} o.attempts - tries per piece for network errors / 5xx.
 * @param {number} o.idleTimeoutMs
 */
async function download({
  state,
  dest,
  fresh,
  firstRes,
  firstIndex,
  fetchRange,
  signal,
  onBytes,
  connections,
  attempts,
  idleTimeoutMs,
}) {
  const fh = await fs.promises.open(dest, fresh ? 'w' : 'r+');
  // Stops the other connections as soon as one fails for good.
  const local = new AbortController();
  const both = AbortSignal.any([signal, local.signal]);
  const queue = pendingPieces(state);
  let handed = firstRes ? firstIndex : null;
  if (handed != null) queue.splice(queue.indexOf(handed), 1);
  let failure = null;
  let running = 0;

  async function writePiece(i, res) {
    let pos = pieceStart(state, i) + state.done[i];
    const end = pieceEnd(state, i);
    res.setTimeout(idleTimeoutMs, () => {
      res.destroy(httpError(504, 'Remote server stopped sending data', { retryable: true }));
    });
    // A request started before an abort can still be mid-read: stop it too.
    const onAbort = () => res.destroy(both.reason instanceof Error ? both.reason : new Error('Aborted'));
    if (both.aborted) onAbort();
    both.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const chunk of res) {
        const buf = chunk.length > end - pos ? chunk.subarray(0, end - pos) : chunk;
        const { bytesWritten } = await fh.write(buf, 0, buf.length, pos);
        pos += bytesWritten;
        state.done[i] += bytesWritten;
        onBytes(bytesWritten);
        if (pos >= end) break; // also ends an open-ended first response
      }
    } finally {
      both.removeEventListener('abort', onAbort);
      if (!res.destroyed) res.destroy();
    }
    if (pos < end) {
      throw httpError(502, 'Remote server closed the connection early', { retryable: true });
    }
  }

  async function worker(firstPiece, res) {
    running += 1;
    let i = firstPiece;
    let pending = res;
    try {
      while (!both.aborted) {
        if (i == null) {
          if (queue.length === 0) return;
          i = queue.shift();
        }
        for (let attempt = 1; ; attempt += 1) {
          try {
            const r = pending || (await fetchRange(rangeFor(state, i), both));
            pending = null;
            checkResponse(r, state, i);
            await writePiece(i, r);
            break;
          } catch (err) {
            pending = null;
            if (both.aborted) throw err;
            // The site doesn't want this many connections: give the piece
            // back to the others and stop this one.
            if (SHRINK_STATUSES.has(err.remoteStatus) && running > 1) {
              queue.unshift(i);
              return;
            }
            const transient = err.retryable !== false && !err.fileChanged && !err.rangeUnsupported;
            if (!transient || attempt >= attempts) throw err;
            await new Promise((r) => setTimeout(r, 500 * attempt));
          }
        }
        i = null;
      }
    } catch (err) {
      if (!failure && !signal.aborted) {
        failure = err;
        local.abort(err);
      }
    } finally {
      running -= 1;
    }
  }

  const count = Math.max(1, Math.min(connections, queue.length + (handed != null ? 1 : 0)));
  const workers = [];
  if (handed != null) workers.push(worker(handed, firstRes));
  while (workers.length < count) workers.push(worker(null, null));
  try {
    await Promise.all(workers);
  } finally {
    await fh.close().catch(() => {});
  }

  // The job's own abort (pause / cancel / time limit) wins: its reason is
  // what downloadService turns into the right status.
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
  if (failure) throw failure;
  if (doneBytes(state) !== state.total) {
    throw httpError(502, `Incomplete download (${doneBytes(state)} of ${state.total} bytes)`, {
      retryable: true,
    });
  }
}

module.exports = {
  plan,
  download,
  saveState,
  loadState,
  removeState,
  rangeFor,
  checkResponse,
  doneBytes,
  pendingPieces,
};
