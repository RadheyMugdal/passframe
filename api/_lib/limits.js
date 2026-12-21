// Centralized upload quotas and lightweight per-IP rate limiting.
// Note: In-memory sliding windows run per warm serverless instance (zero cost,
// stops accidental loops and burst abuse). Pair with Vercel Firewall / R2 lifecycle
// rules for hard account-level protection.

const LIMITS = {
  MAX_FILE_BYTES: 50 * 1024 * 1024, // 50 MB per original file
  MAX_ROOM_BYTES: 500 * 1024 * 1024, // 500 MB total per room
  MAX_ROOM_FILES: 100, // 100 files per room
  MAX_BATCH_FILES: 30, // 30 files selected at once
  ROOM_CREATE_PER_HOUR: 10, // 10 new rooms / hour / IP
  UPLOAD_PER_10_MIN: 60, // 60 upload tokens / 10 min / IP
  ZIP_PER_10_MIN: 10, // 10 ZIP exports / 10 min / IP
};

const ALLOWED_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.dng', '.raw', '.tif', '.tiff', '.bmp',
  '.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi', '.3gp',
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
  const m = String(mimeType || '').toLowerCase();
  const e = String(ext || '').toLowerCase();
  if (m.startsWith('image/') || m.startsWith('video/')) return true;
  if (e && ALLOWED_EXTENSIONS.has(e)) return true;
  return false;
}

module.exports = {
  LIMITS,
  checkRateLimit,
  isAllowedMediaType,
};
