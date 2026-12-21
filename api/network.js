const { getBaseUrl, getStorageProvider } = require('./_lib/store');

module.exports = async (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    baseUrl,
    mode: 'cloud',
    storage: getStorageProvider(),
    lanAddresses: [],
  });
};
