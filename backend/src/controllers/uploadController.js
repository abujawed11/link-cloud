const uploads = require('../services/uploadService');

exports.start = async (req, res) => {
  const upload = await uploads.start(req.user.id, req.body);
  res.status(201).json({ upload });
};

exports.list = async (req, res) => {
  res.json({ uploads: await uploads.listUnfinished(req.user.id) });
};

exports.status = async (req, res) => {
  res.json({ upload: await uploads.status(req.user.id, req.params.key) });
};

// Raw bytes in the body (Content-Type: application/octet-stream), so no body
// parser touches it - the service streams it straight to disk.
exports.chunk = async (req, res) => {
  const result = await uploads.appendChunk(req.user.id, req.params.key, req.query.offset, req);
  res.json(result);
};

exports.discard = async (req, res) => {
  await uploads.discard(req.user.id, req.params.key);
  res.json({ ok: true });
};
