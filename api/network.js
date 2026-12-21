const { getBaseUrl, getStorageProvider } = require('./_lib/store');
const { LIMITS, isRedisEnabled } = require('./_lib/limits');

module.exports = async (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    baseUrl,
    mode: 'cloud',
    storage: getStorageProvider(),
    rateLimit: isRedisEnabled() ? 'upstash' : 'memory',
    lanAddresses: [],
    limits: {
      maxFileBytes: LIMITS.MAX_FILE_BYTES,
      maxRoomBytes: LIMITS.MAX_ROOM_BYTES,
      maxRoomFiles: LIMITS.MAX_ROOM_FILES,
      maxBatchFiles: LIMITS.MAX_BATCH_FILES,
    },
  });
};
