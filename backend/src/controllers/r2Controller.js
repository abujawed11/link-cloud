// Moving the user's existing files to R2 by hand (R2_PLAN.md section 8).
// Only ever the logged-in user's own files. The work itself happens in the
// R2 upload worker; these routes queue it and report.
const pool = require('../config/db');
const { findOwned, PUBLIC_COLUMNS, toPublic } = require('./fileController');
const migration = require('../services/r2Migration');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const MAX_BULK_IDS = 500;

// Copy (keep the local file) unless the client explicitly asks to delete it.
function wantsDeleteLocal(body) {
  const value = body?.deleteLocal;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw httpError(400, 'deleteLocal must be true or false');
  return value;
}

async function publicRow(id) {
  const [rows] = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM files WHERE id = ?`, [id]);
  return rows[0] ? toPublic(rows[0]) : null;
}

// POST /api/files/:id/r2  { deleteLocal: true | false }
// Move (true) or Copy (false) one file to R2. Also "Retry" after a failed upload.
exports.queueOne = async (req, res) => {
  const deleteLocal = wantsDeleteLocal(req.body);
  const file = await findOwned(req.params.id, req.user.id);
  const result = await migration.queueFiles([file.id], { keepLocal: !deleteLocal, userId: req.user.id });
  if (result.skipped.length) throw httpError(409, `Not queued: ${result.skipped[0].reason}`);
  res.json({ file: await publicRow(file.id) });
};

// POST /api/files/r2/bulk  { ids: [...], deleteLocal: true | false }
exports.queueBulk = async (req, res) => {
  const deleteLocal = wantsDeleteLocal(req.body);
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length === 0) throw httpError(400, 'ids must be a non-empty array');
  if (ids.length > MAX_BULK_IDS) throw httpError(400, `At most ${MAX_BULK_IDS} ids at a time`);
  const result = await migration.queueFiles(ids, { keepLocal: !deleteLocal, userId: req.user.id });
  res.json(result);
};

// POST /api/files/r2/all-local  { deleteLocal: true | false }
// Every file of this user still on local disk ("Move all to R2").
exports.queueAllLocal = async (req, res) => {
  const deleteLocal = wantsDeleteLocal(req.body);
  migration.assertConfigured();
  const rows = await migration.localFiles({ userId: req.user.id });
  const result = await migration.queueFiles(
    rows.map((r) => r.id),
    { keepLocal: !deleteLocal, userId: req.user.id }
  );
  res.json(result);
};

// DELETE /api/files/:id/local
// Removes the local spare of a file that is verified on R2.
exports.deleteLocal = async (req, res) => {
  const file = await findOwned(req.params.id, req.user.id);
  await migration.deleteLocalCopy(file);
  res.json({ file: await publicRow(file.id) });
};

// GET /api/files/r2/summary
// -> { local: {count, bytes, failed}, uploading: {count, bytes},
//      r2: {count, bytes, with_local_copy}, r2_configured }
exports.summary = async (req, res) => {
  res.json(await migration.summary(req.user.id));
};
