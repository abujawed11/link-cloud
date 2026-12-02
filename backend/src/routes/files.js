const router = require('express').Router();
const c = require('../controllers/fileController');
const share = require('../controllers/shareController');
const state = require('../controllers/stateController');
const storyboard = require('../controllers/storyboardController');
const { requireAuth, requireAuthQueryOrCookie } = require('../middleware/auth');
const { storyboardLimiter } = require('../middleware/rateLimit');

router.get('/', requireAuth, c.list);

// Trash. These fixed paths come before the /:id routes so "trash"/"bulk"
// are never read as an id.
router.get('/trash', requireAuth, c.listTrash);
router.delete('/trash', requireAuth, c.emptyTrash);
router.post('/bulk', requireAuth, c.bulk);

// Seek-bar preview thumbnails ("storyboards"). Fixed paths before /:id too.
router.get('/storyboards/active', requireAuth, storyboard.active);
router.post('/storyboards/generate-missing', requireAuth, storyboardLimiter, storyboard.generateMissing);
router.post('/:id/storyboard', requireAuth, storyboardLimiter, storyboard.generate);
router.get('/:id/storyboard', requireAuth, storyboard.manifest);
router.get('/:id/storyboard/:sheet', requireAuth, storyboard.sheet);

router.get('/:id/download', requireAuth, c.download);
// Accepts ?token= as well as the cookie - see requireAuthQueryOrCookie's
// comment in middleware/auth.js for why this one route is different.
router.get('/:id/stream', requireAuthQueryOrCookie, c.stream);
router.patch('/:id', requireAuth, c.rename);
// Moves to Trash; ?permanent=1 deletes for good.
router.delete('/:id', requireAuth, c.remove);
router.post('/:id/restore', requireAuth, c.restore);
router.post('/:id/share', requireAuth, share.create);

// Watch state (Phase 2): resume point, watched, favourite.
router.put('/:id/state', requireAuth, state.putProgress);
router.patch('/:id/state', requireAuth, state.patchFlags);
router.delete('/:id/state/progress', requireAuth, state.clearProgress);

module.exports = router;
