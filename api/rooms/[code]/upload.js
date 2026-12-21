const { handleUpload } = require('@vercel/blob/client');
const { ROOM_CODE_REGEX, roomExists } = require('../../_lib/store');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

  try {
    const jsonResponse = await handleUpload({
      body,
      request: req,
      onBeforeGenerateToken: async (pathname) => {
        if (!pathname.startsWith(`rooms/${code}/media/`)) {
          throw new Error('Invalid upload destination');
        }
        const exists = await roomExists(code);
        if (!exists) {
          throw new Error('This link has expired or does not exist.');
        }
        return {
          addRandomSuffix: true,
          allowOverwrite: false,
          maximumSizeInBytes: 250 * 1024 * 1024, // 250 MB per original file
          tokenPayload: JSON.stringify({ code }),
        };
      },
      onUploadCompleted: async () => {
        // Metadata is recorded explicitly by the client via POST /api/rooms/:code/files
        // so it works reliably in both preview and production without webhook delays.
      },
    });
    res.status(200).json(jsonResponse);
  } catch (err) {
    console.error('Upload token error:', err);
    res.status(400).json({ error: err.message || 'Could not authorize upload' });
  }
};
