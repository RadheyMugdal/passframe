const {
  ROOM_CODE_REGEX,
  readRoomMeta,
  readRoom,
  deleteRoom,
  getBaseUrl,
  getRequestPin,
  verifyRoomPin,
} = require('../_lib/store');
const { checkPinLockout, recordPinFailure, clearPinFailures } = require('../_lib/limits');

module.exports = async (req, res) => {
  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  res.setHeader('Cache-Control', 'no-store');

  try {
    const meta = await readRoomMeta(code);
    if (!meta) {
      return res.status(404).json({ error: 'This link has expired or does not exist.' });
    }

    const pin = getRequestPin(req);
    if (meta.pinHash) {
      if (pin && !(await checkPinLockout(req, res, code))) {
        return;
      }
      if (!verifyRoomPin(meta, pin)) {
        if (pin) await recordPinFailure(req, code);
        return res.status(401).json({
          error: pin ? 'Incorrect 4-digit PIN.' : 'PIN required to open this roll.',
          pinRequired: true,
          code: meta.code,
          mode: meta.mode,
          title: meta.title,
          expiresAt: meta.expiresAt,
        });
      }
      if (pin) await clearPinFailures(req, code);
    }

    if (req.method === 'DELETE') {
      const ok = await deleteRoom(code);
      if (!ok) return res.status(404).json({ error: 'Room not found' });
      return res.status(200).json({ ok: true });
    }

    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const room = await readRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'This link has expired or does not exist.' });
    }
    const baseUrl = getBaseUrl(req);
    const sharePath = room.mode === 'trip' ? `/trip/${code}` : `/drop/${code}`;
    res.status(200).json({
      room,
      sharePath,
      shareUrl: `${baseUrl}${sharePath}`,
    });
  } catch (err) {
    console.error('Get room error:', err);
    res.status(500).json({ error: err.message || 'Failed to load room' });
  }
};
