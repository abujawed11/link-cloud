// Share links: a URL that lets anyone (not logged in) stream - and, if
// allowed, download - one file until it expires or is revoked.
//
// The token is 32 random bytes (base64url). Only sha256(token) is stored, so
// a database leak doesn't leak working links; the raw token is returned once,
// when the link is created.
//
// Public routes live under /api/s/ (not /s/) because the production nginx
// config only forwards /api/ to this server.
const crypto = require('crypto');
const pool = require('../config/db');
const env = require('../config/env');
const { findOwned } = require('./fileController');
const { sendInline, sendAttachment } = require('../services/fileSend');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const PRESETS = { '24h': 24 * 3600, '7d': 7 * 24 * 3600, '30d': 30 * 24 * 3600 };
const DEFAULT_EXPIRY = '7d';
const MIN_SECONDS = 60;
const MAX_SECONDS = 365 * 24 * 3600;

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

function baseUrl(req) {
  if (env.publicBaseUrl) return env.publicBaseUrl.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

function expirySeconds(value) {
  if (value === undefined || value === null || value === '') value = DEFAULT_EXPIRY;
  if (typeof value === 'string' && PRESETS[value]) return PRESETS[value];
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < MIN_SECONDS || seconds > MAX_SECONDS) {
    throw httpError(400, "expires_in must be '24h', '7d', '30d' or a number of seconds (60 to 365 days)");
  }
  return seconds;
}

function linkJson(row) {
  return {
    id: row.id,
    file_id: row.file_id,
    allow_download: !!row.allow_download,
    expires_at: row.expires_at,
    hits: row.hits,
    created_at: row.created_at,
  };
}

// POST /api/files/:id/share  { expires_in?, allow_download? }
exports.create = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  const body = req.body || {};
  const seconds = expirySeconds(body.expires_in);
  const allowDownload = body.allow_download === undefined ? true : !!body.allow_download;

  const token = crypto.randomBytes(32).toString('base64url');
  const [result] = await pool.query(
    `INSERT INTO share_links (user_id, file_id, token_hash, allow_download, expires_at)
     VALUES (?, ?, ?, ?, NOW() + INTERVAL ? SECOND)`,
    [req.user.id, file.id, hashToken(token), allowDownload ? 1 : 0, seconds]
  );
  const [rows] = await pool.query('SELECT * FROM share_links WHERE id = ?', [result.insertId]);

  const url = `${baseUrl(req)}/api/s/${token}`;
  res.status(201).json({
    ...linkJson(rows[0]),
    url,
    download_url: allowDownload ? `${url}/download` : null,
  });
};

// GET /api/shares?file_id=  -> active (not expired, not revoked) links, without tokens.
exports.list = async (req, res) => {
  const params = [req.user.id];
  let fileFilter = '';
  if (req.query.file_id !== undefined) {
    const fileId = Number(req.query.file_id);
    if (!Number.isInteger(fileId) || fileId <= 0) throw httpError(400, 'Invalid file_id');
    fileFilter = ' AND file_id = ?';
    params.push(fileId);
  }
  const [rows] = await pool.query(
    `SELECT * FROM share_links
     WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())${fileFilter}
     ORDER BY created_at DESC`,
    params
  );
  res.json({ shares: rows.map(linkJson) });
};

// DELETE /api/shares/:id
exports.revoke = async (req, res) => {
  const [result] = await pool.query(
    'UPDATE share_links SET revoked_at = NOW() WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
    [req.params.id, req.user.id]
  );
  if (result.affectedRows === 0) throw httpError(404, 'Share link not found');
  res.json({ ok: true });
};

// ───────── Public (no login) ─────────

async function findByToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const [rows] = await pool.query(
    `SELECT s.id AS share_id, s.allow_download, s.expires_at AS share_expires_at, f.*
     FROM share_links s JOIN files f ON f.id = s.file_id
     WHERE s.token_hash = ? AND s.revoked_at IS NULL
       AND (s.expires_at IS NULL OR s.expires_at > NOW())
       AND f.deleted_at IS NULL`,
    [hashToken(token)]
  );
  return rows[0] || null;
}

// A player sends many Range requests per view; only count the first one.
function countHit(req, shareId) {
  const range = req.headers.range;
  if (range && !/^bytes=0-/.test(range)) return;
  pool.query('UPDATE share_links SET hits = hits + 1 WHERE id = ?', [shareId]).catch(() => {});
}

const NOT_FOUND = 'This link has expired or does not exist.';

// GET /api/s/:token
exports.publicStream = async (req, res) => {
  const file = await findByToken(req.params.token);
  if (!file) throw httpError(404, NOT_FOUND);
  countHit(req, file.share_id);
  res.setHeader('X-Robots-Tag', 'noindex');
  // A signed R2 URL must not outlive the share link itself.
  await sendInline(req, res, file, { notAfter: file.share_expires_at });
};

// GET /api/s/:token/download
exports.publicDownload = async (req, res) => {
  const file = await findByToken(req.params.token);
  if (!file) throw httpError(404, NOT_FOUND);
  if (!file.allow_download) throw httpError(403, 'Downloading is turned off for this link.');
  countHit(req, file.share_id);
  res.setHeader('X-Robots-Tag', 'noindex');
  await sendAttachment(req, res, file, { notAfter: file.share_expires_at });
};
