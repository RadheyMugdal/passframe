const QRCode = require('qrcode');
const { getBaseUrl } = require('./_lib/store');

module.exports = async (req, res) => {
  const text = String(req.query.text || '').trim();
  if (!text || text.length > 500) {
    return res.status(400).send('Invalid QR text');
  }

  // Only generate QR codes for our own app URLs (prevents open QR phishing proxy abuse)
  try {
    const parsed = new URL(text);
    const allowedOrigin = new URL(getBaseUrl(req)).origin;
    if (parsed.origin !== allowedOrigin || !/^\/(drop|trip|beam)\/[A-Z2-9]{6}\/?$/i.test(parsed.pathname)) {
      return res.status(403).send('Forbidden QR target');
    }
  } catch {
    return res.status(400).send('Invalid QR URL');
  }

  try {
    const svg = await QRCode.toString(text, {
      type: 'svg',
      margin: 1,
      width: 320,
      color: {
        dark: '#141413',
        light: '#FFFDF8',
      },
      errorCorrectionLevel: 'M',
    });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(svg);
  } catch {
    res.status(500).send('QR generation failed');
  }
};
