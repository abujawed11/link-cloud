const router = require('express').Router();
const c = require('../controllers/shareController');
const { shareLimiter } = require('../middleware/rateLimit');

// Public share links - no login. Mounted at /api/s.
router.get('/:token', shareLimiter, c.publicStream);
router.get('/:token/download', shareLimiter, c.publicDownload);

module.exports = router;
