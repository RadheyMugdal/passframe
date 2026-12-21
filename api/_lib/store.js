const crypto = require('crypto');
const path = require('path');
const { put, list, del } = require('@vercel/blob');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_CODE_REGEX = /^[A-Z2-9]{6}$/;

const EXPIRY_OPTIONS_MS = {
  '1h': 1 * 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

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

async function roomExists(code) {
  if (!ROOM_CODE_REGEX.test(code)) return false;
  const { blobs } = await list({ prefix: `rooms/${code}/room.json`, limit: 1 });
  if (blobs.length === 0) return false;
  const room = await fetchJsonBlob(blobs[0].url);
  return Boolean(room && room.expiresAt > Date.now());
}

async function readRoom(code) {
  if (!ROOM_CODE_REGEX.test(code)) return null;

  const { blobs } = await list({ prefix: `rooms/${code}/` });
  const roomBlob = blobs.find((b) => b.pathname === `rooms/${code}/room.json`);
  if (!roomBlob) return null;

  const room = await fetchJsonBlob(roomBlob.url);
  if (!room) return null;

  if (room.expiresAt <= Date.now()) {
    // Best-effort cleanup of expired room blobs
    try {
      await del(blobs.map((b) => b.url));
    } catch {}
    return null;
  }

  const metaBlobs = blobs.filter((b) => b.pathname.startsWith(`rooms/${code}/meta/`));
  const filesRaw = await Promise.all(metaBlobs.map((b) => fetchJsonBlob(b.url)));
  const files = filesRaw
    .filter(Boolean)
    .sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));

  const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
  const contributors = Array.from(new Set(files.map((f) => f.uploader).filter(Boolean)));

  return {
    code: room.code,
    mode: room.mode,
    title: room.title,
    createdAt: room.createdAt,
    expiresAt: room.expiresAt,
    expiryKey: room.expiryKey,
    fileCount: files.length,
    totalBytes,
    contributors,
    liveCount: 1,
    files,
  };
}

async function createRoom({ mode, title, expiry }) {
  const safeMode = mode === 'trip' ? 'trip' : 'drop';
  const safeTitle = String(title || '').trim().slice(0, 80) || (safeMode === 'drop' ? 'Quick Drop' : 'Untitled Trip Roll');
  const expiryKey = expiry && EXPIRY_OPTIONS_MS[expiry] ? expiry : safeMode === 'drop' ? '1h' : '24h';

  let code = generateRoomCode();
  for (let i = 0; i < 6; i++) {
    const existing = await list({ prefix: `rooms/${code}/room.json`, limit: 1 });
    if (existing.blobs.length === 0) break;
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

  await put(`rooms/${code}/room.json`, JSON.stringify(room), {
    access: 'public',
    contentType: 'application/json',
    addRandomSuffix: false,
    cacheControlMaxAge: 0,
  });

  return {
    ...room,
    fileCount: 0,
    totalBytes: 0,
    contributors: [],
    liveCount: 1,
    files: [],
  };
}

async function saveFileMeta(code, record) {
  await put(`rooms/${code}/meta/${record.id}.json`, JSON.stringify(record), {
    access: 'public',
    contentType: 'application/json',
    addRandomSuffix: false,
    cacheControlMaxAge: 0,
  });
}

async function deleteFileById(code, fileId) {
  const { blobs } = await list({ prefix: `rooms/${code}/` });
  const metaBlob = blobs.find((b) => b.pathname === `rooms/${code}/meta/${fileId}.json`);
  if (!metaBlob) return false;

  const meta = await fetchJsonBlob(metaBlob.url);
  const toDelete = [metaBlob.url];
  if (meta?.blobUrl) toDelete.push(meta.blobUrl);

  await del(toDelete);
  return true;
}

async function deleteRoom(code) {
  const { blobs } = await list({ prefix: `rooms/${code}/` });
  if (blobs.length === 0) return false;
  await del(blobs.map((b) => b.url));
  return true;
}

module.exports = {
  ROOM_CODE_REGEX,
  getBaseUrl,
  sanitizeFilename,
  inferKind,
  roomExists,
  readRoom,
  createRoom,
  saveFileMeta,
  deleteFileById,
  deleteRoom,
};
