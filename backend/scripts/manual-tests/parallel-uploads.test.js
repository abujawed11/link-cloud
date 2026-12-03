// End-to-end test of link-cloud's parallel uploads over real HTTP: the real
// router, auth middleware, controller, service and storage code; only MySQL is
// replaced by a small in-memory fake that understands the queries made.
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const assert = require('assert');

// The backend folder (these scripts live in backend/scripts/manual-tests/).
const BACKEND = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const WORK = path.join(require('os').tmpdir(), 'link-cloud-manual-tests', require('path').basename(__filename, '.js'));
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
Object.assign(process.env, {
  STORAGE_DIR: path.join(WORK, 'storage'),
  JWT_SECRET: 'test-secret-test-secret',
  UPLOAD_CHUNK_MB: '1',
  UPLOAD_PARALLEL: '4',
  MIN_FREE_DISK_MB: '0',
  USER_QUOTA_MB: '20',
  MAX_FILE_MB: '8',
});

// ---------------------------------------------------------------- fake MySQL
const db = { uploads: [], files: [], pieces: [], nextUpload: 1, nextFile: 1 };
const now = () => new Date();
const one = (id) => db.uploads.find((x) => x.id === id);
async function query(sql, p = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  await new Promise((r) => setImmediate(r)); // real queries are async: let races happen
  if (s.startsWith('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM files')) {
    return [[{ total: db.files.filter((f) => f.user_id === p[0]).reduce((n, f) => n + f.size_bytes, 0) }]];
  }
  if (s.startsWith('SELECT COALESCE(SUM(bytes_downloaded), 0)')) return [[{ total: 0 }]];
  if (s.startsWith('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM uploads')) {
    return [[{ total: db.uploads.filter((u) => u.user_id === p[0] && u.status === 'uploading').reduce((n, u) => n + u.size_bytes, 0) }]];
  }
  if (s.startsWith('SELECT * FROM uploads WHERE upload_key = ? AND user_id = ?')) {
    return [db.uploads.filter((u) => u.upload_key === p[0] && u.user_id === p[1]).map((u) => ({ ...u }))];
  }
  if (s.startsWith('SELECT * FROM uploads WHERE id = ?')) return [db.uploads.filter((u) => u.id === p[0]).map((u) => ({ ...u }))];
  if (s.startsWith('SELECT * FROM uploads WHERE user_id = ? AND original_name = ?')) {
    return [db.uploads.filter((u) => u.user_id === p[0] && u.original_name === p[1] && u.size_bytes === p[2] && u.status === 'uploading').map((u) => ({ ...u }))];
  }
  if (s.startsWith("SELECT * FROM uploads WHERE user_id = ? AND status = 'uploading'")) {
    return [db.uploads.filter((u) => u.user_id === p[0] && u.status === 'uploading').map((u) => ({ ...u }))];
  }
  if (s.startsWith('INSERT INTO uploads')) {
    db.uploads.push({ id: db.nextUpload++, user_id: p[0], upload_key: p[1], original_name: p[2], size_bytes: p[3], chunk_bytes: p[4], mime_type: p[5], received_bytes: 0, status: 'uploading', file_id: null, updated_at: now() });
    return [{ insertId: db.nextUpload - 1 }];
  }
  if (s.startsWith('UPDATE uploads SET received_bytes = ? WHERE id = ?')) {
    Object.assign(one(p[1]), { received_bytes: p[0], updated_at: now() });
    return [{}];
  }
  if (s.startsWith('UPDATE uploads SET chunk_bytes = ? WHERE id = ?')) {
    one(p[1]).chunk_bytes = p[0];
    return [{}];
  }
  if (s.startsWith("UPDATE uploads SET status = 'done', file_id = ?")) {
    const u = one(p[1]);
    Object.assign(u, { status: 'done', file_id: p[0], received_bytes: u.size_bytes });
    return [{}];
  }
  if (s.startsWith('SELECT idx FROM upload_pieces WHERE upload_id = ?')) {
    return [db.pieces.filter((x) => x.upload_id === p[0]).map((x) => ({ idx: x.idx })).sort((a, b) => a.idx - b.idx)];
  }
  if (s.startsWith('INSERT IGNORE INTO upload_pieces')) {
    if (!db.pieces.some((x) => x.upload_id === p[0] && x.idx === p[1])) db.pieces.push({ upload_id: p[0], idx: p[1] });
    return [{}];
  }
  if (s.startsWith('DELETE FROM upload_pieces WHERE upload_id = ?')) {
    db.pieces = db.pieces.filter((x) => x.upload_id !== p[0]);
    return [{}];
  }
  if (s.startsWith('SELECT 1 FROM files WHERE stored_name = ?')) return [db.files.filter((f) => f.stored_name === p[0])];
  if (s.startsWith('INSERT INTO files')) {
    db.files.push({ id: db.nextFile++, user_id: p[0], original_name: p[1], stored_name: p[2], size_bytes: Number(p[3]), mime_type: p[4], source_url: p[5], created_at: now() });
    return [{ insertId: db.nextFile - 1 }];
  }
  if (s.startsWith('SELECT id, original_name, size_bytes, mime_type, source_url, created_at FROM files WHERE id = ?')) {
    return [db.files.filter((f) => f.id === p[0])];
  }
  if (s.startsWith('DELETE FROM uploads WHERE id = ?')) {
    db.uploads = db.uploads.filter((u) => u.id !== p[0]);
    db.pieces = db.pieces.filter((x) => x.upload_id !== p[0]); // ON DELETE CASCADE
    return [{}];
  }
  if (s.startsWith("SELECT id, upload_key FROM uploads WHERE status = 'uploading' AND updated_at <")) {
    const cutoff = Date.now() - p[0] * 1000;
    return [db.uploads.filter((u) => u.status === 'uploading' && u.updated_at.getTime() < cutoff)];
  }
  if (s.startsWith("DELETE FROM uploads WHERE status = 'done'")) return [{}];
  throw new Error(`fake db: unexpected query: ${s}`);
}
const dbFile = require.resolve(path.join(BACKEND, 'src/config/db.js'));
require.cache[dbFile] = { id: dbFile, filename: dbFile, loaded: true, exports: { query } };

// ---------------------------------------------------------------- app
const express = require(path.join(BACKEND, 'node_modules/express'));
const cookieParser = require(path.join(BACKEND, 'node_modules/cookie-parser'));
const jwt = require(path.join(BACKEND, 'node_modules/jsonwebtoken'));
const storage = require(path.join(BACKEND, 'src/services/storageService.js'));
const uploads = require(path.join(BACKEND, 'src/services/uploadService.js'));
const { errorHandler } = require(path.join(BACKEND, 'src/middleware/errorHandler.js'));
storage.ensureStorage();
const app = express();
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.use('/api/uploads', require(path.join(BACKEND, 'src/routes/uploads.js')));
app.use(errorHandler);
const server = app.listen(0);
const PORT = () => server.address().port;
const tokenFor = (id) => jwt.sign({ id, role: 'user' }, process.env.JWT_SECRET);
const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });

function request(method, url, { user = 1, json, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = json ? Buffer.from(JSON.stringify(json)) : body;
    const req = http.request({ agent, port: PORT(), method, path: url, headers: {
      cookie: `token=${tokenFor(user)}`,
      'content-type': json ? 'application/json' : 'application/octet-stream',
      ...(data ? { 'content-length': data.length } : {}),
    } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// A piece that announces its full length but the connection dies part-way.
function brokenPiece(key, index, declared, sendBytes) {
  return new Promise((resolve) => {
    const sock = net.connect(PORT(), '127.0.0.1', () => {
      sock.write(`PUT /api/uploads/${key}/pieces/${index} HTTP/1.1\r\nHost: x\r\nCookie: token=${tokenFor(1)}\r\n` +
        `Content-Type: application/octet-stream\r\nContent-Length: ${declared}\r\n\r\n`);
      sock.write(crypto.randomBytes(sendBytes), () => setTimeout(() => { sock.destroy(); setTimeout(resolve, 300); }, 100));
    });
    sock.on('error', () => {});
  });
}

const MB = 1024 * 1024;
const original = crypto.randomBytes(Math.round(5.5 * MB)); // pieces 0..5, the last one 0.5 MB
const piece = (buf, i) => buf.subarray(i * MB, Math.min(buf.length, (i + 1) * MB));
const partPath = (key) => path.join(storage.storageRoot, '.uploads', `${key}.part`);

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
  let key;

  await test('start: key, fixed piece size, parallel hint, no pieces done', async () => {
    const r = await request('POST', '/api/uploads', { json: { name: 'Holiday video.mp4', size: original.length, type: 'video/mp4' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    key = r.body.upload.key;
    assert.strictEqual(r.body.upload.chunkSize, MB);
    assert.strictEqual(r.body.upload.parallel, 4);
    assert.deepStrictEqual(r.body.upload.done, []);
  });

  await test('pieces out of order and 3 at once land in the right places', async () => {
    const results = await Promise.all([4, 1, 2].map((i) => request('PUT', `/api/uploads/${key}/pieces/${i}`, { body: piece(original, i) })));
    results.forEach((r) => assert.strictEqual(r.status, 200, JSON.stringify(r.body)));
    const s = await request('GET', `/api/uploads/${key}`);
    assert.deepStrictEqual(s.body.upload.done, [1, 2, 4]);
    assert.strictEqual(s.body.upload.offset, 3 * MB);
  });

  await test('a piece cut off half-way is not recorded; sending a done piece again is harmless', async () => {
    await brokenPiece(key, 0, MB, 300 * 1024);
    assert.deepStrictEqual((await request('GET', `/api/uploads/${key}`)).body.upload.done, [1, 2, 4]);
    const dup = await request('PUT', `/api/uploads/${key}/pieces/1`, { body: piece(original, 1) });
    assert.strictEqual(dup.status, 200);
    assert.deepStrictEqual(dup.body.upload.done, [1, 2, 4]);
  });

  await test('resume (same name + size) tells exactly which pieces are missing', async () => {
    const r = await request('POST', '/api/uploads', { json: { name: 'Holiday video.mp4', size: original.length } });
    assert.strictEqual(r.body.upload.key, key);
    assert.deepStrictEqual(r.body.upload.done, [1, 2, 4]);
  });

  await test('limits: wrong piece length, piece number out of range, another user', async () => {
    assert.strictEqual((await request('PUT', `/api/uploads/${key}/pieces/0`, { body: crypto.randomBytes(MB - 1) })).status, 400);
    assert.strictEqual((await request('PUT', `/api/uploads/${key}/pieces/5`, { body: crypto.randomBytes(MB) })).status, 400); // last piece is 0.5 MB
    assert.strictEqual((await request('PUT', `/api/uploads/${key}/pieces/6`, { body: crypto.randomBytes(10) })).status, 400);
    assert.strictEqual((await request('PUT', `/api/uploads/${key}/pieces/x`, { body: crypto.randomBytes(10) })).status, 400);
    assert.strictEqual((await request('GET', `/api/uploads/${key}`, { user: 2 })).status, 404);
  });

  await test('the last missing pieces arriving at the same moment finish the file exactly once, byte-identical', async () => {
    const filesBefore = db.files.length;
    const results = await Promise.all([0, 3, 5].map((i) => request('PUT', `/api/uploads/${key}/pieces/${i}`, { body: piece(original, i) })));
    results.forEach((r) => assert.strictEqual(r.status, 200, JSON.stringify(r.body)));
    const withFile = results.filter((r) => r.body.file);
    assert.strictEqual(withFile.length, 1, 'exactly one response carries the new file');
    assert.strictEqual(db.files.length, filesBefore + 1, 'exactly one files row');
    const row = db.files.at(-1);
    assert.strictEqual(row.source_url, 'upload');
    assert.strictEqual(withFile[0].body.file.mime_type, 'video/mp4');
    assert.ok(fs.readFileSync(storage.filePath(row.stored_name)).equals(original), 'stored file is byte-identical');
    assert.ok(!fs.existsSync(partPath(key)), 'temp file moved away');
    const late = await request('PUT', `/api/uploads/${key}/pieces/2`, { body: piece(original, 2) });
    assert.strictEqual(late.status, 200);
    assert.strictEqual(late.body.upload.status, 'done', 'a late duplicate just hears "done"');
  });

  await test('a whole upload with 4 at a time, like the web app does', async () => {
    const data = crypto.randomBytes(Math.round(7.3 * MB));
    const r = await request('POST', '/api/uploads', { json: { name: 'Second.mkv', size: data.length } });
    const k = r.body.upload.key;
    const queue = [...Array(Math.ceil(data.length / MB)).keys()];
    let file = null;
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        const res = await request('PUT', `/api/uploads/${k}/pieces/${i}`, { body: piece(data, i) });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        if (res.body.file) file = res.body.file;
      }
    }));
    assert.ok(file);
    const row = db.files.find((f) => f.id === file.id);
    assert.ok(fs.readFileSync(storage.filePath(row.stored_name)).equals(data));
  });

  await test('an upload started by the old in-order version is converted and continues', async () => {
    const data = crypto.randomBytes(Math.round(3.2 * MB));
    const oldKey = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(partPath(oldKey), data.subarray(0, 2 * MB)); // 2 pieces arrived in order before the update
    db.uploads.push({ id: db.nextUpload++, user_id: 1, upload_key: oldKey, original_name: 'Old.mp4', size_bytes: data.length, chunk_bytes: null, mime_type: 'video/mp4', received_bytes: 2 * MB, status: 'uploading', file_id: null, updated_at: now() });
    const r = await request('POST', '/api/uploads', { json: { name: 'Old.mp4', size: data.length } });
    assert.strictEqual(r.body.upload.key, oldKey);
    assert.deepStrictEqual(r.body.upload.done, [0, 1]);
    const rest = await Promise.all([2, 3].map((i) => request('PUT', `/api/uploads/${oldKey}/pieces/${i}`, { body: piece(data, i) })));
    const file = rest.find((x) => x.body.file).body.file;
    assert.ok(fs.readFileSync(storage.filePath(db.files.find((f) => f.id === file.id).stored_name)).equals(data));
  });

  await test('quota counts unfinished uploads; per-file limit applies', async () => {
    // 20 MB quota: 16 MB of files stored; a 5 MB upload doesn't fit, a 9 MB one is over the 8 MB file limit.
    assert.strictEqual((await request('POST', '/api/uploads', { json: { name: 'big.mkv', size: 5 * MB } })).status, 507);
    assert.strictEqual((await request('POST', '/api/uploads', { json: { name: 'huge.mkv', size: 9 * MB } })).status, 413);
  });

  await test('discard removes the upload, its pieces and temp file; the sweep removes stale ones', async () => {
    const a = (await request('POST', '/api/uploads', { json: { name: 'a.txt', size: 100 } })).body.upload.key;
    const b = (await request('POST', '/api/uploads', { json: { name: 'b.txt', size: 100 } })).body.upload.key;
    await request('PUT', `/api/uploads/${a}/pieces/0`, { body: crypto.randomBytes(50).subarray(0, 50) }).catch(() => {});
    assert.strictEqual((await request('DELETE', `/api/uploads/${a}`)).status, 200);
    assert.ok(!fs.existsSync(partPath(a)));
    db.uploads.find((u) => u.upload_key === b).updated_at = new Date(Date.now() - 25 * 3600 * 1000);
    assert.strictEqual(await uploads.expireStale(), 1);
    assert.ok(!fs.existsSync(partPath(b)));
    assert.strictEqual((await request('GET', '/api/uploads')).body.uploads.length, 0);
  });

  server.close();
  agent.destroy();
  console.log(failures ? `\n${failures} test(s) FAILED` : '\nAll tests passed');
  process.exit(failures ? 1 : 0);
})();
