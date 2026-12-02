require('dotenv').config();

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const MB = 1024 * 1024;

module.exports = {
  port: num(process.env.PORT, 4000),
  host: process.env.HOST || '127.0.0.1',
  nodeEnv: process.env.NODE_ENV || 'development',
  // Defaults to the old NODE_ENV-tied behavior, but can be forced off for a
  // plain-HTTP deployment (e.g. a LAN-only Docker setup) where NODE_ENV is
  // still 'production' for logging/trust-proxy purposes. Needed because a
  // Secure cookie set over plain HTTP is silently dropped by non-browser HTTP
  // clients (e.g. .NET's CookieContainer) even on localhost, where browsers
  // special-case it and let it through.
  cookieSecure:
    process.env.COOKIE_SECURE != null
      ? process.env.COOKIE_SECURE === 'true'
      : process.env.NODE_ENV === 'production',
  clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: num(process.env.DB_PORT, 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'link_cloud',
  },
  jwtSecret: process.env.JWT_SECRET || '',
  allowRegistration: process.env.ALLOW_REGISTRATION === 'true',
  storageDir: process.env.STORAGE_DIR || './storage',
  // Days a file stays in the Trash before it is deleted for good.
  trashRetentionDays: num(process.env.TRASH_RETENTION_DAYS, 30) || 30,
  // Base for share-link URLs, e.g. https://link-cloud.example.com. Empty =
  // taken from the request (correct behind nginx with trust proxy).
  publicBaseUrl: process.env.PUBLIC_BASE_URL || '',

  redis: {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: num(process.env.REDIS_PORT, 6379),
    password: process.env.REDIS_PASSWORD || undefined,
    db: num(process.env.REDIS_DB, 0),
  },

  // Phase 2 limits
  limits: {
    // Largest single file we will store.
    maxFileBytes: num(process.env.MAX_FILE_MB, 2048) * MB,
    // Total bytes one user may keep on disk (0 = unlimited).
    userQuotaBytes: num(process.env.USER_QUOTA_MB, 10240) * MB,
    // Refuse to start / abort a download if free disk would drop below this.
    minFreeDiskBytes: num(process.env.MIN_FREE_DISK_MB, 1024) * MB,
    // Downloads running at once, per user.
    maxConcurrentPerUser: num(process.env.MAX_CONCURRENT_PER_USER, 3) || 3,
    // Time to establish the connection and receive response headers.
    connectTimeoutMs: num(process.env.CONNECT_TIMEOUT_MS, 15000),
    // Abort if no bytes arrive for this long.
    idleTimeoutMs: num(process.env.IDLE_TIMEOUT_MS, 60000),
    // Hard cap on total download time (0 = none).
    totalTimeoutMs: num(process.env.TOTAL_TIMEOUT_MS, 6 * 60 * 60 * 1000),
    maxRedirects: num(process.env.MAX_REDIRECTS, 5),
  },

  // Phase 3: the worker process and its queue
  queue: {
    // Downloads running at once across ALL users, inside one worker process.
    maxConcurrentGlobal: num(process.env.MAX_CONCURRENT_GLOBAL, 5) || 5,
    // Attempts per job (including the first) before it is marked permanently failed.
    retryAttempts: num(process.env.RETRY_ATTEMPTS, 3) || 1,
    // Base delay for BullMQ's exponential backoff between attempts.
    retryBackoffMs: num(process.env.RETRY_BACKOFF_MS, 10000),
    // How long a stale per-user concurrency entry survives a crashed worker
    // before it is evicted (must exceed totalTimeoutMs).
    staleActiveMs: num(process.env.STALE_ACTIVE_MS, 0) || 6 * 60 * 60 * 1000 + 5 * 60 * 1000,
    // A paused download's partial file (and the quota it ties up) is dropped
    // if nobody resumes or cancels it within this long.
    pausedExpiryMs: num(process.env.PAUSED_EXPIRY_MS, 0) || 24 * 60 * 60 * 1000,
  },

  // Uploads from the user's device, sent in pieces (see services/uploadService.js).
  uploads: {
    // Largest piece accepted (and what the web app sends). Must stay below
    // nginx's client_max_body_size (50M in deploy/nginx-link-cloud.conf) and
    // Cloudflare's 100 MB request limit if the site is proxied through it.
    chunkBytes: Math.min(num(process.env.UPLOAD_CHUNK_MB, 8) || 8, 64) * MB,
    // An unfinished upload nobody touches for this long is deleted (and its
    // reserved quota freed).
    expiryMs: num(process.env.UPLOAD_EXPIRY_MS, 0) || 24 * 60 * 60 * 1000,
  },

  // Plain file downloads: when the server honours Range and says the size, a
  // file of 8 MB or more is fetched as pieces over several connections at
  // once (see services/pieceDownload.js). 1 = always a single connection.
  download: {
    connections: Math.max(1, Math.min(num(process.env.DOWNLOAD_CONNECTIONS, 8) || 1, 16)),
    pieceAttempts: num(process.env.DOWNLOAD_PIECE_ATTEMPTS, 3) || 3,
  },

  // HLS streams (sent from AJBrowser): pieces are fetched in parallel, then
  // FFmpeg turns the joined result into an .mp4 (and merges a separate sound
  // track). FFmpeg only ever reads local files - it never touches the network.
  hls: {
    ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
    segmentConcurrency: Math.min(num(process.env.HLS_SEGMENT_CONCURRENCY, 4) || 4, 16),
    segmentAttempts: num(process.env.HLS_SEGMENT_ATTEMPTS, 3) || 3,
  },

  // Seek-bar preview thumbnails, made by the worker with FFmpeg (it uses
  // hls.ffmpegPath above) - see services/storyboardService.js.
  storyboards: {
    ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
  },

  // Allow downloads from private/loopback addresses (development only).
  allowPrivateTargets: process.env.ALLOW_PRIVATE_TARGETS === 'true',
};
