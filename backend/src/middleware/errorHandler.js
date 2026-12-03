function notFound(req, res) {
  res.status(404).json({ error: 'Not found' });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  // `err.body` adds fields a client can act on (e.g. an upload's real offset on 409).
  const extra = status < 500 && err.body && typeof err.body === 'object' ? err.body : {};
  // `err.expose` marks a 5xx whose message is safe and useful to show (e.g. storage unreachable).
  res.status(status).json({ ...extra, error: status >= 500 && !err.expose ? 'Internal server error' : err.message });
}

module.exports = { notFound, errorHandler };
