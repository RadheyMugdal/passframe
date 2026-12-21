// Centralized upload quotas, safe media/document allowlist, and per-IP rate limiting.
const LIMITS = {
  MAX_FILE_BYTES: 50 * 1024 * 1024, // 50 MB per original file
  MAX_ROOM_BYTES: 500 * 1024 * 1024, // 500 MB total per room
  MAX_ROOM_FILES: 100, // 100 files per room
  MAX_BATCH_FILES: 30, // 30 files selected at once
  MAX_ROOM_NOTES: 30, // 30 text snippets per room
  MAX_NOTE_CHARS: 4000, // 4,000 chars per snippet
  ROOM_CREATE_PER_HOUR: 15, // 15 new rooms / hour / IP
  UPLOAD_PER_10_MIN: 60, // 60 upload tokens / 10 min / IP
  NOTE_PER_10_MIN: 30, // 30 note drops / 10 min / IP
  ZIP_PER_10_MIN: 12, // 12 ZIP exports / 10 min / IP
};

const ALLOWED_EXTENSIONS = new Set([
  // Photos
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.dng', '.raw', '.tif', '.tiff', '.bmp',
  // Videos
  '.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi', '.3gp',
  // Safe documents & audio (for print shops / office sharing without WhatsApp)
  '.pdf', '.txt', '.doc', '.docx', '.csv', '.rtf', '.odt', '.pptx', '.xlsx',
  '.mp3', '.m4a', '.wav',
]);

const ALLOWED_DOC_MIMES = new Set([
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.oasis.opendocument.text',
  'application/rtf',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/x-m4a',
]);

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.sh', '.ps1', '.msi', '.js', '.mjs', '.cjs',
  '.html', '.htm', '.svg', '.xml', '.php', '.py', '.rb', '.jar', '.apk', '.dmg', '.scr',
]);

/** @type {Map<string, number[]>} */
const buckets = new Map();
let lastCleanup = Date.now();

function cleanupBuckets(now) {
  if (now - lastCleanup < 5 * 60 * 1000) return;
  lastCleanup = now;
  const maxAge = 60 * 60 * 1000;
  for (const [key, timestamps] of buckets.entries()) {
    const fresh = timestamps.filter((t) => now - t < maxAge);
    if (fresh.length === 0) buckets.delete(key);
    else buckets.set(key, fresh);
  }
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(req, res, scope, maxRequests, windowMs) {
  const now = Date.now();
  cleanupBuckets(now);

  const ip = getClientIp(req);
  const key = `${scope}:${ip}`;
  const existing = (buckets.get(key) || []).filter((t) => now - t < windowMs);

  if (existing.length >= maxRequests) {
    const oldest = existing[0];
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    res.status(429).json({
      error: `Too many requests. Please wait ${retryAfterSec}s and try again.`,
    });
    return false;
  }

  existing.push(now);
  buckets.set(key, existing);
  return true;
}

function isAllowedMediaType(mimeType, ext) {
  const m = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const e = String(ext || '').toLowerCase();
  if (e && BLOCKED_EXTENSIONS.has(e)) return false;
  if (m === 'image/svg+xml' || m === 'text/html' || m === 'application/javascript') return false;
  if (m.startsWith('image/') || m.startsWith('video/')) return true;
  if (ALLOWED_DOC_MIMES.has(m)) return true;
  if (e && ALLOWED_EXTENSIONS.has(e)) return true;
  return false;
}

module.exports = {
  LIMITS,
  checkRateLimit,
  isAllowedMediaType,
};
