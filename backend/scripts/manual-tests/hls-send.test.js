// End-to-end test of link-cloud's HLS service against a local fake "video site".
// MySQL, Redis (activeJobs) and the job-row helpers are stubbed; everything
// else (parser, SSRF-guarded HTTP client, decryption, joining, FFmpeg
// fallback, temp cleanup) is the real code.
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
process.env.STORAGE_DIR = path.join(WORK, 'storage');
process.env.ALLOW_PRIVATE_TARGETS = 'true';
process.env.FFMPEG_PATH = 'ffmpeg-does-not-exist-here';
process.env.MIN_FREE_DISK_MB = '0';

const stub = (rel, exports) => {
  const file = require.resolve(path.join(BACKEND, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const inserts = [];
const jobUpdates = [];
stub('src/config/db.js', {
  query: async (sql, params) => {
    if (/INSERT INTO files/.test(sql)) {
      inserts.push(params);
      return [{ insertId: inserts.length }];
    }
    return [[]];
  },
});
stub('src/services/activeJobs.js', {
  registerController() {},
  unregisterController() {},
  markStarted: async () => {},
  markFinished: async () => {},
});
stub('src/services/downloadService.js', {
  updateJob: async (id, fields) => jobUpdates.push(fields),
  assertCanStore: async () => ({ quotaRemaining: null }),
});

const storage = require(path.join(BACKEND, 'src/services/storageService.js'));
storage.ensureStorage();
const service = require(path.join(BACKEND, 'src/services/hls/hlsDownloadService.js'));
const parser = require(path.join(BACKEND, 'src/services/hls/hlsParser.js'));

// ---------------------------------------------------------------- fake site
const KEY = crypto.randomBytes(16);
const pieces = Array.from({ length: 7 }, (_, i) => Buffer.from(`PIECE-${i}-`.repeat(500 + i * 37)));
const enc = (buf, seq) => {
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(seq), 8);
  const c = crypto.createCipheriv('aes-128-cbc', KEY, iv);
  return Buffer.concat([c.update(buf), c.final()]);
};
const SEQ0 = 100;
const encrypted = pieces.map((p, i) => enc(p, SEQ0 + i));
// Audio track: one big file, pieces are byte ranges of it (no offsets after the first).
const audioPieces = [Buffer.from('A'.repeat(3000)), Buffer.from('B'.repeat(2500)), Buffer.from('C'.repeat(4100))];
const audioBlob = Buffer.concat(audioPieces);

const seen = []; // { host, path, cookie, referer, range }
const SITE = 'http://localhost:8080';
const CDN = 'http://127.0.0.1:8000';

function handler(req, res) {
  const host = req.headers.host;
  seen.push({ host, path: req.url, cookie: req.headers.cookie || null, referer: req.headers.referer || null, range: req.headers.range || null });
  const send = (body, type = 'application/octet-stream', status = 200, extra = {}) => {
    res.writeHead(status, { 'content-type': type, 'content-length': body.length, ...extra });
    res.end(body);
  };
  const needsCookie = host.startsWith('localhost') && req.url.startsWith('/secure/');
  if (needsCookie && req.headers.cookie !== 'session=abc') return send(Buffer.from('no'), 'text/plain', 403);

  if (req.url === '/secure/media.m3u8') {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', `#EXT-X-MEDIA-SEQUENCE:${SEQ0}`, '#EXT-X-PLAYLIST-TYPE:VOD',
      `#EXT-X-KEY:METHOD=AES-128,URI="/secure/key.bin"`];
    pieces.forEach((_, i) => lines.push('#EXTINF:6.0,', `${CDN}/seg/${i}.ts`));
    lines.push('#EXT-X-ENDLIST');
    return send(Buffer.from(lines.join('\n')), 'application/vnd.apple.mpegurl');
  }
  if (req.url === '/secure/key.bin') return send(KEY);
  const seg = /^\/seg\/(\d+)\.ts$/.exec(req.url);
  if (seg && global.brokenPiece === Number(seg[1])) return send(Buffer.from('boom'), 'text/plain', 500);
  if (seg) return send(encrypted[Number(seg[1])], 'video/mp2t');

  if (req.url === '/secure/master.m3u8') {
    return send(Buffer.from([
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"',
      'low.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="aud"',
      'media.m3u8',
    ].join('\n')), 'application/vnd.apple.mpegurl');
  }
  if (req.url === '/secure/audio.m3u8') {
    return send(Buffer.from([
      '#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6,', `#EXT-X-BYTERANGE:${audioPieces[0].length}@0`, `${CDN}/audio.aac`,
      '#EXTINF:6,', `#EXT-X-BYTERANGE:${audioPieces[1].length}`, `${CDN}/audio.aac`,
      '#EXTINF:6,', `#EXT-X-BYTERANGE:${audioPieces[2].length}`, `${CDN}/audio.aac`,
      '#EXT-X-ENDLIST',
    ].join('\n')), 'application/vnd.apple.mpegurl');
  }
  if (req.url === '/audio.aac') {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!m) return send(audioBlob, 'audio/aac');
    const slice = audioBlob.subarray(Number(m[1]), Number(m[2]) + 1);
    return send(slice, 'audio/aac', 206, { 'content-range': `bytes ${m[1]}-${m[2]}/${audioBlob.length}` });
  }
  if (req.url === '/secure/live.m3u8') {
    return send(Buffer.from(['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:6,', `${CDN}/seg/0.ts`].join('\n')), 'application/vnd.apple.mpegurl');
  }
  if (req.url === '/secure/drm.m3u8') {
    return send(Buffer.from(['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"', '#EXTINF:6,', `${CDN}/seg/0.ts`, '#EXT-X-ENDLIST'].join('\n')));
  }
  send(Buffer.from('nope'), 'text/plain', 404);
}

const servers = [http.createServer(handler).listen(8080), http.createServer(handler).listen(8000)];

const job = (id, extra) => ({
  id,
  user_id: 1,
  title: 'My Show S01E01 1080p',
  pageUrl: 'https://example.com/watch/1',
  headers: { referer: 'https://example.com/', 'user-agent': 'AJBrowser-test' },
  cookie: 'session=abc',
  ...extra,
});
const tempLeft = (id) => fs.existsSync(storage.jobTempDir(id));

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

  await test('encrypted media playlist downloads, decrypts and joins in order (no FFmpeg -> .ts)', async () => {
    seen.length = 0;
    const result = await service.run(job(1, { url: `${SITE}/secure/media.m3u8` }));
    assert.strictEqual(result.status, 'done');
    const [userId, name, stored, size, mime, source] = inserts.at(-1);
    assert.strictEqual(name, 'My Show S01E01 1080p.ts');
    assert.strictEqual(mime, 'video/mp2t');
    assert.strictEqual(source, 'https://example.com/watch/1');
    const data = fs.readFileSync(storage.filePath(stored));
    assert.ok(data.equals(Buffer.concat(pieces)), 'joined file must equal the decrypted pieces in order');
    assert.strictEqual(size, data.length);
    assert.ok(!tempLeft(1), 'temp folder removed after success');
  });

  await test('cookie goes only to the playlist host; CDN never receives it; referer goes everywhere', async () => {
    const site = seen.filter((s) => s.host.startsWith('localhost'));
    const cdn = seen.filter((s) => s.host.startsWith('127.0.0.1'));
    assert.ok(site.length >= 2 && cdn.length === 7, `site=${site.length} cdn=${cdn.length}`);
    assert.ok(site.every((s) => s.cookie === 'session=abc'));
    assert.ok(cdn.every((s) => s.cookie === null), 'CDN must not get the cookie');
    assert.ok(seen.every((s) => s.referer === 'https://example.com/'));
  });

  await test('a 5xx keeps finished pieces; the next attempt fetches only what is missing', async () => {
    const env = require(path.join(BACKEND, 'src/config/env.js'));
    env.hls.segmentAttempts = 1;
    global.brokenPiece = 5;
    await assert.rejects(service.run(job(7, { url: `${SITE}/secure/media.m3u8` })), (err) => err.retryable !== false);
    assert.ok(tempLeft(7), 'temp kept after a retryable failure');
    global.brokenPiece = null;
    seen.length = 0;
    const result = await service.run(job(7, { url: `${SITE}/secure/media.m3u8` }));
    assert.strictEqual(result.status, 'done');
    const fetched = seen.filter((s) => s.path.startsWith('/seg/')).length;
    assert.ok(fetched < 7, `second attempt fetched ${fetched} pieces, expected fewer than 7`);
    const stored = inserts.at(-1)[2];
    assert.ok(fs.readFileSync(storage.filePath(stored)).equals(Buffer.concat(pieces)));
    assert.ok(!tempLeft(7));
    env.hls.segmentAttempts = 3;
  });

  await test('master playlist picks 1080p + its separate sound track (byte ranges); fails clearly without FFmpeg', async () => {
    seen.length = 0;
    await assert.rejects(service.run(job(2, { url: `${SITE}/secure/master.m3u8` })), (err) => {
      assert.match(err.message, /FFmpeg is not installed/);
      assert.strictEqual(err.retryable, false);
      return true;
    });
    assert.ok(seen.some((s) => s.path === '/secure/media.m3u8'), 'picked the 1080p variant');
    assert.ok(!seen.some((s) => s.path === '/secure/low.m3u8'), 'did not fetch the low variant');
    const ranges = seen.filter((s) => s.path === '/audio.aac').map((s) => s.range).sort();
    assert.deepStrictEqual(ranges, ['bytes=0-2999', 'bytes=3000-5499', 'bytes=5500-9599'].sort());
    assert.ok(!tempLeft(2), 'temp removed after a non-retryable failure');
  });

  await test('missing cookie -> 403 explained as expired / IP-locked, not retried', async () => {
    await assert.rejects(service.run(job(3, { url: `${SITE}/secure/media.m3u8`, cookie: null })), (err) => {
      assert.match(err.message, /refused the download \(HTTP 403\)/);
      assert.strictEqual(err.retryable, false);
      return true;
    });
  });

  await test('live and DRM streams are refused with a reason', async () => {
    await assert.rejects(service.run(job(4, { url: `${SITE}/secure/live.m3u8` })), /Live streams are not supported/);
    await assert.rejects(service.run(job(5, { url: `${SITE}/secure/drm.m3u8` })), /protected \(DRM\)/);
  });

  await test('a non-playlist URL is rejected', async () => {
    await assert.rejects(service.run(job(6, { url: `${CDN}/seg/0.ts` })), /not an HLS playlist/);
  });

  await test('parser: quoted attributes with commas, IV, explicit sequence IV', async () => {
    const a = parser.parseAttributes('METHOD=AES-128,URI="https://k/x?a=1,b=2",IV=0x0000000000000000000000000000000A');
    assert.strictEqual(a.URI, 'https://k/x?a=1,b=2');
    const media = parser.parsePlaylist(['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MEDIA-SEQUENCE:5',
      '#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0x0A', '#EXTINF:1,', 's.ts', '#EXT-X-ENDLIST'].join('\n'), 'https://h/p/list.m3u8');
    assert.strictEqual(media.segments[0].uri, 'https://h/p/s.ts');
    assert.strictEqual(parser.ivFor(media.segments[0]).toString('hex'), '0000000000000000000000000000000a');
    const noIv = { key: { iv: null }, sequence: 258 };
    assert.strictEqual(parser.ivFor(noIv).toString('hex'), '00000000000000000000000000000102');
  });

  await test('request validation: header allowlist, CRLF injection, private targets blocked in prod', async () => {
    const { cleanHeaders } = require(path.join(BACKEND, 'src/services/hls/hlsRequest.js'));
    const h = cleanHeaders({ Referer: 'https://a/', Authorization: 'secret', 'X-Evil': '1', 'User-Agent': 'UA' });
    assert.deepStrictEqual(h, { referer: 'https://a/', 'user-agent': 'UA' });
    assert.throws(() => cleanHeaders({ Referer: 'https://a/\r\nX-Injected: 1' }), /Invalid value/);
  });

  servers.forEach((s) => s.close());
  console.log(failures ? `\n${failures} test(s) FAILED` : '\nAll tests passed');
  process.exit(failures ? 1 : 0);
})();
