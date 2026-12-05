// Tests multi-connection downloads (services/pieceDownload.js through the real
// downloadService) against a fake site on :8080 that redirects to a "CDN" on
// 127.0.0.1:8080, sends data slowly per connection, and can refuse ranges,
// limit connections, drop a connection, or change the file. MySQL and Redis
// are in-memory fakes; activeJobs only hands out the AbortController.
//
//   node scripts/manual-tests/multi-connection.test.js
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');

const BACKEND = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const PORT = Number(process.env.TEST_PORT || 8080);
const WORK = path.join(require('os').tmpdir(), 'link-cloud-manual-tests', path.basename(__filename, '.js'));
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
Object.assign(process.env, {
  STORAGE_DIR: path.join(WORK, 'storage'),
  ALLOW_PRIVATE_TARGETS: 'true',
  MIN_FREE_DISK_MB: '0',
  MAX_FILE_MB: '0',
  USER_QUOTA_MB: '0',
  DOWNLOAD_CONNECTIONS: '8',
  DOWNLOAD_PIECE_ATTEMPTS: '3',
});
const stub = (rel, exports) => {
  const file = require.resolve(path.join(BACKEND, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

// ---- fakes
stub('src/config/redis.js', { connection: {}, client: {} });
const jobRows = new Map(); // id -> fields written by UPDATE jobs
const files = [];
stub('src/config/db.js', {
  query: async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const upd = /^UPDATE jobs SET (.+) WHERE id = \?$/.exec(s);
    if (upd) {
      const keys = upd[1].split(', ').map((k) => k.split(' = ')[0]);
      const row = jobRows.get(p.at(-1)) || {};
      keys.forEach((k, i) => (row[k] = p[i]));
      jobRows.set(p.at(-1), row);
      return [{}];
    }
    if (s.startsWith('SELECT 1 FROM files WHERE stored_name = ?')) return [files.filter((f) => f.stored_name === p[0])];
    if (s.startsWith('INSERT INTO files')) {
      files.push({ id: files.length + 1, original_name: p[1], stored_name: p[2], size: p[3] });
      return [{ insertId: files.length }];
    }
    if (s.includes('COALESCE(SUM')) return [[{ total: 0 }]];
    throw new Error(`fake db: unexpected query: ${s}`);
  },
});
const controllers = new Map();
stub('src/services/activeJobs.js', {
  registerController: (id, c) => controllers.set(id, c),
  unregisterController: (id) => controllers.delete(id),
  markStarted: async () => {},
  markFinished: async () => {},
});

const storage = require(path.join(BACKEND, 'src/services/storageService.js'));
storage.ensureStorage();
const downloadService = require(path.join(BACKEND, 'src/services/downloadService.js'));
const pieces = require(path.join(BACKEND, 'src/services/pieceDownload.js'));

// ---- fake site
const MB = 1024 * 1024;
let site;
function resetSite(overrides = {}) {
  site = {
    body: crypto.randomBytes(24 * MB), // 24 MB -> 6 pieces of 4 MB
    ranges: true,
    maxConnections: Infinity,
    dropOnce: false, // cut one later piece off after 1 MB, once
    chunkDelayMs: 1,
    chunkBytes: 64 * 1024,
    active: 0,
    maxActive: 0,
    requests: [],
    ...overrides,
  };
}
resetSite();

const server = http.createServer((req, res) => {
  site.requests.push({ host: req.headers.host, url: req.url, range: req.headers.range || null, cookie: req.headers.cookie || null, referer: req.headers.referer || null });
  if (req.headers.referer !== 'https://site.example/watch/1') {
    res.writeHead(403);
    return res.end();
  }
  if (req.headers.host.startsWith('localhost') && req.url === '/get/video.mp4') {
    if (req.headers.cookie !== 'session=abc') {
      res.writeHead(403);
      return res.end();
    }
    res.writeHead(302, { location: `http://127.0.0.1:${PORT}/cdn/clip.mp4?token=t` });
    return res.end();
  }
  if (!req.url.startsWith('/cdn/clip.mp4')) {
    res.writeHead(404);
    return res.end();
  }

  site.active += 1;
  site.maxActive = Math.max(site.maxActive, site.active);
  res.on('close', () => (site.active -= 1));
  if (site.active > site.maxConnections) {
    res.writeHead(429);
    return res.end('too many connections');
  }

  const total = site.body.length;
  let start = 0;
  let end = total - 1;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (site.ranges && m) {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
    if (start >= total) {
      res.writeHead(416, { 'content-range': `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, { 'content-type': 'video/mp4', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${total}` });
  } else {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': total });
  }

  const drop = site.dropOnce && start > 0;
  if (drop) site.dropOnce = false;
  const body = site.body; // a "changed" file mid-test must not affect this response
  let pos = start;
  let sent = 0;
  const pump = () => {
    if (res.destroyed) return;
    if (pos > end) return res.end();
    if (drop && sent >= MB) return res.socket.destroy();
    const next = Math.min(end + 1, pos + site.chunkBytes);
    const ok = res.write(body.subarray(pos, next));
    sent += next - pos;
    pos = next;
    if (ok) setTimeout(pump, site.chunkDelayMs);
    else res.once('drain', () => setTimeout(pump, site.chunkDelayMs));
  };
  pump();
});

const JOB = {
  user_id: 1,
  url: `http://localhost:${PORT}/get/video.mp4`,
  headers: { referer: 'https://site.example/watch/1' },
  cookie: 'session=abc',
};
const cdnRequests = () => site.requests.filter((r) => r.url.startsWith('/cdn/'));
const savedFile = () => fs.readFileSync(storage.filePath(files.at(-1).stored_name));
const leftovers = () => fs.readdirSync(storage.storageRoot).filter((f) => f !== '.tmp' && !files.some((x) => x.stored_name === f));

// Pause job `id` once `bytes` have been written (watching the DB progress writes).
function pauseAfter(id, bytes) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > 20000 || (jobRows.get(id)?.status === 'done')) {
        clearInterval(timer);
        return reject(new Error(`job ${id} never reached ${bytes} bytes while running`));
      }
      const row = jobRows.get(id);
      if (row && row.bytes_downloaded >= bytes && controllers.has(id)) {
        clearInterval(timer);
        controllers.get(id).abort(Object.assign(new Error('Paused'), { paused: true, retryable: false }));
        resolve();
      }
    }, 20);
  });
}

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  let failures = 0;
  const test = async (name, fn) => {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (err) {
      failures += 1;
      console.log(`FAIL  ${name}\n      ${err.stack.split('\n').slice(0, 3).join('\n      ')}`);
    }
  };

  await test('plan: small files and 1 connection are not split; pieces cover the file exactly', () => {
    assert.strictEqual(pieces.plan(7 * MB, 8), null);
    assert.strictEqual(pieces.plan(100 * MB, 1), null);
    const p = pieces.plan(166 * MB + 123, 8);
    assert.strictEqual(p.pieceBytes, 6 * MB);
    assert.strictEqual(p.done.length, Math.ceil((166 * MB + 123) / (6 * MB)));
    assert.strictEqual(pieces.plan(10 * 1024 * MB, 8).pieceBytes, 64 * MB);
  });

  await test('24 MB with Range: several connections at once, file intact, cookie only to the page host', async () => {
    resetSite();
    const result = await downloadService.run({ id: 1, ...JOB });
    assert.strictEqual(result.status, 'done');
    assert.ok(savedFile().equals(site.body), 'file intact');
    assert.strictEqual(files.at(-1).original_name, 'clip.mp4');
    assert.ok(site.maxActive >= 4, `max connections at once: ${site.maxActive}`);
    assert.ok(cdnRequests().length >= 6, `${cdnRequests().length} CDN requests`);
    assert.ok(cdnRequests().every((r) => r.cookie === null), 'CDN never gets the cookie');
    assert.ok(site.requests.every((r) => r.referer === 'https://site.example/watch/1'), 'referer on every request');
    assert.ok(!fs.existsSync(storage.jobTempDir(1)), 'no saved state left');
  });

  await test('server without Range: one connection, whole file', async () => {
    resetSite({ ranges: false });
    await downloadService.run({ id: 2, ...JOB });
    assert.ok(savedFile().equals(site.body));
    assert.strictEqual(cdnRequests().length, 1);
  });

  await test('small file (3 MB): the probe response is used, one request only', async () => {
    resetSite({ body: crypto.randomBytes(3 * MB) });
    await downloadService.run({ id: 3, ...JOB });
    assert.ok(savedFile().equals(site.body));
    assert.strictEqual(cdnRequests().length, 1);
    assert.strictEqual(cdnRequests()[0].range, 'bytes=0-');
  });

  await test('site allows only 2 connections (429 for more): carries on with fewer, file intact', async () => {
    resetSite({ maxConnections: 2 });
    await downloadService.run({ id: 4, ...JOB });
    assert.ok(savedFile().equals(site.body));
  });

  await test('a connection dropped mid-piece is retried from where it stopped', async () => {
    resetSite({ dropOnce: true });
    await downloadService.run({ id: 5, ...JOB });
    assert.ok(savedFile().equals(site.body));
    assert.strictEqual(site.dropOnce, false, 'the drop happened');
    const partialRetry = cdnRequests().some((r) => {
      const m = /^bytes=(\d+)-/.exec(r.range || '');
      return m && Number(m[1]) % (4 * MB) !== 0;
    });
    assert.ok(partialRetry, 'a retry started mid-piece');
  });

  await test('pause saves per-piece progress; resume continues each piece and the file is intact', async () => {
    resetSite({ chunkDelayMs: 10, chunkBytes: 16 * 1024 });
    const running = downloadService.run({ id: 6, ...JOB });
    await pauseAfter(6, 6 * MB);
    await assert.rejects(running, (err) => err.paused === true);
    const row = { ...jobRows.get(6) };
    assert.strictEqual(row.status, 'paused');
    const state = await pieces.loadState(6);
    assert.ok(state, 'state saved');
    assert.strictEqual(state.storedName, row.partial_stored_name);
    assert.strictEqual(pieces.doneBytes(state), row.bytes_downloaded, 'bytes_downloaded = sum of pieces');
    assert.ok(row.bytes_downloaded < site.body.length);
    const onDisk = fs.readFileSync(storage.filePath(row.partial_stored_name));
    state.done.forEach((d, i) => {
      const s = i * state.pieceBytes;
      assert.ok(onDisk.subarray(s, s + d).equals(site.body.subarray(s, s + d)), `piece ${i} bytes correct`);
    });

    site.requests.length = 0;
    Object.assign(site, { chunkDelayMs: 1, chunkBytes: 64 * 1024 });
    const result = await downloadService.run({
      id: 6,
      ...JOB,
      resumeFrom: row.bytes_downloaded,
      partialStoredName: row.partial_stored_name,
      knownTotal: row.bytes_total,
    });
    assert.strictEqual(result.status, 'done');
    assert.ok(savedFile().equals(site.body), 'resumed file intact');
    assert.strictEqual(files.at(-1).stored_name, row.partial_stored_name, 'same file continued');
    const asked = cdnRequests().map((r) => Number(/^bytes=(\d+)-/.exec(r.range)[1]));
    assert.ok(!asked.includes(0) || state.done[0] === 0, 'finished bytes not fetched again');
    assert.ok(!fs.existsSync(storage.jobTempDir(6)), 'state removed after finishing');
  });

  await test('resume after the remote file changed size: starts over, new file intact', async () => {
    resetSite({ chunkDelayMs: 10, chunkBytes: 16 * 1024 });
    const running = downloadService.run({ id: 7, ...JOB });
    await pauseAfter(7, 4 * MB);
    await assert.rejects(running, (err) => err.paused === true);
    const row = { ...jobRows.get(7) };
    site.body = crypto.randomBytes(20 * MB);
    Object.assign(site, { chunkDelayMs: 1, chunkBytes: 64 * 1024 });
    await downloadService.run({ id: 7, ...JOB, resumeFrom: row.bytes_downloaded, partialStoredName: row.partial_stored_name, knownTotal: row.bytes_total });
    assert.ok(savedFile().equals(site.body));
    assert.ok(!fs.existsSync(storage.filePath(row.partial_stored_name)) || files.at(-1).stored_name === row.partial_stored_name);
  });

  await test('a single-connection partial whose size does not match is not appended to', async () => {
    resetSite();
    const partial = await storage.uniqueStoredName('old.mp4');
    fs.writeFileSync(storage.filePath(partial), site.body.subarray(0, MB));
    await downloadService.run({ id: 8, ...JOB, resumeFrom: 2 * MB, partialStoredName: partial, knownTotal: site.body.length });
    assert.ok(savedFile().equals(site.body));
  });

  await test('refused for good (cookie gone): fails, explained, nothing left on disk', async () => {
    resetSite();
    const before = leftovers().length;
    await assert.rejects(downloadService.run({ id: 9, ...JOB, cookie: 'session=expired' }), /refused the download \(HTTP 403\)/);
    assert.strictEqual(leftovers().length, before);
  });

  server.close();
  console.log(failures ? `\n${failures} test(s) FAILED` : '\nAll tests passed');
  process.exit(failures ? 1 : 0);
})();
