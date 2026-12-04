const path = require('path');

// Remote servers frequently send a generic or missing Content-Type for
// media files (application/octet-stream, binary/octet-stream, or nothing at
// all). When that happens we fall back to guessing from the file extension
// so the UI can still tell a video/audio/image apart from an arbitrary blob.
const GENERIC_TYPES = new Set(['application/octet-stream', 'binary/octet-stream', '']);

const BY_EXT = {
  // video
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp',
  // audio
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.weba': 'audio/webm',
  // image
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

const MEDIA_TYPE = /^(video|audio|image)\//;

// Given the Content-Type a remote server sent (possibly null/generic) and
// the filename, returns the best mime type to store/serve.
//
// A real media Content-Type always wins. Otherwise, a known media extension
// wins over whatever the server sent - not just over the generic types -
// because file hosts often label media with non-media types such as
// application/mp4, application/force-download or application/x-download,
// which would hide the Play button for a perfectly playable .mp4.
function guessMime(contentType, filename) {
  const normalized = (contentType || '').split(';')[0].trim().toLowerCase();
  if (MEDIA_TYPE.test(normalized)) return normalized;

  const ext = path.extname(filename || '').toLowerCase();
  return BY_EXT[ext] || normalized || null;
}

// Is this stored file a video (and so gets a storyboard)?
function isVideoFile(contentType, filename) {
  return /^video\//.test(guessMime(contentType, filename) || '');
}

// Is this stored file a video or audio file (and so gets media info)?
function isMediaFile(contentType, filename) {
  return /^(video|audio)\//.test(guessMime(contentType, filename) || '');
}

module.exports = { guessMime, isVideoFile, isMediaFile, GENERIC_TYPES, BY_EXT };
