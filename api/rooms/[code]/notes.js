const crypto = require('crypto');
const {
  ROOM_CODE_REGEX,
  readRoomMeta,
  readRoom,
  saveNote,
  getRequestPin,
  verifyRoomPin,
} = require('../../_lib/store');
const { LIMITS, checkRateLimit, checkPinLockout, recordPinFailure } = require('../../_lib/limits');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!(await checkRateLimit(req, res, 'note_create', LIMITS.NOTE_PER_10_MIN, 10 * 60 * 1000))) {
    return;
  }

  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code' });
  }

  try {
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

    const room = await readRoom(code);
    if (room.noteCount >= LIMITS.MAX_ROOM_NOTES) {
      return res.status(413).json({ error: `This room reached the limit of ${LIMITS.MAX_ROOM_NOTES} notes.` });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const text = String(body.text || '').trim().slice(0, LIMITS.MAX_NOTE_CHARS);
    if (!text) {
      return res.status(400).json({ error: 'Note text cannot be empty.' });
    }

    const isEncrypted = body.encrypted === true;
    const uploader = isEncrypted ? 'Encrypted' : String(body.uploader || 'Guest').trim().slice(0, 32) || 'Guest';
    const note = {
      id: crypto.randomUUID(),
      text,
      uploader,
      createdAt: Date.now(),
      encrypted: isEncrypted || undefined,
    };

    await saveNote(code, note);
    const updated = await readRoom(code);
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ note, room: updated });
  } catch (err) {
    console.error('Save note error:', err);
    res.status(500).json({ error: err.message || 'Could not save note' });
  }
};
