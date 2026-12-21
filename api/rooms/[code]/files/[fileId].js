const {
  ROOM_CODE_REGEX,
  UUID_REGEX,
  readRoomMeta,
  deleteFileById,
  getRequestPin,
  verifyRoomPin,
} = require('../../../_lib/store');
const { checkPinLockout, recordPinFailure } = require('../../../_lib/limits');

module.exports = async (req, res) => {
  if (req.method !== 'DELETE') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const code = String(req.query.code || '').toUpperCase();
  const fileId = String(req.query.fileId || '');

  if (!ROOM_CODE_REGEX.test(code) || !UUID_REGEX.test(fileId)) {
    return res.status(400).json({ error: 'Invalid request' });
  }

  try {
    const meta = await readRoomMeta(code);
    if (!meta) return res.status(404).json({ error: 'Room not found' });
    const pin = getRequestPin(req);
    if (meta.pinHash && pin && !(await checkPinLockout(req, res, code))) {
      return;
    }
    if (!verifyRoomPin(meta, pin)) {
      if (meta.pinHash && pin) await recordPinFailure(req, code);
      return res.status(401).json({ error: 'PIN required.' });
    }

    const ok = await deleteFileById(code, fileId);
    if (!ok) return res.status(404).json({ error: 'File not found' });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ok: true, fileId });
  } catch (err) {
    console.error('Delete file error:', err);
    res.status(500).json({ error: err.message || 'Delete failed' });
  }
};
