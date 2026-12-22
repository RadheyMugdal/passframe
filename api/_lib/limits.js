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
  PIN_MAX_ATTEMPTS: 8, // 8 wrong PIN guesses / 15 min before temporary lockout
  PIN_LOCKOUT_MS: 15 * 60 * 1000, // 15 minutes
  P2P_SIGNAL_PER_MIN: 180, // WebRTC signaling requests / min / IP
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

function getRedisConfig() {
  const url = String(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '').trim();
  if (!url || !token) return null;
  return { url, token };
}

function isRedisEnabled() {
  return Boolean(getRedisConfig());
}

async function upstashPipeline(commands) {
  const cfg = getRedisConfig();
  if (!cfg) return null;
  try {
    const resp = await fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(2500),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

function checkMemoryLimit(key, maxRequests, windowMs) {
  const now = Date.now();
  cleanupBuckets(now);
  const existing = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (existing.length >= maxRequests) {
    const oldest = existing[0];
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    return { allowed: false, count: existing.length, retryAfterSec, backend: 'memory' };
  }
  existing.push(now);
  buckets.set(key, existing);
  return { allowed: true, count: existing.length, retryAfterSec: 0, backend: 'memory' };
}

async function checkRateLimit(req, res, scope, maxRequests, windowMs) {
  const ip = getClientIp(req);
  const memKey = `${scope}:${ip}`;
  const redisKey = `pf:rl:${scope}:${ip}`;

  let result = null;
  if (isRedisEnabled()) {
    const pipe = await upstashPipeline([
      ['INCR', redisKey],
      ['PTTL', redisKey],
    ]);
    if (Array.isArray(pipe) && pipe.length >= 2) {
      const count = Number(pipe[0]?.result) || 0;
      let pttl = Number(pipe[1]?.result);
      if (count === 1 || !Number.isFinite(pttl) || pttl < 0) {
        await upstashPipeline([['PEXPIRE', redisKey, String(windowMs)]]);
        pttl = windowMs;
      }
      const retryAfterSec = Math.max(1, Math.ceil(pttl / 1000));
      result = {
        allowed: count <= maxRequests,
        count,
        retryAfterSec,
        backend: 'upstash',
      };
    }
  }

  if (!result) {
    result = checkMemoryLimit(memKey, maxRequests, windowMs);
  }

  res.setHeader('X-RateLimit-Limit', String(maxRequests));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - result.count)));
  res.setHeader('X-RateLimit-Backend', result.backend);

  if (!result.allowed) {
    res.setHeader('Retry-After', String(result.retryAfterSec));
    res.status(429).json({
      error: `Too many requests. Please wait ${result.retryAfterSec}s and try again.`,
    });
    return false;
  }
  return true;
}

/** @type {Map<string, { count: number, resetAt: number }>} */
const pinFailures = new Map();

function getMemoryPinCount(key) {
  const entry = pinFailures.get(key);
  if (!entry) return { count: 0, ttlMs: 0 };
  const remaining = entry.resetAt - Date.now();
  if (remaining <= 0) {
    pinFailures.delete(key);
    return { count: 0, ttlMs: 0 };
  }
  return { count: entry.count, ttlMs: remaining };
}

async function checkPinLockout(req, res, code) {
  const ip = getClientIp(req);
  const ipKey = `pf:pinlock:ip:${code}:${ip}`;
  const roomKey = `pf:pinlock:room:${code}`;

  let ipCount = 0;
  let roomCount = 0;
  let ttlMs = LIMITS.PIN_LOCKOUT_MS;

  if (isRedisEnabled()) {
    const pipe = await upstashPipeline([
      ['GET', ipKey],
      ['PTTL', ipKey],
      ['GET', roomKey],
      ['PTTL', roomKey],
    ]);
    if (Array.isArray(pipe) && pipe.length >= 4) {
      ipCount = Number(pipe[0]?.result) || 0;
      const ipTtl = Number(pipe[1]?.result) || 0;
      roomCount = Number(pipe[2]?.result) || 0;
      const roomTtl = Number(pipe[3]?.result) || 0;
      ttlMs = Math.max(ipTtl, roomTtl, 1000);
    } else {
      const mIp = getMemoryPinCount(ipKey);
      const mRoom = getMemoryPinCount(roomKey);
      ipCount = mIp.count;
      roomCount = mRoom.count;
      ttlMs = Math.max(mIp.ttlMs, mRoom.ttlMs, 1000);
    }
  } else {
    const mIp = getMemoryPinCount(ipKey);
    const mRoom = getMemoryPinCount(roomKey);
    ipCount = mIp.count;
    roomCount = mRoom.count;
    ttlMs = Math.max(mIp.ttlMs, mRoom.ttlMs, 1000);
  }

  // Allow up to PIN_MAX_ATTEMPTS per IP or 3x across all IPs on a single room
  if (ipCount >= LIMITS.PIN_MAX_ATTEMPTS || roomCount >= LIMITS.PIN_MAX_ATTEMPTS * 3) {
    const retryAfterSec = Math.max(1, Math.ceil(ttlMs / 1000));
    const waitMin = Math.ceil(retryAfterSec / 60);
    res.setHeader('Retry-After', String(retryAfterSec));
    res.status(429).json({
      error: `Too many wrong PIN attempts. Please wait ${waitMin} min and try again.`,
      pinLocked: true,
      retryAfterSec,
    });
    return false;
  }
  return true;
}

async function recordPinFailure(req, code) {
  const ip = getClientIp(req);
  const ipKey = `pf:pinlock:ip:${code}:${ip}`;
  const roomKey = `pf:pinlock:room:${code}`;
  const ttl = String(LIMITS.PIN_LOCKOUT_MS);

  if (isRedisEnabled()) {
    const pipe = await upstashPipeline([
      ['INCR', ipKey],
      ['PEXPIRE', ipKey, ttl],
      ['INCR', roomKey],
      ['PEXPIRE', roomKey, ttl],
    ]);
    if (pipe) return;
  }

  const now = Date.now();
  for (const key of [ipKey, roomKey]) {
    const prev = getMemoryPinCount(key);
    pinFailures.set(key, {
      count: prev.count + 1,
      resetAt: now + LIMITS.PIN_LOCKOUT_MS,
    });
  }
}

async function clearPinFailures(req, code) {
  const ip = getClientIp(req);
  const ipKey = `pf:pinlock:ip:${code}:${ip}`;
  if (isRedisEnabled()) {
    await upstashPipeline([['DEL', ipKey]]);
  }
  pinFailures.delete(ipKey);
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

function isAllowedEncryptedUpload(contentType, ext) {
  const m = String(contentType || '').toLowerCase().split(';')[0].trim();
  const e = String(ext || '').toLowerCase();
  return e === '.enc' && m === 'application/octet-stream';
}

module.exports = {
  LIMITS,
  isRedisEnabled,
  upstashPipeline,
  checkRateLimit,
  checkPinLockout,
  recordPinFailure,
  clearPinFailures,
  isAllowedMediaType,
  isAllowedEncryptedUpload,
};
