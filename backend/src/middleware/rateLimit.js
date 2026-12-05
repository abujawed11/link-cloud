const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const env = require('../config/env');

const message = (text) => ({ error: text });

const base = {
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // Development reloads the page a lot; keep the limits but make them roomy.
  skip: () => env.nodeEnv === 'test',
};

// Brute-force protection on credentials. Counts only failed attempts.
const authLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  message: message('Too many attempts. Try again in a few minutes.'),
});

// Stops a logged-in account from firing hundreds of downloads at the server.
const jobLimiter = rateLimit({
  ...base,
  windowMs: 10 * 60 * 1000,
  limit: 30,
  keyGenerator: (req) => (req.user ? `u${req.user.id}` : ipKeyGenerator(req.ip)),
  message: message('Too many downloads started. Wait a few minutes.'),
});

// "Generate storyboard" / "Generate all missing": each queues FFmpeg work.
const storyboardLimiter = rateLimit({
  ...base,
  windowMs: 10 * 60 * 1000,
  limit: 60,
  keyGenerator: (req) => (req.user ? `u${req.user.id}` : ipKeyGenerator(req.ip)),
  message: message('Too many storyboard requests. Wait a few minutes.'),
});

// "Regenerate thumbnail": each queues an FFmpeg run.
const mediaInfoLimiter = rateLimit({
  ...base,
  windowMs: 10 * 60 * 1000,
  limit: 60,
  keyGenerator: (req) => (req.user ? `u${req.user.id}` : ipKeyGenerator(req.ip)),
  message: message('Too many thumbnail requests. Wait a few minutes.'),
});

// Move/Copy to R2 and "Delete local copy": each queues an upload or checks R2.
const r2Limiter = rateLimit({
  ...base,
  windowMs: 10 * 60 * 1000,
  limit: 120,
  keyGenerator: (req) => (req.user ? `u${req.user.id}` : ipKeyGenerator(req.ip)),
  message: message('Too many cloud storage requests. Wait a few minutes.'),
});

// Broad backstop for everything else. Upload pieces are exempt: a fast upload
// sends many 8 MB pieces a minute, and each one is authenticated anyway.
const UPLOAD_PIECE = /^\/api\/uploads\/[a-f0-9]{32}\/chunk(\?|$)/;
const apiLimiter = rateLimit({
  ...base,
  skip: (req) => base.skip() || (req.method === 'PUT' && UPLOAD_PIECE.test(req.originalUrl)),
  windowMs: 60 * 1000,
  limit: 300,
  message: message('Too many requests.'),
});

// Public share links. Tokens are 256-bit, so guessing is hopeless anyway;
// this only slows down anyone hammering bad links. Successful requests
// (including a player's many Range requests) don't count.
const shareLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 30,
  skipSuccessfulRequests: true,
  message: message('Too many invalid links. Try again later.'),
});

module.exports = { authLimiter, jobLimiter, apiLimiter, shareLimiter, storyboardLimiter, r2Limiter, mediaInfoLimiter };
