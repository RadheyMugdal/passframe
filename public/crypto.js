// Zero-knowledge AES-256-GCM encryption + client-side QR & ZIP helpers.
// Encryption keys live strictly in the URL #hash fragment, which browsers NEVER send to servers.
window.PassframeCrypto = (() => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function bytesToBase64Url(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function base64UrlToBytes(str) {
    const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function generateRoomKey() {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    return bytesToBase64Url(raw);
  }

  async function importRoomKey(keyB64Url) {
    const raw = base64UrlToBytes(keyB64Url);
    if (raw.length !== 32) throw new Error('Invalid encryption key length');
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  function readKeyFromHash() {
    const hash = window.location.hash || '';
    const match = hash.match(/k=([A-Za-z0-9_-]{43})/);
    return match ? match[1] : '';
  }

  function setKeyInHash(keyB64Url) {
    if (!keyB64Url) return;
    if (window.location.hash !== `#k=${keyB64Url}`) {
      window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}#k=${keyB64Url}`);
    }
  }

  // Encrypt raw ArrayBuffer/Uint8Array -> [12-byte IV][ciphertext + GCM tag]
  async function encryptBytes(cryptoKey, plainBuffer) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, plainBuffer);
    const out = new Uint8Array(12 + cipherBuf.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(cipherBuf), 12);
    return out;
  }

  async function decryptBytes(cryptoKey, packedBuffer) {
    const bytes = packedBuffer instanceof Uint8Array ? packedBuffer : new Uint8Array(packedBuffer);
    if (bytes.length < 28) throw new Error('Encrypted payload is too short');
    const iv = bytes.subarray(0, 12);
    const cipher = bytes.subarray(12);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, cipher);
    return new Uint8Array(plainBuf);
  }

  async function encryptText(cryptoKey, text) {
    const packed = await encryptBytes(cryptoKey, enc.encode(String(text)));
    return `pf1:${bytesToBase64Url(packed)}`;
  }

  async function decryptText(cryptoKey, token) {
    if (!String(token || '').startsWith('pf1:')) return String(token || '');
    const packed = base64UrlToBytes(token.slice(4));
    const plain = await decryptBytes(cryptoKey, packed);
    return dec.decode(plain);
  }

  async function encryptJson(cryptoKey, obj) {
    return encryptText(cryptoKey, JSON.stringify(obj));
  }

  async function decryptJson(cryptoKey, token) {
    const str = await decryptText(cryptoKey, token);
    return JSON.parse(str);
  }

  // Client-side QR rendering so #k=... NEVER leaves the browser!
  let qrModPromise = null;
  async function makeQrDataUrl(text) {
    if (!qrModPromise) qrModPromise = import('https://esm.sh/qrcode@1.5.4');
    const QRCode = (await qrModPromise).default || (await qrModPromise);
    return QRCode.toDataURL(text, {
      margin: 1,
      width: 320,
      color: { dark: '#141413', light: '#FFFDF8' },
      errorCorrectionLevel: 'M',
    });
  }

  // Client-side ZIP assembly for E2EE files (server never sees decrypted bytes)
  let fflatePromise = null;
  async function buildZipBlob(entries) {
    if (!fflatePromise) fflatePromise = import('https://esm.sh/fflate@0.8.2');
    const { zipSync } = await fflatePromise;
    const filesObj = {};
    const used = new Map();
    for (const entry of entries) {
      let name = String(entry.name || 'file');
      const count = used.get(name) || 0;
      if (count > 0) {
        const dot = name.lastIndexOf('.');
        name = dot > 0 ? `${name.slice(0, dot)}-${count}${name.slice(dot)}` : `${name}-${count}`;
      }
      used.set(entry.name, count + 1);
      filesObj[name] = [entry.bytes, { level: 0 }]; // store uncompressed for speed & original quality
    }
    const zipped = zipSync(filesObj);
    return new Blob([zipped], { type: 'application/zip' });
  }

  function generateCode(len = 6) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const rand = crypto.getRandomValues(new Uint8Array(len));
    let out = '';
    for (let i = 0; i < len; i++) out += chars[rand[i] % chars.length];
    return out;
  }

  return {
    generateRoomKey,
    importRoomKey,
    readKeyFromHash,
    setKeyInHash,
    encryptBytes,
    decryptBytes,
    encryptText,
    decryptText,
    encryptJson,
    decryptJson,
    makeQrDataUrl,
    buildZipBlob,
    generateCode,
  };
})();
