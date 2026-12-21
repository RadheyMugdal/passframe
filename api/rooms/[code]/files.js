const crypto = require('crypto');
const path = require('path');
const {
  ROOM_CODE_REGEX,
  readRoom,
  saveFileMeta,
  sanitizeFilename,
  inferKind,
} = require('../../_lib/store');
const { LIMITS, checkRateLimit, isAllowedMediaType } = require('../../_lib/limits');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!checkRateLimit(req, res, 'upload_meta', LIMITS.UPLOAD_PER_10_MIN, 10 * 60 * 1000)) {
    return;
  }

  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code' });
  }

  try {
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
      const mimeType = String(item.mimeType || 'application/octet-stream');
      const size = Number(item.size) || 0;
      const blobUrl = String(item.blobUrl || '');

      if (!blobUrl.startsWith('https://')) continue;
      if (!isAllowedMediaType(mimeType, ext)) {
        return res.status(415).json({ error: 'Only photos and videos are allowed.' });
      }
      if (size > LIMITS.MAX_FILE_BYTES) {
        return res.status(413).json({
          error: `File exceeds ${Math.round(LIMITS.MAX_FILE_BYTES / (1024 * 1024))} MB limit.`,
        });
      }
      if (runningCount >= LIMITS.MAX_ROOM_FILES) {
        return res.status(413).json({
          error: `Room reached its ${LIMITS.MAX_ROOM_FILES}-file limit.`,
        });
      }
      if (runningBytes + size > LIMITS.MAX_ROOM_BYTES) {
        return res.status(413).json({
          error: `Room reached its ${Math.round(LIMITS.MAX_ROOM_BYTES / (1024 * 1024))} MB limit.`,
        });
      }

      const id = crypto.randomUUID();
      const record = {
        id,
        originalName,
        mimeType,
        kind: inferKind(mimeType, ext),
        size,
        width: Number(item.width) || null,
        height: Number(item.height) || null,
        uploader,
        uploadedAt: Date.now(),
        blobUrl,
        storageKey: item.storageKey || null,
        url: blobUrl,
        downloadUrl: item.downloadUrl || blobUrl,
      };
      await saveFileMeta(code, record);
      created.push(record);
      runningCount += 1;
      runningBytes += size;
    }

    const updatedRoom = await readRoom(code);
    res.status(201).json({ files: created, room: updatedRoom });
  } catch (err) {
    console.error('Save file meta error:', err);
    res.status(500).json({ error: err.message || 'Could not save uploaded file metadata' });
  }
};
