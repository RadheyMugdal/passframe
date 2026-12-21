const { ROOM_CODE_REGEX, readRoom, deleteRoom, getBaseUrl } = require('../_lib/store');

module.exports = async (req, res) => {
  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'DELETE') {
    const ok = await deleteRoom(code);
    if (!ok) return res.status(404).json({ error: 'Room not found' });
    return res.status(200).json({ ok: true });
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const room = await readRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'This link has expired or does not exist.' });
    }
    const baseUrl = getBaseUrl(req);
    const sharePath = room.mode === 'drop' ? `/drop/${code}` : `/trip/${code}`;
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
