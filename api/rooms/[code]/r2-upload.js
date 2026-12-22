const path = require('path');
const {
  ROOM_CODE_REGEX,
  isR2Enabled,
  readRoomMeta,
  readRoom,
  sanitizeFilename,
  createPresignedUploadUrl,
  getRequestPin,
  verifyRoomPin,
} = require('../../_lib/store');
const {
  LIMITS,
  checkRateLimit,
  checkPinLockout,
  recordPinFailure,
  isAllowedMediaType,
  isAllowedEncryptedUpload,
} = require('../../_lib/limits');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!isR2Enabled()) {
    return res.status(400).json({ error: 'Cloudflare R2 is not configured yet' });
  }
  if (!(await checkRateLimit(req, res, 'upload_sign', LIMITS.UPLOAD_PER_10_MIN, 10 * 60 * 1000))) {
    return;
  }

  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code' });
  }

  try {
    const meta = await readRoomMeta(code);
    if (!meta) {
      return res.status(404).json({ error: 'This link has expired or does not exist.' });
    }
    const pin = getRequestPin(req);
    if (meta.pinHash && pin && !(await checkPinLockout(req, res, code))) {
      return;
    }
    if (!verifyRoomPin(meta, pin)) {
      if (meta.pinHash && pin) await recordPinFailure(req, code);
      return res.status(401).json({ error: 'PIN required.' });
    }

    const room = await readRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'This link has expired or does not exist.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const rawName = sanitizeFilename(body.filename || 'frame');
    const ext = path.extname(rawName).toLowerCase();
    const contentType = String(body.contentType || 'application/octet-stream');
    const fileSize = Number(body.size);
    const isEncrypted = body.encrypted === true;

    const allowed = isEncrypted
      ? isAllowedEncryptedUpload(contentType, ext)
      : isAllowedMediaType(contentType, ext);
    if (!allowed) {
      return res.status(415).json({ error: 'File type not allowed. Supported: photos, videos, PDF, docs, audio.' });
    }
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      return res.status(400).json({ error: 'Valid positive file size is required.' });
    }
    if (fileSize > LIMITS.MAX_FILE_BYTES) {
      return res.status(413).json({
        error: `File exceeds the ${Math.round(LIMITS.MAX_FILE_BYTES / (1024 * 1024))} MB per-file limit.`,
      });
    }
    if (room.fileCount >= LIMITS.MAX_ROOM_FILES) {
      return res.status(413).json({
        error: `This room reached the maximum of ${LIMITS.MAX_ROOM_FILES} files.`,
      });
    }
    if (room.totalBytes + fileSize > LIMITS.MAX_ROOM_BYTES) {
      return res.status(413).json({
        error: `This room reached its ${Math.round(LIMITS.MAX_ROOM_BYTES / (1024 * 1024))} MB storage limit.`,
      });
    }

    const safeName =
      rawName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'frame';
    const prefix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const key = `rooms/${code}/media/${prefix}-${safeName}`;

    const signed = await createPresignedUploadUrl(key, contentType, fileSize);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(signed);
  } catch (err) {
    console.error('R2 presign error:', err);
    res.status(500).json({ error: err.message || 'Could not authorize R2 upload' });
  }
};
