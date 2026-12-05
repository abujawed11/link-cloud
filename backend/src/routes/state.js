const router = require('express').Router();
const c = require('../controllers/stateController');
const { requireAuth } = require('../middleware/auth');

// One-time upload of a PC's old local resume points. Per-file state routes
// are under /api/files/:id/state (routes/files.js).
router.post('/import', requireAuth, c.importProgress);

module.exports = router;
