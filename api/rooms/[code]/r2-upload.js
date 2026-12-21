const {
  ROOM_CODE_REGEX,
  isR2Enabled,
  roomExists,
  sanitizeFilename,
  createPresignedUploadUrl,
} = require('../../_lib/store');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!isR2Enabled()) {
    return res.status(400).json({ error: 'Cloudflare R2 is not configured yet' });
  }

  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code' });
  }

  try {
    const exists = await roomExists(code);
    if (!exists) {
      return res.status(404).json({ error: 'This link has expired or does not exist.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const safeName = sanitizeFilename(body.filename || 'frame')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 120) || 'frame';
    const contentType = String(body.contentType || 'application/octet-stream');
    const prefix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const key = `rooms/${code}/media/${prefix}-${safeName}`;

    const signed = await createPresignedUploadUrl(key, contentType);
    res.status(200).json(signed);
  } catch (err) {
    console.error('R2 presign error:', err);
    res.status(500).json({ error: err.message || 'Could not authorize R2 upload' });
  }
};
