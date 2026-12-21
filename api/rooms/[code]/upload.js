const { handleUpload } = require('@vercel/blob/client');
const {
  ROOM_CODE_REGEX,
  readRoomMeta,
  readRoom,
  getRequestPin,
  verifyRoomPin,
} = require('../../_lib/store');
const { LIMITS, checkRateLimit, checkPinLockout, recordPinFailure } = require('../../_lib/limits');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!(await checkRateLimit(req, res, 'upload_sign', LIMITS.UPLOAD_PER_10_MIN, 10 * 60 * 1000))) {
    return;
  }

  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code' });
  }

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

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

  try {
    const jsonResponse = await handleUpload({
      body,
      request: req,
      onBeforeGenerateToken: async (pathname) => {
        if (!pathname.startsWith(`rooms/${code}/media/`)) {
          throw new Error('Invalid upload destination');
        }
        const room = await readRoom(code);
        if (!room) throw new Error('This link has expired or does not exist.');
        if (room.fileCount >= LIMITS.MAX_ROOM_FILES) {
          throw new Error(`This room reached the maximum of ${LIMITS.MAX_ROOM_FILES} files.`);
        }
        if (room.totalBytes >= LIMITS.MAX_ROOM_BYTES) {
          throw new Error(
            `This room reached its ${Math.round(LIMITS.MAX_ROOM_BYTES / (1024 * 1024))} MB storage limit.`
          );
        }
        return {
          addRandomSuffix: true,
          allowOverwrite: false,
          maximumSizeInBytes: LIMITS.MAX_FILE_BYTES,
          allowedContentTypes: ['image/*', 'video/*', 'application/pdf', 'text/plain', 'audio/*'],
          tokenPayload: JSON.stringify({ code }),
        };
      },
      onUploadCompleted: async () => {},
    });
    res.status(200).json(jsonResponse);
  } catch (err) {
    console.error('Upload token error:', err);
    res.status(400).json({ error: err.message || 'Could not authorize upload' });
  }
};
