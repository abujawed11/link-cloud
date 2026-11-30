const router = require('express').Router();
const c = require('../controllers/uploadController');
const { requireAuth } = require('../middleware/auth');

// Uploads from the user's own device, in resumable pieces - see services/uploadService.js.
router.use(requireAuth);
router.post('/', c.start);
router.get('/', c.list);
router.get('/:key', c.status);
router.put('/:key/chunk', c.chunk);
router.delete('/:key', c.discard);

module.exports = router;
