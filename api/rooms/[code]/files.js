const crypto = require('crypto');
const path = require('path');
const {
  ROOM_CODE_REGEX,
  readRoom,
  saveFileMeta,
  sanitizeFilename,
  inferKind,
} = require('../../_lib/store');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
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

    const uploader = String(body.uploader || 'Guest').trim().slice(0, 32) || 'Guest';
    const created = [];

    for (const item of items) {
      const originalName = sanitizeFilename(item.originalName);
      const ext = path.extname(originalName).toLowerCase();
      const mimeType = String(item.mimeType || 'application/octet-stream');
      const blobUrl = String(item.blobUrl || '');
      if (!blobUrl.startsWith('https://')) continue;

      const id = crypto.randomUUID();
      const record = {
        id,
        originalName,
        mimeType,
        kind: inferKind(mimeType, ext),
        size: Number(item.size) || 0,
        width: Number(item.width) || null,
        height: Number(item.height) || null,
        uploader,
        uploadedAt: Date.now(),
        blobUrl,
        url: blobUrl,
        downloadUrl: item.downloadUrl || `${blobUrl}${blobUrl.includes('?') ? '&' : '?'}download=1`,
      };
      await saveFileMeta(code, record);
      created.push(record);
    }

    const updatedRoom = await readRoom(code);
    res.status(201).json({ files: created, room: updatedRoom });
  } catch (err) {
    console.error('Save file meta error:', err);
    res.status(500).json({ error: err.message || 'Could not save uploaded file metadata' });
  }
};
