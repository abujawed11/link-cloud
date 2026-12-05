// The request headers and cookie a download needs when it was sent from
// AJBrowser ("Send to Link Cloud" on a direct video file): the page's Referer
// and friends, and the site's cookie for the file's own host.
//
// Kept in Redis per job, never in MySQL, with an expiry - so a paused download
// can resume and a failed one can be retried with them, but they don't linger:
// deleted as soon as the job finishes or is cancelled, otherwise gone after
// TTL_SECONDS. (HLS jobs carry theirs in the queue job instead; they can't be
// paused or retried, so they don't need this.)
const { client } = require('../config/redis');

const TTL_SECONDS = 7 * 24 * 60 * 60;
const keyOf = (jobId) => `job-secrets:${Number(jobId)}`;

/** Stores `{headers, cookie}` for a job (nothing when there's nothing to store). */
async function set(jobId, { headers, cookie } = {}) {
  const hasHeaders = headers && Object.keys(headers).length > 0;
  if (!hasHeaders && !cookie) return;
  await client.set(keyOf(jobId), JSON.stringify({ headers: hasHeaders ? headers : {}, cookie: cookie || null }), 'EX', TTL_SECONDS);
}

/** `{headers, cookie}` for a job, or null if it never had any or they expired. */
async function get(jobId) {
  const raw = await client.get(keyOf(jobId));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function remove(jobId) {
  await client.del(keyOf(jobId));
}

module.exports = { set, get, remove, TTL_SECONDS };
