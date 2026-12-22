const crypto = require('crypto');
const path = require('path');
const { put, list, del } = require('@vercel/blob');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_CODE_REGEX = /^[A-Z2-9]{6}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIN_REGEX = /^\d{4}$/;

const EXPIRY_OPTIONS_MS = {
  '15m': 15 * 60 * 1000,
  '1h': 1 * 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

function isIDriveEnabled() {
  return Boolean(
    process.env.IDRIVE_ENDPOINT &&
      process.env.IDRIVE_ACCESS_KEY_ID &&
      process.env.IDRIVE_SECRET_ACCESS_KEY &&
      process.env.IDRIVE_BUCKET_NAME
  );
}

function isR2Enabled() {
  if (isIDriveEnabled()) return true;
  return Boolean(
    process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      process.env.R2_BUCKET_NAME &&
      process.env.R2_PUBLIC_URL
  );
}

function getStorageProvider() {
  if (isIDriveEnabled()) return 'idrive';
  return isR2Enabled() ? 'r2' : 'blob';
}

function normalizeIDriveHost() {
  const bucket = String(process.env.IDRIVE_BUCKET_NAME || '').trim();
  let host = String(process.env.IDRIVE_ENDPOINT || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .split('/')[0];
  if (bucket && host.toLowerCase().startsWith(`${bucket.toLowerCase()}.`)) {
    host = host.slice(bucket.length + 1);
  }
  return host;
}

function getActiveBucket() {
  return isIDriveEnabled() ? String(process.env.IDRIVE_BUCKET_NAME || '').trim() : process.env.R2_BUCKET_NAME;
}

let _s3 = null;
let _s3Provider = '';
function getR2Client() {
  const provider = getStorageProvider();
  if (_s3 && _s3Provider === provider) return _s3;
  _s3Provider = provider;
  if (provider === 'idrive') {
    const host = normalizeIDriveHost();
    _s3 = new S3Client({
      region: String(process.env.IDRIVE_REGION || 'us-east-1').trim(),
      endpoint: `https://${host}`,
      credentials: {
        accessKeyId: process.env.IDRIVE_ACCESS_KEY_ID,
        secretAccessKey: process.env.IDRIVE_SECRET_ACCESS_KEY,
      },
    });
  } else {
    _s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return _s3;
}

function getR2PublicBase() {
  if (isIDriveEnabled()) {
    const explicit = String(process.env.IDRIVE_PUBLIC_URL || '').trim().replace(/\/+$/, '');
    if (explicit) return /^https?:\/\//i.test(explicit) ? explicit : `https://${explicit}`;
    const bucket = String(process.env.IDRIVE_BUCKET_NAME || '').trim();
    const host = normalizeIDriveHost();
    return `https://${bucket}.${host}`;
  }
  return String(process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');
}

function hashPin(pin, salt) {
  return crypto.createHash('sha256').update(`${salt}:${pin}`).digest('hex');
}

function getRequestPin(req) {
  const header = req.headers['x-room-pin'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  if (req.query?.pin) return String(req.query.pin).trim();
  return '';
}

function verifyRoomPin(room, suppliedPin) {
  if (!room || !room.pinHash || !room.pinSalt) return true;
  if (!PIN_REGEX.test(String(suppliedPin || ''))) return false;
  const candidate = Buffer.from(hashPin(String(suppliedPin), room.pinSalt), 'hex');
  const expected = Buffer.from(room.pinHash, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function isTrustedMediaUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'https:') return false;
    if (isR2Enabled()) {
      const r2Host = new URL(getR2PublicBase()).hostname.toLowerCase();
      if (parsed.hostname.toLowerCase() === r2Host) return true;
    }
    if (parsed.hostname.toLowerCase().endsWith('.public.blob.vercel-storage.com')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function generateRoomCode() {
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

function getBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3456';
  return `${proto}://${host}`;
}

function sanitizeFilename(name) {
  const base = path
    .basename(String(name || 'frame'))
    .replace(/[\r\n\0<>:"/\\|?*]+/g, '_')
    .trim();
  return base.slice(0, 140) || 'frame';
}

function inferKind(mimeType, ext) {
  const m = String(mimeType || '').toLowerCase();
  const e = String(ext || '').toLowerCase();
  if (m.startsWith('video/') || ['.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi', '.3gp'].includes(e)) {
    return 'video';
  }
  if (
    m.startsWith('image/') ||
    ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.dng', '.raw'].includes(e)
  ) {
    return 'image';
  }
  return 'file';
}

async function fetchJsonBlob(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) return null;
  return res.json();
}

async function r2GetJson(key) {
  try {
    const out = await getR2Client().send(
      new GetObjectCommand({ Bucket: getActiveBucket(), Key: key })
    );
    const text = await out.Body.transformToString();
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function r2HeadObject(key) {
  try {
    const out = await getR2Client().send(
      new HeadObjectCommand({ Bucket: getActiveBucket(), Key: key })
    );
    return {
      size: Number(out.ContentLength) || 0,
      contentType: String(out.ContentType || 'application/octet-stream'),
    };
  } catch {
    return null;
  }
}

async function r2PutJson(key, data) {
  await getR2Client().send(
    new PutObjectCommand({
      Bucket: getActiveBucket(),
      Key: key,
      Body: JSON.stringify(data),
      ContentType: 'application/json',
      CacheControl: 'no-store',
    })
  );
}

async function r2ListKeys(prefix) {
  const out = await getR2Client().send(
    new ListObjectsV2Command({
      Bucket: getActiveBucket(),
      Prefix: prefix,
    })
  );
  return (out.Contents || []).map((obj) => obj.Key).filter(Boolean);
}

async function r2DeleteKeys(keys) {
  if (!keys.length) return;
  await getR2Client().send(
    new DeleteObjectsCommand({
      Bucket: getActiveBucket(),
      Delete: { Objects: keys.map((Key) => ({ Key })) },
    })
  );
}

async function createPresignedUploadUrl(key, contentType, contentLength) {
  const params = {
    Bucket: getActiveBucket(),
    Key: key,
    ContentType: contentType || 'application/octet-stream',
  };
  if (Number.isFinite(contentLength) && contentLength > 0) {
    params.ContentLength = contentLength;
  }
  const cmd = new PutObjectCommand(params);
  const uploadUrl = await getSignedUrl(getR2Client(), cmd, {
    expiresIn: 600,
    signableHeaders: new Set(['content-type', 'content-length']),
  });
  const publicUrl = `${getR2PublicBase()}/${key}`;
  return { uploadUrl, publicUrl, key };
}

async function createPresignedGetUrl(key, expiresIn = 3600) {
  const cmd = new GetObjectCommand({
    Bucket: getActiveBucket(),
    Key: key,
  });
  return getSignedUrl(getR2Client(), cmd, { expiresIn });
}

async function readRoomMeta(code) {
  if (!ROOM_CODE_REGEX.test(code)) return null;
  if (isR2Enabled()) {
    const room = await r2GetJson(`rooms/${code}/room.json`);
    if (!room) return null;
    if (room.expiresAt <= Date.now()) return null;
    return room;
  }
  const { blobs } = await list({ prefix: `rooms/${code}/room.json`, limit: 1 });
  if (blobs.length === 0) return null;
  const room = await fetchJsonBlob(blobs[0].url);
  if (!room || room.expiresAt <= Date.now()) return null;
  return room;
}

async function roomExists(code) {
  return Boolean(await readRoomMeta(code));
}

async function readRoom(code) {
  if (!ROOM_CODE_REGEX.test(code)) return null;

  if (isR2Enabled()) {
    const room = await r2GetJson(`rooms/${code}/room.json`);
    if (!room) return null;
    const keys = await r2ListKeys(`rooms/${code}/`);
    if (room.expiresAt <= Date.now()) {
      try {
        await r2DeleteKeys(keys);
      } catch {}
      return null;
    }
    const metaKeys = keys.filter((k) => k.startsWith(`rooms/${code}/meta/`));
    const noteKeys = keys.filter((k) => k.startsWith(`rooms/${code}/notes/`));
    const [filesRaw, notesRaw] = await Promise.all([
      Promise.all(metaKeys.map((k) => r2GetJson(k))),
      Promise.all(noteKeys.map((k) => r2GetJson(k))),
    ]);
    const filesRawList = filesRaw.filter(Boolean).sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
    const files = isIDriveEnabled()
      ? await Promise.all(
          filesRawList.map(async (f) => {
            if (!f.storageKey) return f;
            try {
              const signedGet = await createPresignedGetUrl(f.storageKey, 3600);
              return { ...f, url: signedGet, downloadUrl: signedGet, blobUrl: signedGet };
            } catch {
              return f;
            }
          })
        )
      : filesRawList;
    const notes = notesRaw.filter(Boolean).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return {
      code: room.code,
      mode: room.mode,
      title: room.title,
      createdAt: room.createdAt,
      expiresAt: room.expiresAt,
      expiryKey: room.expiryKey,
      hasPin: Boolean(room.pinHash),
      fileCount: files.length,
      noteCount: notes.length,
      totalBytes: files.reduce((sum, f) => sum + (f.size || 0), 0),
      contributors: Array.from(new Set(files.map((f) => f.uploader).filter(Boolean))),
      liveCount: 1,
      files,
      notes,
    };
  }

  const { blobs } = await list({ prefix: `rooms/${code}/` });
  const roomBlob = blobs.find((b) => b.pathname === `rooms/${code}/room.json`);
  if (!roomBlob) return null;

  const room = await fetchJsonBlob(roomBlob.url);
  if (!room) return null;

  if (room.expiresAt <= Date.now()) {
    try {
      await del(blobs.map((b) => b.url));
    } catch {}
    return null;
  }

  const metaBlobs = blobs.filter((b) => b.pathname.startsWith(`rooms/${code}/meta/`));
  const noteBlobs = blobs.filter((b) => b.pathname.startsWith(`rooms/${code}/notes/`));
  const [filesRaw, notesRaw] = await Promise.all([
    Promise.all(metaBlobs.map((b) => fetchJsonBlob(b.url))),
    Promise.all(noteBlobs.map((b) => fetchJsonBlob(b.url))),
  ]);
  const files = filesRaw.filter(Boolean).sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
  const notes = notesRaw.filter(Boolean).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  return {
    code: room.code,
    mode: room.mode,
    title: room.title,
    createdAt: room.createdAt,
    expiresAt: room.expiresAt,
    expiryKey: room.expiryKey,
    hasPin: Boolean(room.pinHash),
    fileCount: files.length,
    noteCount: notes.length,
    totalBytes: files.reduce((sum, f) => sum + (f.size || 0), 0),
    contributors: Array.from(new Set(files.map((f) => f.uploader).filter(Boolean))),
    liveCount: 1,
    files,
    notes,
  };
}

async function createRoom({ mode, title, expiry, pin }) {
  const safeMode = mode === 'trip' ? 'trip' : mode === 'quick' ? 'quick' : 'drop';
  const defaultTitle =
    safeMode === 'trip' ? 'Untitled Trip Roll' : safeMode === 'quick' ? 'Quick Drop' : 'Quick Drop';
  const safeTitle = String(title || '').trim().slice(0, 80) || defaultTitle;
  const defaultExpiry = safeMode === 'trip' ? '24h' : safeMode === 'quick' ? '15m' : '1h';
  const expiryKey = expiry && EXPIRY_OPTIONS_MS[expiry] ? expiry : defaultExpiry;

  let code = generateRoomCode();
  for (let i = 0; i < 6; i++) {
    if (!(await roomExists(code))) break;
    code = generateRoomCode();
  }

  const now = Date.now();
  const room = {
    code,
    mode: safeMode,
    title: safeTitle,
    createdAt: now,
    expiresAt: now + EXPIRY_OPTIONS_MS[expiryKey],
    expiryKey,
  };

  if (PIN_REGEX.test(String(pin || ''))) {
    const salt = crypto.randomBytes(12).toString('hex');
    room.pinSalt = salt;
    room.pinHash = hashPin(String(pin), salt);
  }

  if (isR2Enabled()) {
    await r2PutJson(`rooms/${code}/room.json`, room);
  } else {
    await put(`rooms/${code}/room.json`, JSON.stringify(room), {
      access: 'public',
      contentType: 'application/json',
      addRandomSuffix: false,
      cacheControlMaxAge: 0,
    });
  }

  return {
    code: room.code,
    mode: room.mode,
    title: room.title,
    createdAt: room.createdAt,
    expiresAt: room.expiresAt,
    expiryKey: room.expiryKey,
    hasPin: Boolean(room.pinHash),
    fileCount: 0,
    noteCount: 0,
    totalBytes: 0,
    contributors: [],
    liveCount: 1,
    files: [],
    notes: [],
  };
}

async function saveFileMeta(code, record) {
  if (isR2Enabled()) {
    await r2PutJson(`rooms/${code}/meta/${record.id}.json`, record);
    return;
  }
  await put(`rooms/${code}/meta/${record.id}.json`, JSON.stringify(record), {
    access: 'public',
    contentType: 'application/json',
    addRandomSuffix: false,
    cacheControlMaxAge: 0,
  });
}

async function saveNote(code, note) {
  if (isR2Enabled()) {
    await r2PutJson(`rooms/${code}/notes/${note.id}.json`, note);
    return;
  }
  await put(`rooms/${code}/notes/${note.id}.json`, JSON.stringify(note), {
    access: 'public',
    contentType: 'application/json',
    addRandomSuffix: false,
    cacheControlMaxAge: 0,
  });
}

async function deleteFileById(code, fileId) {
  if (!ROOM_CODE_REGEX.test(code) || !UUID_REGEX.test(fileId)) return false;

  if (isR2Enabled()) {
    const metaKey = `rooms/${code}/meta/${fileId}.json`;
    const meta = await r2GetJson(metaKey);
    if (!meta) return false;
    const toDelete = [metaKey];
    if (meta.storageKey && String(meta.storageKey).startsWith(`rooms/${code}/media/`)) {
      toDelete.push(meta.storageKey);
    }
    await r2DeleteKeys(toDelete);
    return true;
  }

  const { blobs } = await list({ prefix: `rooms/${code}/` });
  const metaBlob = blobs.find((b) => b.pathname === `rooms/${code}/meta/${fileId}.json`);
  if (!metaBlob) return false;

  const meta = await fetchJsonBlob(metaBlob.url);
  const toDelete = [metaBlob.url];
  if (meta?.blobUrl && isTrustedMediaUrl(meta.blobUrl)) toDelete.push(meta.blobUrl);

  await del(toDelete);
  return true;
}

async function deleteRoom(code) {
  if (!ROOM_CODE_REGEX.test(code)) return false;
  if (isR2Enabled()) {
    const keys = await r2ListKeys(`rooms/${code}/`);
    if (keys.length === 0) return false;
    await r2DeleteKeys(keys);
    return true;
  }
  const { blobs } = await list({ prefix: `rooms/${code}/` });
  if (blobs.length === 0) return false;
  await del(blobs.map((b) => b.url));
  return true;
}

module.exports = {
  ROOM_CODE_REGEX,
  UUID_REGEX,
  PIN_REGEX,
  isR2Enabled,
  getStorageProvider,
  getRequestPin,
  verifyRoomPin,
  isTrustedMediaUrl,
  getBaseUrl,
  sanitizeFilename,
  inferKind,
  r2HeadObject,
  createPresignedUploadUrl,
  createPresignedGetUrl,
  readRoomMeta,
  roomExists,
  readRoom,
  createRoom,
  saveFileMeta,
  saveNote,
  deleteFileById,
  deleteRoom,
};
