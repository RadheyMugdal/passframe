const { createRoom, getBaseUrl } = require('../_lib/store');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const room = await createRoom({
      mode: body.mode,
      title: body.title,
      expiry: body.expiry,
    });
    const baseUrl = getBaseUrl(req);
    const sharePath = room.mode === 'drop' ? `/drop/${room.code}` : `/trip/${room.code}`;
    res.status(201).json({
      room,
      sharePath,
      shareUrl: `${baseUrl}${sharePath}`,
    });
  } catch (err) {
    console.error('Create room error:', err);
    res.status(500).json({ error: err.message || 'Could not create room' });
  }
};
