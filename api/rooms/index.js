const { createRoom, getBaseUrl, PIN_REGEX } = require('../_lib/store');
const { LIMITS, checkRateLimit } = require('../_lib/limits');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!(await checkRateLimit(req, res, 'room_create', LIMITS.ROOM_CREATE_PER_HOUR, 60 * 60 * 1000))) {
    return;
  }
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const pin = body.pin ? String(body.pin).trim() : '';
    if (pin && !PIN_REGEX.test(pin)) {
      return res.status(400).json({ error: 'PIN must be exactly 4 digits.' });
    }
    const room = await createRoom({
      mode: body.mode,
      title: body.title,
      expiry: body.expiry,
      pin,
    });
    const baseUrl = getBaseUrl(req);
    const sharePath = room.mode === 'trip' ? `/trip/${room.code}` : `/drop/${room.code}`;
    res.setHeader('Cache-Control', 'no-store');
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
