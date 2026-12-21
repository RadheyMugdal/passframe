const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const multer = require('multer');
const archiver = require('archiver');
const QRCode = require('qrcode');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3456;
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');

const MAX_FILE_SIZE_BYTES = 250 * 1024 * 1024; // 250 MB per original file
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_CODE_REGEX = /^[A-Z2-9]{6}$/;

const EXPIRY_OPTIONS_MS = {
  '1h': 1 * 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Room Store
// ---------------------------------------------------------------------------
/** @type {Map<string, any>} */
const rooms = new Map();

function loadRooms() {
  try {
    if (!fs.existsSync(ROOMS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
    const now = Date.now();
    for (const room of raw) {
      if (room && room.code && room.expiresAt > now) {
        room.files = Array.isArray(room.files)
          ? room.files.filter((f) => fs.existsSync(path.join(UPLOADS_DIR, room.code, f.storedName)))
          : [];
        rooms.set(room.code, room);
      }
    }
  } catch (err) {
    console.warn('Could not load persisted rooms:', err.message);
  }
}

let saveTimer = null;
function persistRooms() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const data = Array.from(rooms.values());
      fs.writeFileSync(ROOMS_FILE, JSON.stringify(data, null, 2));
    } catch (err) {
      console.warn('Could not persist rooms:', err.message);
    }
  }, 150);
}

function generateRoomCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error('Could not generate unique room code');
}

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      // Skip common virtual-only host adapters when better ones exist
      const lower = name.toLowerCase();
      const score =
        lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan')
          ? 3
          : lower.includes('ethernet')
          ? 2
          : addr.address.startsWith('192.168.56.')
          ? 0
          : 1;
      candidates.push({ name, address: addr.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

function getPrimaryBaseUrl(req) {
  const hostHeader = req.headers.host || `localhost:${PORT}`;
  const isLocalHost =
    hostHeader.startsWith('localhost') || hostHeader.startsWith('127.0.0.1');
  if (!isLocalHost) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    return `${proto}://${hostHeader}`;
  }
  const lan = getLanAddresses();
  if (lan.length > 0 && lan[0].score > 0) {
    return `http://${lan[0].address}:${PORT}`;
  }
  if (lan.length > 0) {
    return `http://${lan[0].address}:${PORT}`;
  }
  return `http://${hostHeader}`;
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'file')).replace(/[\r\n\0<>:"/\\|?*]+/g, '_').trim();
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

function formatRoomPublic(room, liveCount = 0) {
  const totalBytes = room.files.reduce((sum, f) => sum + (f.size || 0), 0);
  const contributors = Array.from(new Set(room.files.map((f) => f.uploader).filter(Boolean)));
  return {
    code: room.code,
    mode: room.mode,
    title: room.title,
    createdAt: room.createdAt,
    expiresAt: room.expiresAt,
    expiryKey: room.expiryKey,
    fileCount: room.files.length,
    totalBytes,
    contributors,
    liveCount,
    files: room.files.slice().sort((a, b) => b.uploadedAt - a.uploadedAt),
  };
}

loadRooms();

// ---------------------------------------------------------------------------
// Express Setup
// ---------------------------------------------------------------------------
const app = express();
const server = http.createServer(app);

app.use(express.json({ limit: '1mb' }));

// WebSocket hub keyed by room code
const wss = new WebSocketServer({ server, path: '/ws' });
/** @type {Map<string, Set<import('ws').WebSocket>>} */
const roomSockets = new Map();

function getLiveCount(code) {
  const set = roomSockets.get(code);
  return set ? set.size : 0;
}

function broadcast(code, payload) {
  const set = roomSockets.get(code);
  if (!set || set.size === 0) return;
  const msg = JSON.stringify(payload);
  for (const client of set) {
    if (client.readyState === 1) {
      client.send(msg);
    }
  }
}

wss.on('connection', (ws, req) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const code = String(url.searchParams.get('room') || '').toUpperCase();
    if (!ROOM_CODE_REGEX.test(code) || !rooms.has(code)) {
      ws.send(JSON.stringify({ type: 'error', message: 'Room not found or expired' }));
      ws.close();
      return;
    }

    if (!roomSockets.has(code)) roomSockets.set(code, new Set());
    const set = roomSockets.get(code);
    set.add(ws);

    const liveCount = set.size;
    ws.send(JSON.stringify({ type: 'connected', room: code, liveCount }));
    broadcast(code, { type: 'presence', liveCount });

    ws.on('close', () => {
      const current = roomSockets.get(code);
      if (current) {
        current.delete(ws);
        if (current.size === 0) {
          roomSockets.delete(code);
        } else {
          broadcast(code, { type: 'presence', liveCount: current.size });
        }
      }
    });
  } catch {
    ws.close();
  }
});

// Cleanup expired rooms every 60 seconds
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [code, room] of rooms.entries()) {
    if (room.expiresAt <= now) {
      broadcast(code, { type: 'room_expired', code });
      const dir = path.join(UPLOADS_DIR, code);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
      rooms.delete(code);
      roomSockets.delete(code);
      changed = true;
    }
  }
  if (changed) persistRooms();
}, 60 * 1000);

// ---------------------------------------------------------------------------
// Multer Disk Storage (preserves original file bytes, zero compression)
// ---------------------------------------------------------------------------
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const code = String(req.params.code || '').toUpperCase();
    if (!ROOM_CODE_REGEX.test(code) || !rooms.has(code)) {
      return cb(new Error('Room not found or expired'));
    }
    const dir = path.join(UPLOADS_DIR, code);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(sanitizeFilename(file.originalname)).toLowerCase().slice(0, 12);
    const id = crypto.randomUUID();
    cb(null, `${id}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 50,
  },
});

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------
app.get('/api/network', (req, res) => {
  const baseUrl = getPrimaryBaseUrl(req);
  const lan = getLanAddresses();
  res.json({
    port: PORT,
    baseUrl,
    lanAddresses: lan.map((l) => l.address),
  });
});

app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').trim();
  if (!text || text.length > 500) {
    return res.status(400).send('Invalid QR text');
  }
  try {
    const svg = await QRCode.toString(text, {
      type: 'svg',
      margin: 1,
      width: 320,
      color: {
        dark: '#141413',
        light: '#FFFDF8',
      },
      errorCorrectionLevel: 'M',
    });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(svg);
  } catch (err) {
    res.status(500).send('QR generation failed');
  }
});

// Create a new room (Quick Drop or Trip Roll)
app.post('/api/rooms', (req, res) => {
  const mode = req.body?.mode === 'trip' ? 'trip' : 'drop';
  const rawTitle = String(req.body?.title || '').trim().slice(0, 80);
  const expiryKey =
    req.body?.expiry && EXPIRY_OPTIONS_MS[req.body.expiry]
      ? req.body.expiry
      : mode === 'drop'
      ? '1h'
      : '24h';

  const code = generateRoomCode();
  const now = Date.now();
  const room = {
    code,
    mode,
    title: rawTitle || (mode === 'drop' ? 'Quick Drop' : 'Untitled Trip Roll'),
    createdAt: now,
    expiresAt: now + EXPIRY_OPTIONS_MS[expiryKey],
    expiryKey,
    files: [],
  };

  rooms.set(code, room);
  fs.mkdirSync(path.join(UPLOADS_DIR, code), { recursive: true });
  persistRooms();

  const baseUrl = getPrimaryBaseUrl(req);
  const sharePath = mode === 'drop' ? `/drop/${code}` : `/trip/${code}`;
  res.status(201).json({
    room: formatRoomPublic(room, 0),
    sharePath,
    shareUrl: `${baseUrl}${sharePath}`,
  });
});

// Fetch room metadata + files
app.get('/api/rooms/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }
  const room = rooms.get(code);
  if (!room || room.expiresAt <= Date.now()) {
    return res.status(404).json({ error: 'This link has expired or does not exist.' });
  }
  const baseUrl = getPrimaryBaseUrl(req);
  const sharePath = room.mode === 'drop' ? `/drop/${code}` : `/trip/${code}`;
  res.json({
    room: formatRoomPublic(room, getLiveCount(code)),
    sharePath,
    shareUrl: `${baseUrl}${sharePath}`,
  });
});

// Upload one or more original-quality files
app.post('/api/rooms/:code/files', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code' });
  }
  const room = rooms.get(code);
  if (!room || room.expiresAt <= Date.now()) {
    return res.status(404).json({ error: 'This link has expired or does not exist.' });
  }

  upload.array('files', 50)(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    const uploaded = req.files || [];
    if (uploaded.length === 0) {
      return res.status(400).json({ error: 'No files selected' });
    }

    const uploader = String(req.body?.uploader || 'Guest').trim().slice(0, 32) || 'Guest';
    let widths = [];
    let heights = [];
    try {
      widths = req.body?.widths ? JSON.parse(req.body.widths) : [];
      heights = req.body?.heights ? JSON.parse(req.body.heights) : [];
    } catch {}

    const created = uploaded.map((f, idx) => {
      const originalName = sanitizeFilename(f.originalname);
      const ext = path.extname(originalName).toLowerCase();
      const id = path.basename(f.filename, path.extname(f.filename));
      const record = {
        id,
        storedName: f.filename,
        originalName,
        mimeType: f.mimetype || 'application/octet-stream',
        kind: inferKind(f.mimetype, ext),
        size: f.size,
        width: Number(widths[idx]) || null,
        height: Number(heights[idx]) || null,
        uploader,
        uploadedAt: Date.now(),
        url: `/api/rooms/${code}/files/${id}`,
        downloadUrl: `/api/rooms/${code}/files/${id}?download=1`,
      };
      room.files.push(record);
      return record;
    });

    persistRooms();

    for (const fileRecord of created) {
      broadcast(code, {
        type: 'file_added',
        file: fileRecord,
        fileCount: room.files.length,
        totalBytes: room.files.reduce((sum, item) => sum + (item.size || 0), 0),
        contributors: Array.from(new Set(room.files.map((item) => item.uploader).filter(Boolean))),
      });
    }

    res.status(201).json({ files: created, room: formatRoomPublic(room, getLiveCount(code)) });
  });
});

// Serve original file bytes (inline preview or forced download)
app.get('/api/rooms/:code/files/:fileId', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const fileId = String(req.params.fileId || '');
  const room = rooms.get(code);
  if (!room) return res.status(404).send('Room not found');

  const record = room.files.find((f) => f.id === fileId);
  if (!record) return res.status(404).send('File not found');

  const filePath = path.join(UPLOADS_DIR, code, path.basename(record.storedName));
  if (!fs.existsSync(filePath)) return res.status(404).send('File missing on disk');

  res.setHeader('Content-Type', record.mimeType || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=86400');

  if (req.query.download === '1') {
    res.download(filePath, record.originalName);
  } else {
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${record.originalName.replace(/"/g, '')}"`
    );
    res.sendFile(filePath);
  }
});

// Delete a single file
app.delete('/api/rooms/:code/files/:fileId', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const fileId = String(req.params.fileId || '');
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'Room not found' });

  const idx = room.files.findIndex((f) => f.id === fileId);
  if (idx === -1) return res.status(404).json({ error: 'File not found' });

  const [removed] = room.files.splice(idx, 1);
  const filePath = path.join(UPLOADS_DIR, code, path.basename(removed.storedName));
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}

  persistRooms();
  broadcast(code, {
    type: 'file_deleted',
    fileId,
    fileCount: room.files.length,
    totalBytes: room.files.reduce((sum, item) => sum + (item.size || 0), 0),
    contributors: Array.from(new Set(room.files.map((item) => item.uploader).filter(Boolean))),
  });

  res.json({ ok: true, fileId });
});

// Stream all room originals as a single ZIP
app.get('/api/rooms/:code/zip', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const room = rooms.get(code);
  if (!room || room.files.length === 0) {
    return res.status(404).json({ error: 'No files to download' });
  }

  const safeTitle = room.title.replace(/[^a-zA-Z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || code;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="passframe-${safeTitle}.zip"`);

  // store: true avoids re-compressing already-compressed JPEGs/HEIC/MP4s (much faster)
  const archive = archiver('zip', { store: true });
  archive.on('error', (err) => {
    console.error('ZIP error:', err);
    if (!res.headersSent) res.status(500).end();
  });

  archive.pipe(res);

  const usedNames = new Map();
  for (const record of room.files) {
    const filePath = path.join(UPLOADS_DIR, code, path.basename(record.storedName));
    if (!fs.existsSync(filePath)) continue;

    let entryName = record.originalName;
    const count = usedNames.get(entryName) || 0;
    if (count > 0) {
      const ext = path.extname(entryName);
      const stem = path.basename(entryName, ext);
      entryName = `${stem}-${count}${ext}`;
    }
    usedNames.set(record.originalName, count + 1);

    archive.file(filePath, { name: entryName });
  }

  archive.finalize();
});

// Delete an entire room
app.delete('/api/rooms/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!rooms.has(code)) return res.status(404).json({ error: 'Room not found' });

  broadcast(code, { type: 'room_expired', code });
  try {
    fs.rmSync(path.join(UPLOADS_DIR, code), { recursive: true, force: true });
  } catch {}
  rooms.delete(code);
  roomSockets.delete(code);
  persistRooms();

  res.json({ ok: true });
});

// Static assets & SPA fallback for /drop/:code and /trip/:code
app.use(express.static(PUBLIC_DIR));

app.get(['/drop/:code', '/trip/:code', '/'], (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.use((req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

server.listen(PORT, '0.0.0.0', () => {
  const lan = getLanAddresses();
  const lanUrl = lan.length > 0 ? `http://${lan[0].address}:${PORT}` : `http://localhost:${PORT}`;
  console.log(`\n  Passframe is live:`);
  console.log(`  - Local:   http://localhost:${PORT}`);
  console.log(`  - Network: ${lanUrl}  (scan QR from any phone on same Wi-Fi)\n`);
});
