// Cloudflare R2 storage, through its S3-compatible API (see R2_PLAN.md).
// The bucket is private: every read goes through a signed URL (signedGetUrl)
// or through the API (getObjectStream). Keys never contain user file names
// (files/<id>/<uuid><ext>, storyboards/<id>/<generatedAt>/...).
const fs = require('fs');
const { pipeline } = require('stream/promises');
const {
  S3Client,
  HeadBucketCommand,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const env = require('../config/env');

const cfg = env.r2;
let client = null;

/** Names of the R2 settings that are missing (empty = fully configured). */
function missingSettings() {
  const missing = [];
  if (!cfg.accountId) missing.push('R2_ACCOUNT_ID');
  if (!cfg.accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!cfg.secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!cfg.bucket) missing.push('R2_BUCKET');
  return missing;
}

function isConfigured() {
  return missingSettings().length === 0;
}

function getClient() {
  if (client) return client;
  const missing = missingSettings();
  if (missing.length) throw new Error(`R2 is not configured: set ${missing.join(', ')} in .env`);
  client = new S3Client({
    region: 'auto',
    endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    // R2 does not support the newer default CRC32 checksums on every operation.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return client;
}

const isNotFound = (err) =>
  err?.name === 'NotFound' || err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404;

/**
 * Uploads a local file to `key` (multipart for large files). `onProgress(loaded, total)`
 * is called as parts finish. Pass an AbortController as `abortController` to cancel.
 * Resolves to { key, size } where size is the local file's size at upload time.
 */
async function uploadFile(localPath, key, { contentType, onProgress, abortController } = {}) {
  const { size } = await fs.promises.stat(localPath);
  const upload = new Upload({
    client: getClient(),
    params: {
      Bucket: cfg.bucket,
      Key: key,
      Body: fs.createReadStream(localPath),
      ContentType: contentType || 'application/octet-stream',
      ContentLength: size,
    },
    partSize: cfg.partSizeBytes,
    queueSize: 4,
    leavePartsOnError: false,
    abortController,
  });
  if (onProgress) upload.on('httpUploadProgress', (p) => onProgress(p.loaded || 0, size));
  await upload.done();
  return { key, size };
}

/** Uploads a small in-memory body (a storyboard sheet). */
async function putBuffer(key, body, contentType) {
  await getClient().send(
    new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: body, ContentType: contentType })
  );
  return { key, size: body.length };
}

/** { size, contentType, etag, lastModified } for `key`, or null if it does not exist. */
async function headObject(key) {
  try {
    const out = await getClient().send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: key }));
    return {
      size: Number(out.ContentLength),
      contentType: out.ContentType || null,
      etag: out.ETag || null,
      lastModified: out.LastModified || null,
    };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Deletes one object. Deleting a key that does not exist is not an error. */
async function deleteObject(key) {
  if (!key) return;
  await getClient().send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key }));
}

/**
 * Deletes every object under `prefix`, which must end in '/' (so 'storyboards/1/'
 * can never match 'storyboards/12/'). Resolves to the number deleted.
 */
async function deletePrefix(prefix) {
  if (!prefix || !prefix.endsWith('/') || prefix === '/') {
    throw new Error(`Refusing to delete R2 prefix "${prefix}": it must be non-empty and end in "/"`);
  }
  const s3 = getClient();
  let deleted = 0;
  let token;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: prefix, ContinuationToken: token })
    );
    const objects = (page.Contents || []).map((o) => ({ Key: o.Key }));
    if (objects.length) {
      const out = await s3.send(
        new DeleteObjectsCommand({ Bucket: cfg.bucket, Delete: { Objects: objects, Quiet: true } })
      );
      if (out.Errors?.length) {
        throw new Error(`R2 could not delete ${out.Errors.length} object(s) under ${prefix}: ${out.Errors[0].Message}`);
      }
      deleted += objects.length;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return deleted;
}

/**
 * Opens `key` for reading. `range` is the client's Range header, passed
 * through as-is. Resolves to { body (Node stream), status (200 or 206),
 * contentLength, contentRange, contentType, etag, lastModified }, or null if
 * the object does not exist. A range R2 cannot satisfy rejects with
 * err.$metadata.httpStatusCode === 416.
 */
async function getObjectStream(key, range) {
  try {
    const out = await getClient().send(
      new GetObjectCommand({ Bucket: cfg.bucket, Key: key, Range: range || undefined })
    );
    return {
      body: out.Body,
      status: out.ContentRange ? 206 : 200,
      contentLength: out.ContentLength != null ? Number(out.ContentLength) : null,
      contentRange: out.ContentRange || null,
      contentType: out.ContentType || null,
      etag: out.ETag || null,
      lastModified: out.LastModified || null,
    };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/**
 * Downloads `key` to the local path `dest` (used to build a storyboard for a
 * video that is only on R2: FFmpeg reads local files only). If `expectedSize`
 * is given and the result differs, the partial file is deleted and it throws.
 * `abortSignal` cancels it.
 */
async function downloadToFile(key, dest, { expectedSize, abortSignal } = {}) {
  const out = await getClient().send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }), { abortSignal });
  try {
    await pipeline(out.Body, fs.createWriteStream(dest), { signal: abortSignal });
    const { size } = await fs.promises.stat(dest);
    if (expectedSize != null && size !== Number(expectedSize)) {
      throw new Error(`Downloaded ${size} bytes from R2, expected ${expectedSize}`);
    }
    return { size };
  } catch (err) {
    await fs.promises.rm(dest, { force: true }).catch(() => {});
    throw err;
  }
}

// RFC 6266 / 5987: a plain ASCII fallback plus the exact UTF-8 name.
function contentDisposition(type, fileName) {
  if (!fileName) return type;
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * A time-limited GET URL for `key`. R2 sends back the given Content-Type, and
 * a Content-Disposition (inline, or attachment under `fileName`). `expiresIn`
 * (seconds) defaults to R2_SIGNED_URL_TTL_SEC and is capped at 7 days.
 */
async function signedGetUrl(key, { fileName, contentType, inline = true, expiresIn } = {}) {
  const ttl = Math.max(1, Math.min(Math.floor(expiresIn || cfg.signedUrlTtlSec), 7 * 24 * 3600));
  const command = new GetObjectCommand({
    Bucket: cfg.bucket,
    Key: key,
    ResponseContentType: contentType || undefined,
    ResponseContentDisposition: inline ? undefined : contentDisposition('attachment', fileName),
  });
  return getSignedUrl(getClient(), command, { expiresIn: ttl });
}

/** Resolves to true if the bucket is reachable with these keys, else throws. */
async function checkConnection() {
  await getClient().send(new HeadBucketCommand({ Bucket: cfg.bucket }));
  return true;
}

/**
 * Run at process start (API and worker). R2_ENABLED=true with missing keys
 * stops the process with a clear message. Then, if the keys are set, checks
 * the bucket in the background: an unreachable R2 is only logged, because
 * local files keep working and uploads retry on their own.
 */
function startupCheck(processName) {
  const missing = missingSettings();
  if (cfg.enabled && missing.length) {
    console.error(`R2_ENABLED=true but ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set in .env`);
    process.exit(1);
  }
  if (!isConfigured()) return;
  checkConnection()
    .then(() =>
      console.log(
        `[${processName}] R2 bucket "${cfg.bucket}" reachable (uploads ${cfg.enabled ? 'on' : 'off'}, serve mode ${cfg.serveMode})`
      )
    )
    .catch((err) =>
      console.warn(`[${processName}] R2 bucket "${cfg.bucket}" not reachable: ${err.name || ''} ${err.message}`.trim())
    );
}

module.exports = {
  missingSettings,
  isConfigured,
  uploadFile,
  putBuffer,
  headObject,
  deleteObject,
  deletePrefix,
  getObjectStream,
  downloadToFile,
  signedGetUrl,
  contentDisposition,
  checkConnection,
  startupCheck,
};
