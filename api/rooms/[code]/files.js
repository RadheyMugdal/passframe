const crypto = require('crypto');
const path = require('path');
const {
  ROOM_CODE_REGEX,
  isR2Enabled,
  isTrustedMediaUrl,
  r2HeadObject,
  readRoomMeta,
  readRoom,
  saveFileMeta,
  sanitizeFilename,
  inferKind,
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
  if (!(await checkRateLimit(req, res, 'upload_meta', LIMITS.UPLOAD_PER_10_MIN, 10 * 60 * 1000))) {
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
    const items = Array.isArray(body.files) ? body.files : [];
    if (items.length === 0) {
      return res.status(400).json({ error: 'No files provided' });
    }
    if (items.length > LIMITS.MAX_BATCH_FILES) {
      return res.status(400).json({ error: `Max ${LIMITS.MAX_BATCH_FILES} files per upload.` });
    }

    const uploader = String(body.uploader || 'Guest').trim().slice(0, 32) || 'Guest';
    const created = [];
    let runningCount = room.fileCount;
    let runningBytes = room.totalBytes;

    for (const item of items) {
      const originalName = sanitizeFilename(item.originalName);
      const ext = path.extname(originalName).toLowerCase();
      const blobUrl = String(item.blobUrl || '');

      if (!isTrustedMediaUrl(blobUrl)) {
        return res.status(400).json({ error: 'Untrusted media URL rejected.' });
      }

      let verifiedSize = Number(item.size) || 0;
      let verifiedMime = String(item.mimeType || 'application/octet-stream');
      let storageKey = null;

      if (isR2Enabled()) {
        storageKey = String(item.storageKey || '');
        if (!storageKey.startsWith(`rooms/${code}/media/`)) {
          return res.status(400).json({ error: 'Invalid storage key for this room.' });
        }
        const head = await r2HeadObject(storageKey);
        if (!head) {
          return res.status(400).json({ error: 'Uploaded file was not found in storage.' });
        }
        verifiedSize = head.size;
        verifiedMime = head.contentType || verifiedMime;
      }

      const isEncrypted = item.encrypted === true;
      const allowed = isEncrypted
        ? isAllowedEncryptedUpload(verifiedMime, ext)
        : isAllowedMediaType(verifiedMime, ext);
      if (!allowed) {
        return res.status(415).json({ error: 'File type not allowed.' });
      }
      if (verifiedSize <= 0 || verifiedSize > LIMITS.MAX_FILE_BYTES) {
        return res.status(413).json({
          error: `File exceeds ${Math.round(LIMITS.MAX_FILE_BYTES / (1024 * 1024))} MB limit.`,
        });
      }
      if (runningCount >= LIMITS.MAX_ROOM_FILES) {
        return res.status(413).json({
          error: `Room reached its ${LIMITS.MAX_ROOM_FILES}-file limit.`,
        });
      }
      if (runningBytes + verifiedSize > LIMITS.MAX_ROOM_BYTES) {
        return res.status(413).json({
          error: `Room reached its ${Math.round(LIMITS.MAX_ROOM_BYTES / (1024 * 1024))} MB limit.`,
        });
      }

      const id = crypto.randomUUID();
      const encMeta = isEncrypted && typeof item.encMeta === 'string' ? item.encMeta.slice(0, 4096) : null;
      const record = {
        id,
        originalName: isEncrypted ? 'encrypted.enc' : originalName,
        mimeType: verifiedMime,
        kind: isEncrypted ? 'file' : inferKind(verifiedMime, ext),
        size: verifiedSize,
        width: isEncrypted ? null : Number(item.width) || null,
        height: isEncrypted ? null : Number(item.height) || null,
        uploader: isEncrypted ? 'Encrypted' : uploader,
        uploadedAt: Date.now(),
        blobUrl,
        storageKey,
        url: blobUrl,
        downloadUrl: isTrustedMediaUrl(item.downloadUrl) ? item.downloadUrl : blobUrl,
        encrypted: isEncrypted || undefined,
        encMeta: encMeta || undefined,
      };
      await saveFileMeta(code, record);
      created.push(record);
      runningCount += 1;
      runningBytes += verifiedSize;
    }

    const updatedRoom = await readRoom(code);
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ files: created, room: updatedRoom });
  } catch (err) {
    console.error('Save file meta error:', err);
    res.status(500).json({ error: err.message || 'Could not save uploaded file metadata' });
  }
};
