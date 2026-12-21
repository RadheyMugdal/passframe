const path = require('path');
const { Readable } = require('stream');
const {
  ROOM_CODE_REGEX,
  UUID_REGEX,
  isTrustedMediaUrl,
  readRoomMeta,
  readRoom,
  getRequestPin,
  verifyRoomPin,
} = require('../../_lib/store');
const { LIMITS, checkRateLimit, checkPinLockout, recordPinFailure } = require('../../_lib/limits');

module.exports = async (req, res) => {
  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid room code' });
  }
  if (!(await checkRateLimit(req, res, 'zip_download', LIMITS.ZIP_PER_10_MIN, 600000))) {
    return;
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

    const { ZipArchive } = await import('archiver');
    const room = await readRoom(code);
    if (!room || room.files.length === 0) {
      return res.status(404).json({ error: 'No files to download' });
    }

    // Optional subset selection (?ids=uuid1,uuid2)
    const rawIds = req.query.ids ? String(req.query.ids).split(',') : null;
    let selectedFiles = room.files;
    if (rawIds && rawIds.length > 0) {
      const idSet = new Set(rawIds.map((s) => s.trim()).filter((id) => UUID_REGEX.test(id)));
      if (idSet.size > 0) {
        selectedFiles = room.files.filter((f) => idSet.has(f.id));
      }
    }
    if (selectedFiles.length === 0) {
      return res.status(404).json({ error: 'No matching files selected' });
    }

    const safeTitle = room.title.replace(/[^a-zA-Z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || code;
    const suffix = selectedFiles.length < room.files.length ? `-selected-${selectedFiles.length}` : '';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="passframe-${safeTitle}${suffix}.zip"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const archive = new ZipArchive({ store: true });
    archive.on('error', (err) => {
      console.error('ZIP error:', err);
      if (!res.headersSent) res.status(500).end();
    });

    archive.pipe(res);

    const usedNames = new Map();
    for (const record of selectedFiles) {
      if (!record.url || !isTrustedMediaUrl(record.url)) continue;
      const upstream = await fetch(record.url);
      if (!upstream.ok || !upstream.body) continue;

      let entryName = record.originalName;
      const count = usedNames.get(entryName) || 0;
      if (count > 0) {
        const ext = path.extname(entryName);
        const stem = path.basename(entryName, ext);
        entryName = `${stem}-${count}${ext}`;
      }
      usedNames.set(record.originalName, count + 1);

      const nodeStream = Readable.fromWeb(upstream.body);
      archive.append(nodeStream, { name: entryName });
    }

    await archive.finalize();
  } catch (err) {
    console.error('ZIP route error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'ZIP generation failed' });
  }
};
