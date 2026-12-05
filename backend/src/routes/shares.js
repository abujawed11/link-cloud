const router = require('express').Router();
const c = require('../controllers/shareController');
const { requireAuth } = require('../middleware/auth');

// Managing the signed-in user's share links. Links are created with
// POST /api/files/:id/share (routes/files.js).
router.get('/', requireAuth, c.list);
router.delete('/:id', requireAuth, c.revoke);

module.exports = router;
