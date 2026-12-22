const { ROOM_CODE_REGEX } = require('../_lib/store');
const { LIMITS, isRedisEnabled, upstashPipeline, checkRateLimit } = require('../_lib/limits');

const SIGNAL_TTL_SEC = 180; // 3 minutes ephemeral handshake mailbox
const MAX_MESSAGES = 80;
const MAX_SIGNAL_BYTES = 16 * 1024;
const ALLOWED_TYPES = new Set(['ready', 'offer', 'answer', 'candidate', 'bye']);

/** @type {Map<string, { items: string[], expiresAt: number }>} */
const memQueues = new Map();

function memKey(code, role) {
  return `${code}:${role}`;
}

function getMemQueue(key) {
  const entry = memQueues.get(key);
  if (!entry || Date.now() > entry.expiresAt) {
    memQueues.delete(key);
    return [];
  }
  return entry.items;
}

module.exports = async (req, res) => {
  const code = String(req.query.code || '').toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return res.status(400).json({ error: 'Invalid beam code' });
  }

  if (!(await checkRateLimit(req, res, 'p2p_signal', LIMITS.P2P_SIGNAL_PER_MIN, 60 * 1000))) {
    return;
  }

  res.setHeader('Cache-Control', 'no-store');

  const role = String(req.query.role || '').toLowerCase();
  if (role !== 'host' && role !== 'peer') {
    return res.status(400).json({ error: 'Role must be host or peer' });
  }

  try {
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
      const type = String(body.type || '');
      if (!ALLOWED_TYPES.has(type)) {
        return res.status(400).json({ error: 'Invalid signal type' });
      }
      const raw = JSON.stringify({
        type,
        payload: body.payload ?? null,
        from: role,
        ts: Date.now(),
      });
      if (raw.length > MAX_SIGNAL_BYTES) {
        return res.status(413).json({ error: 'Signal payload too large' });
      }

      // Write into the OTHER party's inbox
      const targetRole = role === 'host' ? 'peer' : 'host';
      const redisKey = `pf:p2p:${code}:${targetRole}`;

      if (isRedisEnabled()) {
        const pipe = await upstashPipeline([
          ['RPUSH', redisKey, raw],
          ['LTRIM', redisKey, String(-MAX_MESSAGES), '-1'],
          ['EXPIRE', redisKey, String(SIGNAL_TTL_SEC)],
        ]);
        if (pipe) {
          return res.status(200).json({ ok: true, backend: 'upstash' });
        }
      }

      const k = memKey(code, targetRole);
      const items = getMemQueue(k);
      items.push(raw);
      if (items.length > MAX_MESSAGES) items.splice(0, items.length - MAX_MESSAGES);
      memQueues.set(k, { items, expiresAt: Date.now() + SIGNAL_TTL_SEC * 1000 });
      return res.status(200).json({ ok: true, backend: 'memory' });
    }

    if (req.method === 'GET') {
      const after = Math.max(0, Number.parseInt(String(req.query.after || '0'), 10) || 0);
      const redisKey = `pf:p2p:${code}:${role}`;

      if (isRedisEnabled()) {
        const pipe = await upstashPipeline([['LRANGE', redisKey, String(after), '-1']]);
        if (Array.isArray(pipe) && Array.isArray(pipe[0]?.result)) {
          const messages = pipe[0].result
            .map((s) => {
              try {
                return JSON.parse(s);
              } catch {
                return null;
              }
            })
            .filter(Boolean);
          return res.status(200).json({
            messages,
            nextIndex: after + pipe[0].result.length,
            backend: 'upstash',
          });
        }
      }

      const items = getMemQueue(memKey(code, role));
      const slice = items.slice(after);
      const messages = slice
        .map((s) => {
          try {
            return JSON.parse(s);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      return res.status(200).json({
        messages,
        nextIndex: after + slice.length,
        backend: 'memory',
      });
    }

    if (req.method === 'DELETE') {
      if (isRedisEnabled()) {
        await upstashPipeline([
          ['DEL', `pf:p2p:${code}:host`],
          ['DEL', `pf:p2p:${code}:peer`],
        ]);
      }
      memQueues.delete(memKey(code, 'host'));
      memQueues.delete(memKey(code, 'peer'));
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('P2P signal error:', err);
    return res.status(500).json({ error: 'Signaling error' });
  }
};
