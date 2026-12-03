// Tests "Send to Link Cloud" for direct files: the real job controller and the
// real downloadService against a fake video site that demands a Referer and a
// cookie and redirects to a CDN host. MySQL, Redis and the BullMQ queue are
// in-memory fakes; activeJobs is a no-op.
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');

// The backend folder (these scripts live in backend/scripts/manual-tests/).
const BACKEND = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const WORK = path.join(require('os').tmpdir(), 'link-cloud-manual-tests', require('path').basename(__filename, '.js'));
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
Object.assign(process.env, {
  STORAGE_DIR: path.join(WORK, 'storage'),
  ALLOW_PRIVATE_TARGETS: 'true',
  MIN_FREE_DISK_MB: '0',
  MAX_FILE_MB: '0',
  USER_QUOTA_MB: '0',
});
const stub = (rel, exports) => {
  const file = require.resolve(path.join(BACKEND, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

// ---- fakes
const redis = new Map();
const ttl = new Map();
stub('src/config/redis.js', {
  connection: {},
  client: {
    set: async (k, v, ex, secs) => (redis.set(k, v), ttl.set(k, secs), 'OK'),
    get: async (k) => redis.get(k) ?? null,
    del: async (k) => (redis.delete(k), 1),
  },
});
const jobs = [];
const files = [];
stub('src/config/db.js', {
  query: async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT INTO jobs (user_id, url, title)')) {
      jobs.push({ id: jobs.length + 1, user_id: p[0], kind: 'http', url: p[1], title: p[2], status: 'queued' });
      return [{ insertId: jobs.length }];
    }
    if (s.startsWith('SELECT * FROM jobs WHERE id = ? AND user_id = ?')) return [jobs.filter((j) => j.id === Number(p[0]) && j.user_id === p[1])];
    if (s.startsWith('SELECT * FROM jobs WHERE id = ?')) return [jobs.filter((j) => j.id === p[0])];
    if (s.startsWith("UPDATE jobs SET status = 'cancelled'")) {
      jobs.find((j) => j.id === p[0]).status = 'cancelled';
      return [{}];
    }
    if (s.startsWith('UPDATE jobs SET')) return [{}];
    if (s.startsWith('SELECT 1 FROM files WHERE stored_name = ?')) return [files.filter((f) => f.stored_name === p[0])];
    if (s.startsWith('INSERT INTO files')) {
      files.push({ id: files.length + 1, original_name: p[1], stored_name: p[2], size: p[3], source_url: p[5] });
      return [{ insertId: files.length }];
    }
    if (s.includes('COALESCE(SUM')) return [[{ total: 0 }]];
    throw new Error(`fake db: unexpected query: ${s}`);
  },
});
const queued = [];
stub('src/queues/downloadQueue.js', {
  addDownloadJob: async (data) => queued.push(data),
  getBullJob: async () => null,
});
stub('src/services/activeJobs.js', {
  countActive: async () => 0,
  registerController() {},
  unregisterController() {},
  markStarted: async () => {},
  markFinished: async () => {},
});
stub('src/services/jobEvents.js', { publish() {}, withLive: (j) => j });

const storage = require(path.join(BACKEND, 'src/services/storageService.js'));
storage.ensureStorage();
const controller = require(path.join(BACKEND, 'src/controllers/jobController.js'));
const downloadService = require(path.join(BACKEND, 'src/services/downloadService.js'));
const jobSecrets = require(path.join(BACKEND, 'src/services/jobSecrets.js'));

// ---- fake video site: www (page host, sets cookie) on :8080, CDN on :8000
const VIDEO = crypto.randomBytes(3 * 1024 * 1024);
const seen = [];
function handler(req, res) {
  seen.push({ host: req.headers.host, path: req.url, cookie: req.headers.cookie || null, referer: req.headers.referer || null, range: req.headers.range || null });
  if (req.headers.referer !== 'https://site.example/watch/1') {
    res.writeHead(403);
    return res.end('hotlink protection');
  }
  if (req.headers.host.startsWith('localhost') && req.url === '/get/video.mp4') {
    if (req.headers.cookie !== 'session=abc') {
      res.writeHead(403);
      return res.end('sign in');
    }
    res.writeHead(302, { location: 'http://127.0.0.1:8000/cdn/clip-480p.mp4?token=t' });
    return res.end();
  }
  if (req.url.startsWith('/cdn/clip-480p.mp4')) {
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m) {
      const start = Number(m[1]);
      res.writeHead(206, { 'content-type': 'video/mp4', 'content-length': VIDEO.length - start, 'content-range': `bytes ${start}-${VIDEO.length - 1}/${VIDEO.length}` });
      return res.end(VIDEO.subarray(start));
    }
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': VIDEO.length });
    return res.end(VIDEO);
  }
  res.writeHead(404);
  res.end();
}
const servers = [http.createServer(handler).listen(8080), http.createServer(handler).listen(8000)];

// Calls a controller like Express would.
async function call(fn, { body = {}, params = {}, user = 1 } = {}) {
  let status = 200;
  let json;
  const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; } };
  try {
    await fn({ body, params, user: { id: user } }, res);
  } catch (err) {
    return { status: err.status || 500, body: { error: err.message } };
  }
  return { status, body: json };
}

const SENT = {
  url: 'http://localhost:8080/get/video.mp4',
  title: 'My clip 480p.mp4',
  headers: { Referer: 'https://site.example/watch/1', 'User-Agent': 'AJBrowser-test', Authorization: 'drop-me' },
  cookie: 'session=abc',
};

(async () => {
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

  await test('POST /api/jobs from AJBrowser: title stored, headers + cookie only in Redis (7-day expiry), not in the queue', async () => {
    const r = await call(controller.create, { body: SENT });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.job.title, 'My clip 480p.mp4');
    const secrets = await jobSecrets.get(r.body.job.id);
    assert.deepStrictEqual(secrets, { headers: { referer: 'https://site.example/watch/1', 'user-agent': 'AJBrowser-test' }, cookie: 'session=abc' });
    assert.strictEqual(ttl.get(`job-secrets:${r.body.job.id}`), 7 * 24 * 3600);
    assert.ok(!JSON.stringify(queued.at(-1)).includes('session=abc'), 'cookie not in queue data');
  });

  await test('the web form (url only) stores no secrets; bad header values are refused', async () => {
    const r = await call(controller.create, { body: { url: 'http://localhost:8080/x.mp4' } });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(await jobSecrets.get(r.body.job.id), null);
    const bad = await call(controller.create, { body: { url: 'http://localhost:8080/x.mp4', headers: { Referer: 'a\r\nX: y' } } });
    assert.strictEqual(bad.status, 400);
  });

  await test('download with the sent headers: cookie to the page host only, not the CDN; file saved intact', async () => {
    seen.length = 0;
    const secrets = await jobSecrets.get(1);
    const result = await downloadService.run({ id: 1, user_id: 1, url: SENT.url, ...secrets });
    assert.strictEqual(result.status, 'done');
    const file = files.at(-1);
    assert.strictEqual(file.original_name, 'clip-480p.mp4');
    assert.ok(fs.readFileSync(storage.filePath(file.stored_name)).equals(VIDEO));
    const site = seen.filter((s) => s.host.startsWith('localhost'));
    const cdn = seen.filter((s) => s.host.startsWith('127.0.0.1'));
    assert.ok(site.every((s) => s.cookie === 'session=abc'));
    assert.ok(cdn.length && cdn.every((s) => s.cookie === null), 'CDN must not get the cookie');
    assert.ok(seen.every((s) => s.referer === 'https://site.example/watch/1'));
  });

  await test('resuming a paused download sends the headers again (with a Range)', async () => {
    seen.length = 0;
    const partial = await storage.uniqueStoredName('resume.mp4');
    fs.writeFileSync(storage.filePath(partial), VIDEO.subarray(0, 1024 * 1024));
    const secrets = await jobSecrets.get(1);
    const result = await downloadService.run({ id: 9, user_id: 1, url: SENT.url, resumeFrom: 1024 * 1024, partialStoredName: partial, knownTotal: VIDEO.length, ...secrets });
    assert.strictEqual(result.status, 'done');
    assert.ok(fs.readFileSync(storage.filePath(files.at(-1).stored_name)).equals(VIDEO));
    assert.ok(seen.some((s) => s.range === 'bytes=1048576-' && s.referer));
  });

  await test('refused (no cookie) -> explained as expired / IP-locked, not retried; plain jobs keep the old message', async () => {
    await assert.rejects(downloadService.run({ id: 10, user_id: 1, url: SENT.url, headers: { referer: 'https://site.example/watch/1' } }), (err) => {
      assert.match(err.message, /refused the download \(HTTP 403\)/);
      assert.strictEqual(err.retryable, false);
      return true;
    });
    await assert.rejects(downloadService.run({ id: 11, user_id: 1, url: SENT.url }), /Remote server responded 403/);
  });

  await test('Retry copies the headers + cookie to the new job; cancelling a queued job deletes them', async () => {
    const created = await call(controller.create, { body: SENT });
    const original = jobs.find((j) => j.id === created.body.job.id);
    original.status = 'failed';
    const retried = await call(controller.retry, { params: { id: String(original.id) } });
    assert.strictEqual(retried.status, 201, JSON.stringify(retried.body));
    assert.strictEqual(retried.body.job.title, 'My clip 480p.mp4');
    assert.strictEqual((await jobSecrets.get(retried.body.job.id)).cookie, 'session=abc');
    const cancelled = await call(controller.cancel, { params: { id: String(retried.body.job.id) } });
    assert.strictEqual(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.strictEqual(await jobSecrets.get(retried.body.job.id), null);
  });

  servers.forEach((s) => s.close());
  console.log(failures ? `\n${failures} test(s) FAILED` : '\nAll tests passed');
  process.exit(failures ? 1 : 0);
})();
