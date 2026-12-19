const express = require('express');
const router = express.Router();
const subtitles = require('../controllers/subtitleController');
const c = require('../controllers/fileController');
const share = require('../controllers/shareController');
const state = require('../controllers/stateController');
const storyboard = require('../controllers/storyboardController');
const r2 = require('../controllers/r2Controller');
const { requireAuth, requireAuthQueryOrCookie } = require('../middleware/auth');
const mediaInfo = require('../controllers/mediaInfoController');
const { storyboardLimiter, r2Limiter, mediaInfoLimiter } = require('../middleware/rateLimit');

router.get('/', requireAuth, c.list);

// Trash. These fixed paths come before the /:id routes so "trash"/"bulk"
// are never read as an id.
router.get('/trash', requireAuth, c.listTrash);
router.delete('/trash', requireAuth, c.emptyTrash);
router.post('/bulk', requireAuth, c.bulk);
// Shows set by hand (migrations/010). Fixed path before /:id too.
router.post('/series', requireAuth, c.setSeries);

// Seek-bar preview thumbnails ("storyboards"). Fixed paths before /:id too.
router.get('/storyboards/active', requireAuth, storyboard.active);
router.post('/storyboards/generate-missing', requireAuth, storyboardLimiter, storyboard.generateMissing);
router.post('/:id/storyboard', requireAuth, storyboardLimiter, storyboard.generate);
router.get('/:id/storyboard', requireAuth, storyboard.manifest);
router.get('/:id/storyboard/:sheet', requireAuth, storyboard.sheet);

// Library thumbnails + media info (docs/library-thumbnails.md in
// link-cloud-windows). Fixed paths before /:id.
router.get('/media-info/active', requireAuth, mediaInfo.active);
router.post('/:id/media-info', requireAuth, mediaInfoLimiter, mediaInfo.regenerate);
router.get('/:id/thumbnail', requireAuth, mediaInfo.thumbnail);

// Moving existing files to Cloudflare R2 by hand (see R2_PLAN.md). Fixed paths before /:id.
router.get('/r2/summary', requireAuth, r2.summary);
router.post('/r2/bulk', requireAuth, r2Limiter, r2.queueBulk);
router.post('/r2/all-local', requireAuth, r2Limiter, r2.queueAllLocal);
router.post('/:id/r2', requireAuth, r2Limiter, r2.queueOne);
router.delete('/:id/local', requireAuth, r2Limiter, r2.deleteLocal);

// External subtitle files, shared by every device (controllers/subtitleController.js).
// "selected" before /:subId so it is never read as an id.
router.get('/:id/subtitles', requireAuth, subtitles.list);
router.post(
  '/:id/subtitles',
  requireAuth,
  express.raw({ type: () => true, limit: subtitles.MAX_BYTES }),
  subtitles.upload
);
router.put('/:id/subtitles/selected', requireAuth, subtitles.select);
router.get('/:id/subtitles/:subId', requireAuth, subtitles.download);
router.delete('/:id/subtitles/:subId', requireAuth, subtitles.remove);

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
