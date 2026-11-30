// HLS playlist parsing and the "can we download this?" decision.
// Pure functions (no network, no disk) so they are easy to test.
//
// Supported: VOD media playlists made of MPEG-TS or fragmented-MP4 pieces,
// plain or AES-128 encrypted with a key the site serves (not DRM), pieces that
// are byte ranges of a bigger file, and master playlists (best quality picked,
// plus its separate sound track if it has one).
// Refused with a clear message: DRM (SAMPLE-AES, FairPlay, Widevine, ...),
// live streams, empty playlists.

const MAX_PLAYLIST_CHARS = 5 * 1024 * 1024;

class HlsError extends Error {
  constructor(message) {
    super(message);
    this.status = 422;
    this.retryable = false;
  }
}

// `KEY=value,KEY2="quoted, value"` -> { KEY: 'value', KEY2: 'quoted, value' }
function parseAttributes(text) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    let value = m[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[m[1]] = value;
  }
  return attrs;
}

function resolveUri(uri, base) {
  try {
    return new URL(uri, base).toString();
  } catch {
    throw new HlsError('The stream playlist contains an invalid address');
  }
}

// "1000@200" -> { length: 1000, offset: 200 }; offset may be omitted, in which
// case the slice continues right after the previous slice of the same file.
function parseByteRange(text, previous, uri) {
  const m = /^(\d+)(?:@(\d+))?$/.exec(String(text).trim());
  if (!m) throw new HlsError('The stream playlist has an invalid byte range');
  const length = Number(m[1]);
  let offset;
  if (m[2] != null) offset = Number(m[2]);
  else if (previous && previous.uri === uri) offset = previous.offset + previous.length;
  else offset = 0;
  return { length, offset };
}

// "0x00000000000000000000000000000001" -> 16-byte Buffer
function parseIv(text) {
  if (!text) return null;
  const hex = String(text).replace(/^0x/i, '');
  if (!/^[0-9a-f]{1,32}$/i.test(hex)) throw new HlsError('The stream has an invalid encryption IV');
  return Buffer.from(hex.padStart(32, '0'), 'hex');
}

/**
 * Parses playlist text. Returns either
 *   { type: 'master', variants: [...], audio: [...], sessionKeys: [...] } or
 *   { type: 'media', segments: [...], isLive, durationSeconds, isFragmentedMp4 }.
 */
function parsePlaylist(text, baseUrl) {
  if (typeof text !== 'string' || text.length > MAX_PLAYLIST_CHARS) {
    throw new HlsError('The stream playlist is too large');
  }
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim());
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    throw new HlsError('That address is not an HLS playlist (the link may have expired)');
  }

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) return parseMaster(lines, baseUrl);
  return parseMedia(lines, baseUrl);
}

function parseMaster(lines, baseUrl) {
  const variants = [];
  const audio = [];
  const sessionKeys = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      // The variant's own playlist is the next line that isn't a tag or blank.
      let j = i + 1;
      while (j < lines.length && (!lines[j] || lines[j].startsWith('#'))) j += 1;
      if (j >= lines.length) break;
      const resolution = /^(\d+)x(\d+)$/.exec(attrs.RESOLUTION || '');
      variants.push({
        uri: resolveUri(lines[j], baseUrl),
        bandwidth: Number(attrs['AVERAGE-BANDWIDTH'] || attrs.BANDWIDTH) || 0,
        height: resolution ? Number(resolution[2]) : null,
        codecs: attrs.CODECS || null,
        audioGroup: attrs.AUDIO || null,
      });
      i = j;
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE === 'AUDIO' && attrs.URI) {
        audio.push({
          uri: resolveUri(attrs.URI, baseUrl),
          groupId: attrs['GROUP-ID'] || null,
          name: attrs.NAME || null,
          isDefault: attrs.DEFAULT === 'YES',
        });
      }
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      sessionKeys.push(parseAttributes(line.slice('#EXT-X-SESSION-KEY:'.length)));
    }
  }
  return { type: 'master', variants, audio, sessionKeys };
}

function parseMedia(lines, baseUrl) {
  const segments = [];
  let mediaSequence = 0;
  let isEndList = false;
  let playlistType = null;
  let key = null; // current EXT-X-KEY, applies to every following piece
  let map = null; // current EXT-X-MAP (fMP4 init section)
  let pendingDuration = null;
  let pendingRange = null;
  let lastRange = null; // for byte ranges that omit their offset

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1]) || 0;
    } else if (line === '#EXT-X-ENDLIST') {
      isEndList = true;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.split(':')[1].trim().toUpperCase();
    } else if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(line.slice('#EXTINF:'.length)) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = line.slice('#EXT-X-BYTERANGE:'.length);
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      key =
        method === 'NONE'
          ? null
          : {
              method,
              uri: attrs.URI ? resolveUri(attrs.URI, baseUrl) : null,
              iv: parseIv(attrs.IV),
              keyFormat: attrs.KEYFORMAT || null,
            };
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (!attrs.URI) throw new HlsError('The stream playlist has an invalid init section');
      const uri = resolveUri(attrs.URI, baseUrl);
      map = { uri, range: attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, null, uri) : null };
    } else if (!line.startsWith('#')) {
      const uri = resolveUri(line, baseUrl);
      const range = pendingRange != null ? parseByteRange(pendingRange, lastRange, uri) : null;
      if (range) lastRange = { uri, ...range };
      segments.push({
        uri,
        duration: pendingDuration || 0,
        range,
        key,
        map,
        sequence: mediaSequence + segments.length,
      });
      pendingDuration = null;
      pendingRange = null;
    }
  }

  return {
    type: 'media',
    segments,
    isLive: !isEndList && playlistType !== 'VOD',
    durationSeconds: segments.reduce((sum, s) => sum + s.duration, 0),
    isFragmentedMp4: segments.some((s) => s.map),
  };
}

// AES-128 with a plain key the site serves is ordinary HLS encryption, not DRM.
function isDrmKey(key) {
  if (!key) return false;
  const format = (key.keyFormat || key.KEYFORMAT || 'identity').toLowerCase();
  const method = (key.method || key.METHOD || 'NONE').toUpperCase();
  return method !== 'NONE' && !(method === 'AES-128' && format === 'identity');
}

/** Throws an HlsError with a user-facing reason if this media playlist can't be downloaded. */
function assertDownloadable(media) {
  if (media.segments.some((s) => isDrmKey(s.key))) {
    throw new HlsError('This video is protected (DRM) and cannot be downloaded');
  }
  if (media.isLive) throw new HlsError('Live streams are not supported');
  if (media.segments.length === 0) throw new HlsError('The stream is empty');
  if (media.segments.some((s) => s.key && !s.key.uri)) {
    throw new HlsError('The stream is encrypted but does not say where its key is');
  }
}

/** Master playlist: the best quality, and the sound track it uses when that is separate. */
function pickVariant(master) {
  if (master.sessionKeys.some(isDrmKey)) {
    throw new HlsError('This video is protected (DRM) and cannot be downloaded');
  }
  if (!master.variants.length) throw new HlsError('The stream has no playable qualities');
  const best = [...master.variants].sort(
    (a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth
  )[0];
  let audio = null;
  if (best.audioGroup) {
    const group = master.audio.filter((a) => a.groupId === best.audioGroup);
    audio = group.find((a) => a.isDefault) || group[0] || null;
  }
  return { variant: best, audioUri: audio ? audio.uri : null };
}

// The IV for a piece without an explicit one is its media sequence number as a
// 16-byte big-endian integer (RFC 8216 section 5.2).
function ivFor(segment) {
  if (segment.key && segment.key.iv) return segment.key.iv;
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(segment.sequence), 8);
  return iv;
}

module.exports = {
  HlsError,
  parsePlaylist,
  parseAttributes,
  assertDownloadable,
  pickVariant,
  ivFor,
  MAX_PLAYLIST_CHARS,
};
