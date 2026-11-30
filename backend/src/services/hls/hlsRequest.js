// Validates a "Send to Link Cloud" request from AJBrowser before it becomes a
// job. Everything here ends up in outgoing HTTP requests, so it is strict:
// only a few harmless header names, no line breaks (header injection), sane
// lengths, and both URLs must pass the same SSRF check as normal downloads.
const { assertUrlAllowed, httpError } = require('../ssrfGuard');

// The same allowlist AJBrowser copies from the page's own request
// (AJBrowser.Core/Security/RequestContext.cs). Cookie travels separately.
const ALLOWED_HEADERS = new Map([
  ['referer', 'referer'],
  ['origin', 'origin'],
  ['user-agent', 'user-agent'],
  ['accept-language', 'accept-language'],
]);
const MAX_HEADER_VALUE = 2048;
const MAX_COOKIE = 8192;
const MAX_TITLE = 300;

// No control characters except tab: CR/LF would let a value inject headers.
const isSafeHeaderValue = (value, max) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value);

function cleanHeaders(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw httpError(400, 'headers must be an object');
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    const key = ALLOWED_HEADERS.get(String(name).toLowerCase());
    if (!key) continue; // silently ignore anything else (never forwarded)
    if (!isSafeHeaderValue(value, MAX_HEADER_VALUE)) throw httpError(400, `Invalid value for header ${name}`);
    out[key] = value.trim();
  }
  return out;
}

function cleanTitle(raw) {
  if (raw == null) return null;
  const title = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE);
  return title || null;
}

async function optionalUrl(raw, label) {
  if (raw == null || raw === '') return null;
  try {
    return (await assertUrlAllowed(raw)).url.toString();
  } catch (err) {
    throw httpError(err.status || 400, `${label}: ${err.message}`);
  }
}

/**
 * Body: { playlistUrl, audioUrl?, title?, pageUrl?, headers?, cookie? }
 * Returns the validated job fields, or throws a 400.
 */
async function parseHlsRequest(body) {
  if (!body || typeof body !== 'object') throw httpError(400, 'Missing request body');
  if (!body.playlistUrl) throw httpError(400, 'playlistUrl is required');

  const playlistUrl = await optionalUrl(body.playlistUrl, 'Playlist address');
  const audioUrl = await optionalUrl(body.audioUrl, 'Sound track address');

  // The page address is only stored (it becomes the file's "source"), never fetched.
  let pageUrl = null;
  if (body.pageUrl) {
    try {
      const u = new URL(String(body.pageUrl));
      if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password) pageUrl = u.toString().slice(0, 2048);
    } catch {
      /* not a URL: just don't record it */
    }
  }

  return {
    playlistUrl,
    audioUrl,
    pageUrl,
    title: cleanTitle(body.title),
    headers: cleanHeaders(body.headers),
    cookie: cleanCookie(body.cookie),
  };
}

function cleanCookie(raw) {
  if (raw == null || raw === '') return null;
  if (!isSafeHeaderValue(raw, MAX_COOKIE)) throw httpError(400, 'Invalid cookie value');
  return raw.trim();
}

/**
 * The optional extras AJBrowser adds to a plain download (POST /api/jobs) when
 * it sends a direct video file: { title?, headers?, cookie? }. Same rules as
 * for streams. Absent fields (the web app's own form) give empty results.
 */
function parseSentExtras(body) {
  return {
    title: cleanTitle(body?.title),
    headers: cleanHeaders(body?.headers),
    cookie: cleanCookie(body?.cookie),
  };
}

module.exports = { parseHlsRequest, parseSentExtras, cleanHeaders, ALLOWED_HEADERS };
