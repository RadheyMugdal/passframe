(() => {
  const appEl = document.getElementById('app');
  const fileInput = document.getElementById('global-file-input');
  const toastStack = document.getElementById('toast-stack');
  const selectionBar = document.getElementById('selection-bar');
  const selCountEl = document.getElementById('sel-count');

  const RECENT_KEY = 'passframe_recent_rooms';
  const NAME_KEY = 'passframe_display_name';
  const FAVS_PREFIX = 'passframe_favs_';
  const PIN_PREFIX = 'passframe_pin_';

  let state = {
    room: null,
    shareUrl: '',
    sharePath: '',
    filterContributor: 'all',
    filterKind: 'all',
    selectedIds: new Set(),
    favIds: new Set(),
    roomPin: '',
    roomKeyStr: '',
    roomKey: null,
    decryptedUrls: new Map(),
    decryptedMeta: new Map(),
    ws: null,
    pollTimer: null,
    expiryTimer: null,
    selectedExpiry: '24h',
    lightboxIndex: -1,
    filteredFiles: [],
    uploading: false,
    networkInfo: null,
    isSenderMode: false,
    senderSentItems: [],
  };

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatRemaining(expiresAt) {
    const diff = expiresAt - Date.now();
    if (diff <= 0) return 'Expired';
    const totalSec = Math.floor(diff / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    if (days > 0) return `${days}d ${hours}h left`;
    if (hours > 0) return `${hours}h ${mins}m left`;
    return `${Math.max(1, mins)}m left`;
  }

  function getExt(name) {
    const parts = String(name || '').split('.');
    return parts.length > 1 ? parts.pop().toUpperCase().slice(0, 5) : 'FILE';
  }

  function getSavedName() { return localStorage.getItem(NAME_KEY) || ''; }
  function saveName(name) { const clean = String(name || '').trim().slice(0, 32); if (clean) localStorage.setItem(NAME_KEY, clean); }

  function loadFavs(code) {
    try {
      const arr = JSON.parse(localStorage.getItem(`${FAVS_PREFIX}${code}`) || '[]');
      state.favIds = new Set(Array.isArray(arr) ? arr : []);
    } catch {
      state.favIds = new Set();
    }
  }
  function saveFavs(code) {
    try { localStorage.setItem(`${FAVS_PREFIX}${code}`, JSON.stringify(Array.from(state.favIds))); } catch {}
  }

  function getSavedPin(code) { return sessionStorage.getItem(`${PIN_PREFIX}${code}`) || ''; }
  function savePin(code, pin) {
    if (pin) sessionStorage.setItem(`${PIN_PREFIX}${code}`, pin);
    else sessionStorage.removeItem(`${PIN_PREFIX}${code}`);
  }
  function pinHeaders(extra = {}) {
    const h = { ...extra };
    if (state.roomPin) h['X-Room-Pin'] = state.roomPin;
    return h;
  }
  function zipUrl(ids = null) {
    if (!state.room) return '#';
    const params = new URLSearchParams();
    if (state.roomPin) params.set('pin', state.roomPin);
    if (ids && ids.length > 0) params.set('ids', ids.join(','));
    const q = params.toString();
    return `/api/rooms/${state.room.code}/zip${q ? `?${q}` : ''}`;
  }

  function getRecentRooms() {
    try { const l = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(l) ? l.slice(0, 6) : []; } catch { return []; }
  }
  function saveRecentRoom(room, keyStr = '') {
    const ex = getRecentRooms().filter((r) => r.code !== room.code);
    ex.unshift({ code: room.code, mode: room.mode, title: room.title, keyStr: keyStr || state.roomKeyStr || '', savedAt: Date.now() });
    localStorage.setItem(RECENT_KEY, JSON.stringify(ex.slice(0, 6)));
  }
  function removeRecentRoom(code) {
    const ex = getRecentRooms().filter((r) => r.code !== code);
    localStorage.setItem(RECENT_KEY, JSON.stringify(ex));
  }

  function showToast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    toastStack.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.25s ease'; setTimeout(() => el.remove(), 260); }, 3200);
  }

  async function copyText(text, successMsg = 'Copied!') {
    try { await navigator.clipboard.writeText(text); showToast(successMsg, 'success'); } catch {
      const t = document.createElement('input'); t.value = text; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); showToast(successMsg, 'success');
    }
  }

  function readImageDimensions(file) {
    return new Promise((resolve) => {
      if (!file.type || !file.type.startsWith('image/')) return resolve({ w: 0, h: 0 });
      let done = false;
      const url = URL.createObjectURL(file);
      const timer = setTimeout(() => finish({ w: 0, h: 0 }), 2000);
      const finish = (val) => { if (done) return; done = true; clearTimeout(timer); try { URL.revokeObjectURL(url); } catch {} resolve(val); };
      const img = new Image();
      img.onload = () => finish({ w: img.naturalWidth || 0, h: img.naturalHeight || 0 });
      img.onerror = () => finish({ w: 0, h: 0 });
      img.src = url;
    });
  }

  function updateSelectionBar() {
    const count = state.selectedIds.size;
    if (count > 0 && state.room && !state.isSenderMode) {
      selectionBar.hidden = false;
      selCountEl.textContent = `${count} selected`;
    } else {
      selectionBar.hidden = true;
    }
  }

  document.getElementById('sel-clear-btn').addEventListener('click', () => {
    state.selectedIds.clear();
    updateSelectionBar();
    renderRoomContent();
  });
  document.getElementById('sel-download-btn').addEventListener('click', () => {
    const ids = Array.from(state.selectedIds);
    if (!ids.length) return;
    downloadZipFiles(ids);
  });

  function clearDecryptedCache() {
    for (const u of state.decryptedUrls.values()) {
      try { URL.revokeObjectURL(u); } catch {}
    }
    state.decryptedUrls.clear();
    state.decryptedMeta.clear();
  }

  async function hydrateEncryptedRoom(room) {
    if (!state.roomKey || !room) return;
    for (const f of room.files || []) {
      if (f.encrypted && f.encMeta && !state.decryptedMeta.has(f.id)) {
        try {
          const meta = await window.PassframeCrypto.decryptJson(state.roomKey, f.encMeta);
          state.decryptedMeta.set(f.id, meta);
        } catch {}
      }
      const meta = state.decryptedMeta.get(f.id);
      if (meta) {
        f.originalName = meta.originalName || 'file';
        f.mimeType = meta.mimeType || 'application/octet-stream';
        f.kind = meta.kind || 'file';
        f.width = meta.width || null;
        f.height = meta.height || null;
        f.uploader = meta.uploader || 'Guest';
      }
      if (f.encrypted && !state.decryptedUrls.has(f.id)) {
        try {
          const resp = await fetch(f.blobUrl || f.url);
          if (resp.ok) {
            const cipherBuf = await resp.arrayBuffer();
            const plainBytes = await window.PassframeCrypto.decryptBytes(state.roomKey, cipherBuf);
            const blob = new Blob([plainBytes], { type: f.mimeType || 'application/octet-stream' });
            const objUrl = URL.createObjectURL(blob);
            state.decryptedUrls.set(f.id, objUrl);
          }
        } catch (err) {
          console.error('Decrypt failed for file:', f.id, err);
        }
      }
      const decUrl = state.decryptedUrls.get(f.id);
      if (decUrl) {
        f.url = decUrl;
        f.downloadUrl = decUrl;
      }
    }
    for (const n of room.notes || []) {
      if (n.encrypted && String(n.text || '').startsWith('pf1:')) {
        try {
          const payload = await window.PassframeCrypto.decryptJson(state.roomKey, n.text);
          n.text = payload.text || '';
          n.uploader = payload.uploader || 'Guest';
        } catch {
          n.text = '[Unable to decrypt — check link key]';
        }
      }
    }
  }

  async function downloadZipFiles(ids = null) {
    if (!state.room) return;
    if (!state.roomKey || !(state.room.files || []).some((f) => f.encrypted)) {
      window.location.href = zipUrl(ids);
      showToast(ids ? `Downloading ${ids.length} selected files as ZIP…` : 'Downloading ZIP…', 'success');
      return;
    }
    const target = ids ? state.room.files.filter((f) => ids.includes(f.id)) : state.room.files;
    if (!target.length) return;
    showToast(`Decrypting & zipping ${target.length} files…`, 'info');
    try {
      const entries = [];
      for (const f of target) {
        const resp = await fetch(f.blobUrl || f.url);
        if (!resp.ok) continue;
        const buf = await resp.arrayBuffer();
        const bytes = f.encrypted ? await window.PassframeCrypto.decryptBytes(state.roomKey, buf) : new Uint8Array(buf);
        entries.push({ name: f.originalName || 'file', bytes });
      }
      const zipBlob = await window.PassframeCrypto.buildZipBlob(entries);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(zipBlob);
      const safeTitle = state.room.title.replace(/[^a-zA-Z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || state.room.code;
      a.download = `passframe-${safeTitle}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      showToast(`Downloaded ${entries.length} decrypted files!`, 'success');
    } catch (err) {
      showToast(err.message || 'ZIP failed', 'error');
    }
  }

  async function loadNetworkInfo() {
    try {
      const res = await fetch('/api/network');
      if (!res.ok) return;
      state.networkInfo = await res.json();
    } catch {}
  }

  function closeSocket() {
    if (state.ws) { try { state.ws.close(); } catch {} state.ws = null; }
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.expiryTimer) { clearInterval(state.expiryTimer); state.expiryTimer = null; }
  }

  function connectSocket(code) {
    closeSocket();
    state.expiryTimer = setInterval(() => {
      const el = document.getElementById('expiry-label');
      if (el && state.room) el.textContent = formatRemaining(state.room.expiresAt);
    }, 30000);

    if (state.networkInfo?.mode === 'cloud') {
      const liveEl = document.getElementById('live-count-label');
      if (liveEl) liveEl.textContent = 'Live sync on';
      state.pollTimer = setInterval(async () => {
        if (document.hidden || !state.room || state.room.code !== code || state.uploading) return;
        try {
          const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, {
            cache: 'no-store',
            headers: pinHeaders(),
          });
          if (res.status === 404) {
            showToast('This Passframe link was deleted or expired.', 'error');
            removeRecentRoom(code);
            navigate('/');
            return;
          }
          if (!res.ok) return;
          const data = await res.json();
          const prevIds = new Set((state.room.files || []).map((f) => f.id));
          const added = (data.room.files || []).filter((f) => !prevIds.has(f.id));
          const notesChanged = (data.room.notes || []).length !== (state.room.notes || []).length;
          if (added.length > 0 || data.room.files.length !== state.room.files.length || notesChanged) {
            await hydrateEncryptedRoom(data.room);
            state.room = data.room;
            if (!state.isSenderMode) {
              renderRoomContent();
              renderNotesList();
              if (added.length > 0) {
                showToast(
                  added.length === 1
                    ? `New file from ${added[0].uploader}`
                    : `${added.length} new files arrived`,
                  'success'
                );
              }
            }
          }
        } catch {}
      }, 3000);
      return;
    }

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?room=${encodeURIComponent(code)}`);
    state.ws = ws;
    ws.onmessage = (event) => {
      let msg; try { msg = JSON.parse(event.data); } catch { return; }
      if (!state.room || state.room.code !== code) return;
      if (msg.type === 'connected' || msg.type === 'presence') {
        state.room.liveCount = msg.liveCount;
        const l = document.getElementById('live-count-label');
        if (l) l.textContent = `${msg.liveCount} connected`;
      } else if (msg.type === 'file_added' && !state.room.files.some((f) => f.id === msg.file.id)) {
        state.room.files.unshift(msg.file);
        state.room.fileCount = msg.fileCount;
        state.room.totalBytes = msg.totalBytes;
        state.room.contributors = msg.contributors;
        if (!state.isSenderMode) { renderRoomContent(); showToast(`New file from ${msg.file.uploader}`, 'success'); }
      } else if (msg.type === 'file_deleted') {
        state.room.files = state.room.files.filter((f) => f.id !== msg.fileId);
        state.room.fileCount = msg.fileCount;
        state.room.totalBytes = msg.totalBytes;
        state.room.contributors = msg.contributors;
        if (!state.isSenderMode) renderRoomContent();
      } else if (msg.type === 'room_expired') {
        showToast('This Passframe link has expired.', 'error');
        navigate('/');
      }
    };
  }

  function navigate(path) { window.history.pushState({}, '', path); route(); }

  async function route() {
    closeSocket();
    window.PassframeP2P?.stop();
    clearDecryptedCache();
    state.room = null;
    state.selectedIds.clear();
    updateSelectionBar();
    state.filterContributor = 'all';
    state.filterKind = 'all';
    state.isSenderMode = false;
    state.senderSentItems = [];

    const pathname = window.location.pathname;
    const params = new URLSearchParams(window.location.search);
    const beamMatch = pathname.match(/^\/beam\/([A-Za-z0-9]{6})\/?$/);
    const dropMatch = pathname.match(/^\/drop\/([A-Za-z0-9]{6})\/?$/);
    const tripMatch = pathname.match(/^\/trip\/([A-Za-z0-9]{6})\/?$/);

    if (beamMatch) {
      const code = beamMatch[1].toUpperCase();
      const isPeer = params.get('peer') === '1';
      await window.PassframeP2P.mount(appEl, code, isPeer, {
        onFallback: createQuickDrop,
        showToast,
        copyText,
      });
      return;
    }

    state.roomKeyStr = window.PassframeCrypto.readKeyFromHash();
    state.roomKey = null;
    if (state.roomKeyStr) {
      try { state.roomKey = await window.PassframeCrypto.importRoomKey(state.roomKeyStr); } catch { state.roomKeyStr = ''; }
    }

    if (dropMatch) {
      const code = dropMatch[1].toUpperCase();
      state.isSenderMode = params.get('sender') === '1';
      state.roomPin = getSavedPin(code);
      loadFavs(code);
      await loadAndRenderRoom(code);
      return;
    }
    if (tripMatch) {
      const code = tripMatch[1].toUpperCase();
      state.roomPin = getSavedPin(code);
      loadFavs(code);
      await loadAndRenderRoom(code);
      return;
    }
    state.roomPin = '';
    state.roomKeyStr = '';
    state.roomKey = null;
    renderHome();
  }

  window.addEventListener('popstate', route);
  document.getElementById('brand-link').addEventListener('click', (e) => { e.preventDefault(); navigate('/'); });

  function renderHome() {
    const recents = getRecentRooms();
    const recentHtml = recents.length
      ? `<section class="recent-section fade-up delay-3">
          <p class="section-label">Your Recent Rolls</p>
          <div class="recent-grid">
            ${recents
              .map(
                (r) => {
                  const href = `/${r.mode === 'trip' ? 'trip' : 'drop'}/${r.code}${r.keyStr ? `#k=${r.keyStr}` : ''}`;
                  return `<a class="recent-card" href="${href}" data-nav="${href}">
                    <div><strong>${escapeHtml(r.title)}</strong><span>${r.mode === 'trip' ? 'TRIP ROLL' : 'QUICK DROP'} · ${r.code}${r.keyStr ? ' · E2EE' : ''}</span></div>
                    <span style="font-size:1.1rem">→</span>
                  </a>`;
                }
              )
              .join('')}
          </div>
        </section>`
      : '';

    appEl.innerHTML = `
      <section class="hero fade-up">
        <div>
          <p class="eyebrow">End-to-End Encrypted · No App · No Number Needed</p>
          <h1 class="hero-title">Share full-quality photos across any phone — <em>no app, no number.</em></h1>
          <p class="hero-copy">
            One scannable QR code replaces AirDrop limits and awkward WhatsApp number swaps. Every photo, video, PDF, and note is end-to-end encrypted right in your browser before it leaves your device.
          </p>
        </div>
        <div class="hero-stats">
          <div class="stat-item"><strong>100%</strong><span>Original quality &amp; EXIF</span></div>
          <div class="stat-item"><strong>0</strong><span>Phone numbers or apps</span></div>
          <div class="stat-item"><strong>E2EE</strong><span>AES-256 · private by design</span></div>
        </div>
      </section>

      <section class="mode-grid mode-grid-3 fade-up delay-1">
        <article class="mode-card">
          <div>
            <span class="mode-index">01 · INSTANT 1-ON-1 · E2EE</span>
            <h2 class="mode-title">Quick Drop</h2>
            <p class="mode-desc">
              Receive encrypted photos, videos, PDFs, or notes from anyone without sharing your number. Encrypted directly in your browser with AES-256-GCM before upload.
            </p>
          </div>
          <div class="mode-footer">
            <span class="mode-meta">1H EXPIRY · AES-256 E2EE</span>
            <button class="btn btn-primary" type="button" id="start-drop-btn">Show My QR →</button>
          </div>
        </article>

        <article class="mode-card mode-card-dark">
          <div>
            <span class="mode-index">02 · SHARED GROUP ALBUM</span>
            <h2 class="mode-title">Trip Roll</h2>
            <p class="mode-desc">
              One encrypted link for trips, weddings, and team events. Favorite shots, download selected files as a ZIP, print a QR Table Card, or lock with a 4-digit PIN.
            </p>
          </div>
          <div class="mode-footer">
            <span class="mode-meta">15M–7D · PIN · E2EE</span>
            <button class="btn btn-light" type="button" id="start-trip-btn">Create Trip Roll →</button>
          </div>
        </article>

        <article class="mode-card mode-card-beam">
          <div>
            <span class="mode-index">03 · PEER-TO-PEER · WEBRTC</span>
            <h2 class="mode-title">Direct Beam</h2>
            <p class="mode-desc">
              Stream unlimited-size 4K videos and files straight phone-to-phone with zero cloud storage. Both devices stay open; nothing ever touches a server.
            </p>
          </div>
          <div class="mode-footer">
            <span class="mode-meta">NO LIMIT · DTLS P2P</span>
            <button class="btn btn-dark" type="button" id="start-beam-btn">Start Beam →</button>
          </div>
        </article>
      </section>

      <section class="trust-strip fade-up delay-2" aria-label="Privacy and encryption">
        <div class="trust-head">
          <span class="e2ee-badge">END-TO-END ENCRYPTED</span>
          <strong>Built for private sharing.</strong>
        </div>
        <div class="trust-grid">
          <div class="trust-item">
            <span class="trust-num">01</span>
            <div><strong>Encrypted before upload</strong><p>Photos, filenames, and notes are encrypted with AES-256-GCM inside your browser before leaving your device.</p></div>
          </div>
          <div class="trust-item">
            <span class="trust-num">02</span>
            <div><strong>Keys stay in your link</strong><p>The decryption key lives only in the URL <code>#hash</code> fragment — browsers never transmit it to our servers.</p></div>
          </div>
          <div class="trust-item">
            <span class="trust-num">03</span>
            <div><strong>Direct P2P or auto-wipe</strong><p>Use Direct Beam for device-to-device transfers, or let encrypted rolls expire automatically after 15m–7d.</p></div>
          </div>
        </div>
      </section>

      <section class="join-bar fade-up delay-2">
        <div class="join-bar-text">
          <strong>Already have a 6-character code?</strong>
          <span>Jump straight into someone's Quick Drop or Trip Roll.</span>
        </div>
        <form class="join-form" id="join-form">
          <input type="text" class="code-input" id="join-code-input" placeholder="ABC234" maxlength="6" autocomplete="off" aria-label="Room code" />
          <button class="btn btn-dark" type="submit">Join</button>
        </form>
      </section>

      ${recentHtml}

      <section class="how-strip fade-up delay-3">
        <div class="how-step"><span class="how-num">USE CASE 01</span><h3>Events &amp; Strangers</h3><p>Get original photos back without giving out your WhatsApp number.</p></div>
        <div class="how-step"><span class="how-num">USE CASE 02</span><h3>Mixed-Device Trips</h3><p>Favorite shots, select only the ones you're in, and download a single ZIP.</p></div>
        <div class="how-step"><span class="how-num">USE CASE 03</span><h3>Print Shops &amp; Notes</h3><p>Pass PDFs, tickets, Wi-Fi passwords, or links via 15-min auto-deleting rooms.</p></div>
      </section>
    `;

    document.getElementById('start-drop-btn').addEventListener('click', createQuickDrop);
    document.getElementById('start-trip-btn').addEventListener('click', () => openModal('trip-modal'));
    document.getElementById('start-beam-btn').addEventListener('click', () => {
      const code = window.PassframeCrypto.generateCode(6);
      navigate(`/beam/${code}`);
    });
    document.getElementById('join-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = document.getElementById('join-code-input').value.trim().toUpperCase();
      if (!/^[A-Z2-9]{6}$/.test(raw)) { showToast('Enter a valid 6-character code', 'error'); return; }
      navigate(`/drop/${raw}`);
    });
    appEl.querySelectorAll('[data-nav]').forEach((link) => {
      link.addEventListener('click', (e) => { e.preventDefault(); navigate(link.getAttribute('data-nav')); });
    });
  }

  async function createQuickDrop() {
    try {
      const keyStr = await window.PassframeCrypto.generateRoomKey();
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'drop', title: 'Quick Drop', expiry: '1h' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to create Quick Drop');
      saveRecentRoom(data.room, keyStr);
      navigate(`/drop/${data.room.code}#k=${keyStr}`);
    } catch (err) {
      showToast(err.message || 'Could not create room', 'error');
    }
  }

  function renderPinGate(code, info) {
    appEl.innerHTML = `
      <div class="pin-gate fade-up">
        <p class="eyebrow">LOCKED ROLL · ${escapeHtml(code)}</p>
        <h1>${escapeHtml(info.title || 'Enter PIN')}</h1>
        <p>This roll is protected with a 4-digit PIN.</p>
        <form class="pin-form" id="pin-unlock-form">
          <input
            type="text"
            id="pin-unlock-input"
            class="text-input mono-pin-input"
            placeholder="••••"
            maxlength="4"
            inputmode="numeric"
            autocomplete="off"
            required
          />
          <button class="btn btn-primary" type="submit">Unlock Roll →</button>
        </form>
      </div>
    `;
    const input = document.getElementById('pin-unlock-input');
    input.focus();
    document.getElementById('pin-unlock-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = input.value.trim();
      if (!/^\d{4}$/.test(pin)) { showToast('Enter a 4-digit PIN', 'error'); return; }
      state.roomPin = pin;
      savePin(code, pin);
      await loadAndRenderRoom(code);
    });
  }

  async function loadAndRenderRoom(code) {
    appEl.innerHTML = `<div class="empty-state"><h3>Opening roll…</h3><p>Connecting to ${escapeHtml(code)}</p></div>`;
    try {
      const res = await fetch(`/api/rooms/${code}`, { headers: pinHeaders() });
      if (res.status === 401) {
        const info = await res.json().catch(() => ({}));
        if (state.roomPin) showToast(info.error || 'Incorrect PIN', 'error');
        state.roomPin = '';
        savePin(code, '');
        renderPinGate(code, info);
        return;
      }
      if (!res.ok) {
        removeRecentRoom(code);
        appEl.innerHTML = `<div class="empty-state fade-up"><h3>This link has expired</h3><p>Passframe rolls automatically delete everything after their timer runs out.</p><div style="margin-top:20px"><button class="btn btn-primary" type="button" id="back-home-btn">Start a New Roll</button></div></div>`;
        document.getElementById('back-home-btn').addEventListener('click', () => navigate('/'));
        return;
      }
      const data = await res.json();
      await hydrateEncryptedRoom(data.room);
      state.room = data.room;
      state.sharePath = data.sharePath;
      state.shareUrl = data.shareUrl;
      saveRecentRoom(data.room, state.roomKeyStr);
      if (state.isSenderMode && data.room.mode === 'drop') renderSenderView();
      else { renderRoomShell(); renderRoomContent(); renderNotesList(); }
      connectSocket(code);
    } catch {
      showToast('Failed to load room', 'error');
    }
  }

  function getSenderShareUrl() {
    if (!state.room) return '';
    const hash = state.roomKeyStr ? `#k=${state.roomKeyStr}` : '';
    return state.room.mode === 'drop' ? `${state.shareUrl}?sender=1${hash}` : `${state.shareUrl}${hash}`;
  }

  function renderSenderView() {
    const room = state.room;
    appEl.innerHTML = `
      <div class="sender-shell fade-up">
        <p class="eyebrow">QUICK DROP · ${room.code}</p>
        <h1 class="room-title">Send your files</h1>
        <p class="sender-copy">Original full quality photos, videos, or PDFs — straight from your device. No app install and no phone number shared.</p>
        <input type="text" id="sender-name-input" class="text-input" placeholder="Your first name (optional)" value="${escapeHtml(getSavedName())}" maxlength="32" />
        <button type="button" class="sender-pick-btn" id="sender-pick-btn">
          <span>＋ Select Photos, Videos or PDFs</span>
          <small>Max 50 MB each · 500 MB / 100 files per room</small>
        </button>
        <div id="sender-progress" hidden>
          <div class="progress-track"><div class="progress-fill" id="sender-progress-fill"></div></div>
          <div class="progress-label"><span id="sender-progress-text">Uploading…</span><span id="sender-progress-pct">0%</span></div>
        </div>
        <div class="sent-list" id="sender-sent-list" ${state.senderSentItems.length ? '' : 'hidden'}>
          <p class="section-label" style="margin-bottom:8px">Delivered in Original Quality</p>
          <div id="sender-sent-rows"></div>
        </div>
      </div>
    `;
    document.getElementById('sender-pick-btn').addEventListener('click', () => {
      saveName(document.getElementById('sender-name-input').value);
      fileInput.value = '';
      fileInput.click();
    });
  }

  function renderRoomShell() {
    const room = state.room;
    const isDrop = room.mode === 'drop';
    const scanUrl = getSenderShareUrl();
    const qrSrc = state.roomKeyStr ? '' : `/api/qr?text=${encodeURIComponent(scanUrl)}`;
    const lockBadge = room.hasPin ? `<span class="mono-badge" style="background:var(--bg-deep);color:var(--ink)">PIN LOCKED</span>` : '';
    const e2eeBadge = state.roomKeyStr ? `<span class="e2ee-badge" title="Encrypted in browser with AES-256-GCM">E2EE · AES-256</span>` : '';

    const headerHtml = `
      <section class="room-header fade-up">
        <div>
          <p class="eyebrow">${isDrop ? 'QUICK DROP · INSTANT 1-ON-1' : 'TRIP ROLL · SHARED ALBUM'}</p>
          <div class="room-title-row">
            <h1 class="room-title">${escapeHtml(room.title)}</h1>
            <span class="status-pill"><span class="dot"></span><span id="live-count-label">${state.networkInfo?.mode === 'cloud' ? 'Live sync on' : `${room.liveCount || 1} connected`}</span></span>
            ${e2eeBadge}
            ${lockBadge}
          </div>
          <div class="room-meta-line">
            <span>CODE <strong>${room.code}</strong></span><span>·</span>
            <span id="meta-frame-count"><strong>${room.fileCount}</strong> ITEMS</span><span>·</span>
            <span id="meta-total-size">${formatBytes(room.totalBytes)}</span><span>·</span>
            <span id="expiry-label">${formatRemaining(room.expiresAt)}</span>
          </div>
        </div>
        <div class="room-actions">
          <button class="btn btn-dark btn-sm" type="button" id="open-qr-btn">QR Card</button>
          <button class="btn btn-ghost btn-sm" type="button" id="copy-link-btn">Copy Link</button>
          <a class="btn btn-primary btn-sm" id="zip-btn" href="${zipUrl()}">Download ZIP</a>
          <button class="btn btn-danger btn-sm" type="button" id="destroy-room-btn" title="Delete this roll and all files immediately">Destroy</button>
        </div>
      </section>
    `;

    const uploadZoneHtml = `
      <div class="upload-zone" id="upload-zone">
        <div class="upload-zone-info">
          <strong>Drop photos, videos, or PDFs here</strong>
          <span>Zero compression · Max 50 MB/file · 500 MB &amp; 100 files/room</span>
        </div>
        <div class="upload-controls">
          <input type="text" class="name-mini" id="uploader-name-input" placeholder="Your name" value="${escapeHtml(getSavedName())}" maxlength="32" />
          <button class="btn btn-dark btn-sm" type="button" id="pick-files-btn">+ Add Files</button>
        </div>
        <div class="progress-bar-wrap" id="room-progress" hidden>
          <div class="progress-track"><div class="progress-fill" id="room-progress-fill"></div></div>
          <div class="progress-label"><span id="room-progress-text">Uploading…</span><span id="room-progress-pct">0%</span></div>
        </div>
      </div>
    `;

    const notesPanelHtml = `
      <section class="notes-panel">
        <div class="notes-head">
          <strong>Quick Text / Note Drop</strong>
          <span style="font-size:0.78rem;color:var(--ink-muted)">Wi-Fi passwords, links, addresses</span>
        </div>
        <form class="note-form" id="note-form">
          <input type="text" class="note-input" id="note-input" placeholder="Paste a link, Wi-Fi password, or short message…" maxlength="4000" required />
          <button class="btn btn-ghost btn-sm" type="submit">Drop Note</button>
        </form>
        <div class="note-list" id="note-list"></div>
      </section>
    `;

    if (isDrop) {
      appEl.innerHTML = `
        ${headerHtml}
        <div class="drop-layout fade-up delay-1">
          <aside class="qr-panel">
            <p class="eyebrow" style="margin-bottom:10px">HAVE THEM SCAN THIS</p>
            <div class="qr-frame">
              <span class="reticle tl"></span><span class="reticle tr"></span>
              <span class="reticle bl"></span><span class="reticle br"></span>
              <img id="drop-qr-img" src="${qrSrc}" alt="Quick Drop QR Code" />
            </div>
            <p class="mono-code-lg">${room.code}</p>
            <p class="qr-hint">${escapeHtml(scanUrl)}</p>
            <div class="qr-panel-buttons">
              <button class="btn btn-primary" type="button" id="panel-copy-btn">Copy Sender Link</button>
              <a class="btn btn-ghost" href="/drop/${room.code}?sender=1${state.roomKeyStr ? `#k=${state.roomKeyStr}` : ''}" target="_blank" rel="noopener">Preview Sender View ↗</a>
            </div>
            <p class="qr-note">Keep this tab open. ${state.roomKeyStr ? 'Key stays inside the QR — server never sees it.' : 'Files and notes appear live on the right.'}</p>
          </aside>
          <div>${uploadZoneHtml}${notesPanelHtml}<div id="room-content"></div></div>
        </div>
      `;
      document.getElementById('panel-copy-btn').addEventListener('click', () => copyText(scanUrl, 'Sender link copied!'));
      if (state.roomKeyStr) {
        window.PassframeCrypto.makeQrDataUrl(scanUrl)
          .then((url) => { const img = document.getElementById('drop-qr-img'); if (img) img.src = url; })
          .catch(() => {});
      }
    } else {
      appEl.innerHTML = `${headerHtml}<div class="fade-up delay-1">${uploadZoneHtml}${notesPanelHtml}<div id="room-content"></div></div>`;
    }

    document.getElementById('open-qr-btn').addEventListener('click', openQrModal);
    document.getElementById('copy-link-btn').addEventListener('click', () => copyText(scanUrl, 'Share link copied!'));
    document.getElementById('zip-btn').addEventListener('click', (e) => {
      e.preventDefault();
      downloadZipFiles(null);
    });
    document.getElementById('destroy-room-btn').addEventListener('click', async () => {
      if (!confirm('Permanently delete this roll and ALL uploaded files right now? This cannot be undone.')) return;
      const res = await fetch(`/api/rooms/${room.code}`, { method: 'DELETE', headers: pinHeaders() });
      if (res.ok) {
        removeRecentRoom(room.code);
        savePin(room.code, '');
        showToast('Roll destroyed permanently.', 'success');
        navigate('/');
      } else {
        showToast('Could not delete roll', 'error');
      }
    });

    document.getElementById('note-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = document.getElementById('note-input');
      const text = input.value.trim();
      if (!text) return;
      const uploader = (document.getElementById('uploader-name-input')?.value || getSavedName() || 'Guest').trim();
      saveName(uploader);
      try {
        const isEnc = Boolean(state.roomKey);
        const payloadText = isEnc
          ? await window.PassframeCrypto.encryptJson(state.roomKey, { text, uploader })
          : text;
        const res = await fetch(`/api/rooms/${room.code}/notes`, {
          method: 'POST',
          headers: pinHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ text: payloadText, uploader, encrypted: isEnc }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not drop note');
        input.value = '';
        await hydrateEncryptedRoom(data.room);
        state.room = data.room;
        renderNotesList();
        showToast(isEnc ? 'Encrypted note shared!' : 'Note shared!', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    const pickBtn = document.getElementById('pick-files-btn');
    const zone = document.getElementById('upload-zone');
    pickBtn.addEventListener('click', () => {
      const n = document.getElementById('uploader-name-input');
      if (n) saveName(n.value);
      fileInput.value = '';
      fileInput.click();
    });
    ['dragenter', 'dragover'].forEach((evt) => zone.addEventListener(evt, (e) => { e.preventDefault(); zone.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach((evt) => zone.addEventListener(evt, (e) => { e.preventDefault(); zone.classList.remove('dragover'); }));
    zone.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) handleUpload(Array.from(e.dataTransfer.files)); });
  }

  function renderNotesList() {
    const listEl = document.getElementById('note-list');
    if (!listEl || !state.room) return;
    const notes = state.room.notes || [];
    if (notes.length === 0) {
      listEl.innerHTML = '';
      return;
    }
    listEl.innerHTML = notes
      .map(
        (n) => `<div class="note-item">
          <div style="min-width:0;flex:1">
            <p class="note-text">${escapeHtml(n.text)}</p>
            <span class="note-meta">From ${escapeHtml(n.uploader)}</span>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" data-copy-note="${escapeHtml(n.id)}">Copy</button>
        </div>`
      )
      .join('');
    listEl.querySelectorAll('[data-copy-note]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const note = notes.find((x) => x.id === btn.getAttribute('data-copy-note'));
        if (note) copyText(note.text, 'Note copied!');
      });
    });
  }

  function renderRoomContent() {
    const room = state.room;
    const contentEl = document.getElementById('room-content');
    if (!room || !contentEl) return;

    const countEl = document.getElementById('meta-frame-count');
    const sizeEl = document.getElementById('meta-total-size');
    const zipBtn = document.getElementById('zip-btn');
    if (countEl) countEl.innerHTML = `<strong>${room.fileCount}</strong> ITEMS`;
    if (sizeEl) sizeEl.textContent = formatBytes(room.totalBytes);
    if (zipBtn) {
      zipBtn.href = zipUrl();
      zipBtn.style.pointerEvents = room.fileCount > 0 ? 'auto' : 'none';
      zipBtn.style.opacity = room.fileCount > 0 ? '1' : '0.45';
    }

    const filtered = (room.files || []).filter((f) => {
      const matchUser = state.filterContributor === 'all' || f.uploader === state.filterContributor;
      const matchKind =
        state.filterKind === 'all'
          ? true
          : state.filterKind === 'fav'
          ? state.favIds.has(f.id)
          : f.kind === state.filterKind;
      return matchUser && matchKind;
    });
    state.filteredFiles = filtered;

    const contributors = room.contributors || [];
    const favCount = (room.files || []).filter((f) => state.favIds.has(f.id)).length;
    const filterHtml =
      room.files.length > 0
        ? `<div class="filter-bar">
            <div class="chip-group">
              <button class="chip ${state.filterKind === 'all' ? 'active' : ''}" data-kind="all">All (${room.files.length})</button>
              <button class="chip ${state.filterKind === 'image' ? 'active' : ''}" data-kind="image">Photos</button>
              <button class="chip ${state.filterKind === 'video' ? 'active' : ''}" data-kind="video">Videos</button>
              <button class="chip ${state.filterKind === 'file' ? 'active' : ''}" data-kind="file">Docs</button>
              <button class="chip ${state.filterKind === 'fav' ? 'active' : ''}" data-kind="fav">♥ Favorites (${favCount})</button>
            </div>
            ${
              contributors.length > 1
                ? `<div class="chip-group">
                    <button class="chip ${state.filterContributor === 'all' ? 'active' : ''}" data-user="all">Everyone</button>
                    ${contributors
                      .map((u) => `<button class="chip ${state.filterContributor === u ? 'active' : ''}" data-user="${escapeHtml(u)}">${escapeHtml(u)}</button>`)
                      .join('')}
                  </div>`
                : ''
            }
          </div>`
        : '';

    if (room.files.length === 0) {
      contentEl.innerHTML = `<div class="empty-state"><h3>Waiting for the first frame</h3><p>${
        room.mode === 'drop'
          ? 'Scan the QR code with a phone camera (or click “Preview Sender View” to test right here).'
          : 'Share the QR Card with your group or drag files into the bar above.'
      }</p></div>`;
      return;
    }

    if (filtered.length === 0) {
      contentEl.innerHTML = `${filterHtml}<div class="empty-state"><h3>No matches</h3><p>Try switching the filter chips above.</p></div>`;
      bindFilterChips(contentEl);
      return;
    }

    contentEl.innerHTML = `
      ${filterHtml}
      <div class="gallery-grid">
        ${filtered
          .map((f, idx) => {
            const num = String(filtered.length - idx).padStart(2, '0');
            const ext = getExt(f.originalName);
            const dimText = f.width && f.height ? ` · ${f.width}×${f.height}` : '';
            const isSel = state.selectedIds.has(f.id);
            const isFav = state.favIds.has(f.id);
            const preview =
              f.kind === 'video'
                ? `<video src="${f.url}" muted preload="metadata"></video>`
                : f.kind === 'image'
                ? `<img src="${f.url}" alt="${escapeHtml(f.originalName)}" loading="lazy" />`
                : `<div class="frame-file-placeholder"><strong>${ext}</strong><span>${formatBytes(f.size)}</span></div>`;

            return `
              <article class="frame-card ${isSel ? 'selected' : ''}" data-lb-idx="${idx}">
                <div class="frame-media">
                  ${preview}
                  <span class="frame-badge">#${num}${f.kind === 'video' ? ' · VIDEO' : ''}</span>
                  <span class="frame-ext">${ext}</span>
                  <div class="frame-controls">
                    <button type="button" class="frame-check ${isSel ? 'checked' : ''}" data-select-id="${f.id}" data-stop="1" title="Select for ZIP">${isSel ? '✓' : ''}</button>
                    <button type="button" class="frame-heart ${isFav ? 'liked' : ''}" data-fav-id="${f.id}" data-stop="1" title="Favorite">${isFav ? '♥' : '♡'}</button>
                  </div>
                </div>
                <div class="frame-footer">
                  <div class="frame-info">
                    <span class="frame-name" title="${escapeHtml(f.originalName)}">${escapeHtml(f.originalName)}</span>
                    <span class="frame-meta">${escapeHtml(f.uploader)} · ${formatBytes(f.size)}${dimText}</span>
                  </div>
                  <a class="frame-dl" href="${f.downloadUrl}" download title="Download Original" data-stop="1">↓</a>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `;

    bindFilterChips(contentEl);
    contentEl.querySelectorAll('[data-select-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-select-id');
        if (state.selectedIds.has(id)) state.selectedIds.delete(id);
        else state.selectedIds.add(id);
        updateSelectionBar();
        renderRoomContent();
      });
    });
    contentEl.querySelectorAll('[data-fav-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-fav-id');
        if (state.favIds.has(id)) state.favIds.delete(id);
        else state.favIds.add(id);
        saveFavs(room.code);
        renderRoomContent();
      });
    });
    contentEl.querySelectorAll('.frame-card').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (!e.target.closest('[data-stop]')) openLightbox(Number(card.getAttribute('data-lb-idx')));
      });
    });
  }

  function bindFilterChips(container) {
    container.querySelectorAll('[data-kind]').forEach((btn) => {
      btn.addEventListener('click', () => { state.filterKind = btn.getAttribute('data-kind'); renderRoomContent(); });
    });
    container.querySelectorAll('[data-user]').forEach((btn) => {
      btn.addEventListener('click', () => { state.filterContributor = btn.getAttribute('data-user'); renderRoomContent(); });
    });
  }

  fileInput.addEventListener('change', () => {
    const selected = fileInput.files ? Array.from(fileInput.files) : [];
    fileInput.value = '';
    if (selected.length > 0) handleUpload(selected);
  });

  function putFileWithProgress(url, file, contentType, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      xhr.setRequestHeader('Content-Type', contentType || 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded); };
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`R2 upload failed (HTTP ${xhr.status})`)));
      xhr.onerror = () => reject(new Error('Network error uploading to R2 (check CORS policy)'));
      xhr.send(file);
    });
  }

  async function handleUpload(files) {
    if (!state.room || !files.length) return;
    const maxFileBytes = state.networkInfo?.limits?.maxFileBytes || 52428800;
    const maxRoomBytes = state.networkInfo?.limits?.maxRoomBytes || 524288000;
    const maxRoomFiles = state.networkInfo?.limits?.maxRoomFiles || 100;
    const maxBatchFiles = state.networkInfo?.limits?.maxBatchFiles || 30;

    if (files.length > maxBatchFiles) { showToast(`Please select up to ${maxBatchFiles} files at a time.`, 'error'); return; }
    if ((state.room.fileCount || 0) >= maxRoomFiles) { showToast(`This room reached its limit of ${maxRoomFiles} files.`, 'error'); return; }

    const oversized = files.filter((f) => (f.size || 0) > maxFileBytes);
    const validFiles = files.filter((f) => (f.size || 0) <= maxFileBytes);
    if (oversized.length > 0) showToast(`${oversized.length} file${oversized.length === 1 ? '' : 's'} skipped (over ${Math.round(maxFileBytes / 1048576)} MB limit).`, 'error');
    if (validFiles.length === 0) return;

    const batch = validFiles.slice(0, Math.max(0, maxRoomFiles - (state.room.fileCount || 0)));
    if ((state.room.totalBytes || 0) + (batch[0]?.size || 0) > maxRoomBytes) { showToast(`Room storage limit (${Math.round(maxRoomBytes / 1048576)} MB) reached.`, 'error'); return; }
    files = batch;

    const uploaderEl = document.getElementById('sender-name-input') || document.getElementById('uploader-name-input');
    const uploader = (uploaderEl?.value || getSavedName() || 'Guest').trim();
    saveName(uploader);

    const dims = await Promise.all(files.map(readImageDimensions));
    const wrap = document.getElementById(state.isSenderMode ? 'sender-progress' : 'room-progress');
    const fill = document.getElementById(state.isSenderMode ? 'sender-progress-fill' : 'room-progress-fill');
    const text = document.getElementById(state.isSenderMode ? 'sender-progress-text' : 'room-progress-text');
    const pctEl = document.getElementById(state.isSenderMode ? 'sender-progress-pct' : 'room-progress-pct');

    if (wrap) wrap.hidden = false;
    if (text) text.textContent = `Sending ${files.length} original ${files.length === 1 ? 'file' : 'files'}…`;
    if (fill) fill.style.width = '0%';
    if (pctEl) pctEl.textContent = '0%';
    state.uploading = true;

    if (state.networkInfo?.mode === 'cloud') {
      const useR2 = state.networkInfo?.storage === 'r2' || state.networkInfo?.storage === 'idrive';
      try {
        const blobMod = useR2 ? null : await import('https://esm.sh/@vercel/blob@3/client');
        const totalBytes = files.reduce((s, f) => s + (f.size || 0), 0) || 1;
        let completedBytes = 0; let savedCount = 0; let failedCount = 0; let lastError = '';

        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const safeName = String(f.name || `frame-${i + 1}`).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || `frame-${i + 1}`;
          if (text) text.textContent = `Sending ${i + 1} / ${files.length}: ${f.name || safeName}`;
          try {
            let blobUrl = ''; let downloadUrl = ''; let storageKey = null; let isEncrypted = false; let encMeta = null;
            if (useR2) {
              isEncrypted = Boolean(state.roomKey);
              let uploadPayload = f;
              let uploadName = f.name || safeName;
              let uploadMime = f.type || 'application/octet-stream';
              if (isEncrypted) {
                const plainBuf = await f.arrayBuffer();
                const cipherBytes = await window.PassframeCrypto.encryptBytes(state.roomKey, plainBuf);
                const ext = uploadName.includes('.') ? uploadName.split('.').pop().toLowerCase() : '';
                const kind = uploadMime.startsWith('image/')
                  ? 'image'
                  : uploadMime.startsWith('video/')
                  ? 'video'
                  : ['jpg','jpeg','png','webp','gif','heic','heif','avif'].includes(ext)
                  ? 'image'
                  : ['mp4','mov','webm','m4v','mkv','avi'].includes(ext)
                  ? 'video'
                  : 'file';
                encMeta = await window.PassframeCrypto.encryptJson(state.roomKey, {
                  originalName: uploadName,
                  mimeType: uploadMime,
                  kind,
                  width: dims[i]?.w || 0,
                  height: dims[i]?.h || 0,
                  uploader,
                });
                uploadPayload = new Blob([cipherBytes], { type: 'application/octet-stream' });
                uploadName = `file-${i + 1}.enc`;
                uploadMime = 'application/octet-stream';
              }
              const signRes = await fetch(`/api/rooms/${state.room.code}/r2-upload`, {
                method: 'POST',
                headers: pinHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({
                  filename: uploadName,
                  contentType: uploadMime,
                  size: uploadPayload.size || 0,
                  encrypted: isEncrypted,
                }),
              });
              if (!signRes.ok) { const errBody = await signRes.json().catch(() => ({})); throw new Error(errBody.error || 'Could not get R2 upload URL'); }
              const signed = await signRes.json();
              await putFileWithProgress(signed.uploadUrl, uploadPayload, uploadMime, (loaded) => {
                const pct = Math.min(99, Math.round(((completedBytes + loaded) / totalBytes) * 100));
                if (fill) fill.style.width = `${pct}%`;
                if (pctEl) pctEl.textContent = `${pct}%`;
              });
              blobUrl = signed.publicUrl; downloadUrl = signed.publicUrl; storageKey = signed.key;
            } else {
              const uniquePrefix = `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`;
              const blob = await blobMod.upload(`rooms/${state.room.code}/media/${uniquePrefix}-${safeName}`, f, {
                access: 'public',
                handleUploadUrl: `/api/rooms/${state.room.code}/upload`,
                onUploadProgress: (evt) => {
                  const pct = Math.min(99, Math.round(((completedBytes + (evt.loaded || 0)) / totalBytes) * 100));
                  if (fill) fill.style.width = `${pct}%`;
                  if (pctEl) pctEl.textContent = `${pct}%`;
                },
              });
              blobUrl = blob.url; downloadUrl = blob.downloadUrl;
            }

            completedBytes += f.size || 0;
            const saveRes = await fetch(`/api/rooms/${state.room.code}/files`, {
              method: 'POST',
              headers: pinHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({
                uploader: isEncrypted ? 'Encrypted' : uploader,
                files: [{
                  originalName: isEncrypted ? 'encrypted.enc' : (f.name || safeName),
                  mimeType: isEncrypted ? 'application/octet-stream' : (f.type || 'application/octet-stream'),
                  size: f.size || 0,
                  width: dims[i]?.w || 0,
                  height: dims[i]?.h || 0,
                  blobUrl,
                  downloadUrl,
                  storageKey,
                  encrypted: isEncrypted,
                  encMeta,
                }],
              }),
            });
            if (!saveRes.ok) { const errBody = await saveRes.json().catch(() => ({})); throw new Error(errBody.error || 'Could not save upload metadata'); }
            const data = await saveRes.json();
            savedCount += data.files.length;
            if (state.isSenderMode) {
              state.senderSentItems.unshift({ originalName: f.name || safeName, size: f.size || 0 });
              const listWrap = document.getElementById('sender-sent-list');
              const rows = document.getElementById('sender-sent-rows');
              if (listWrap && rows) { listWrap.hidden = false; rows.innerHTML = state.senderSentItems.map((item) => `<div class="sent-item"><span>${escapeHtml(item.originalName)}</span><span>✓ ${formatBytes(item.size)}</span></div>`).join(''); }
            } else {
              await hydrateEncryptedRoom(data.room);
              state.room = data.room;
              renderRoomContent();
            }
          } catch (fileErr) {
            failedCount++; lastError = fileErr.message || 'Upload failed';
            console.error('Failed uploading file:', f.name, fileErr);
          }
        }
        state.uploading = false;
        if (fill) fill.style.width = '100%'; if (pctEl) pctEl.textContent = '100%';
        setTimeout(() => { if (wrap) wrap.hidden = true; }, 600);
        if (savedCount > 0 && failedCount === 0) showToast(`${state.isSenderMode ? 'Sent' : 'Added'} ${savedCount} full-quality ${savedCount === 1 ? 'file' : 'files'}!`, 'success');
        else if (savedCount > 0 && failedCount > 0) showToast(`Uploaded ${savedCount}, failed ${failedCount} (${lastError})`, 'error');
        else showToast(lastError || 'Upload failed. Please try again.', 'error');
      } catch (err) {
        state.uploading = false; if (wrap) wrap.hidden = true;
        showToast(err.message || 'Upload failed. Please try again.', 'error');
      }
      return;
    }

    const formData = new FormData();
    formData.append('uploader', uploader);
    formData.append('widths', JSON.stringify(dims.map((d) => d.w)));
    formData.append('heights', JSON.stringify(dims.map((d) => d.h)));
    files.forEach((f) => formData.append('files', f));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/rooms/${state.room.code}/files`);
    xhr.upload.onprogress = (e) => { if (!e.lengthComputable) return; const pct = Math.min(99, Math.round((e.loaded / e.total) * 100)); if (fill) fill.style.width = `${pct}%`; if (pctEl) pctEl.textContent = `${pct}%`; };
    xhr.onload = () => {
      state.uploading = false; if (fill) fill.style.width = '100%'; if (pctEl) pctEl.textContent = '100%';
      setTimeout(() => { if (wrap) wrap.hidden = true; }, 600);
      if (xhr.status >= 200 && xhr.status < 300) {
        const res = JSON.parse(xhr.responseText);
        state.room = res.room; renderRoomContent();
        showToast(`Added ${res.files.length} original ${res.files.length === 1 ? 'file' : 'files'}`, 'success');
      } else showToast('Upload failed. Please try again.', 'error');
    };
    xhr.onerror = () => { state.uploading = false; if (wrap) wrap.hidden = true; showToast('Network error during upload', 'error'); };
    xhr.send(formData);
  }

  // Modals
  function openModal(id) { const el = document.getElementById(id); if (el) el.hidden = false; }
  function closeModal(id) { const el = document.getElementById(id); if (el) el.hidden = true; }
  document.querySelectorAll('[data-close-modal]').forEach((btn) => btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal'))));
  document.querySelectorAll('.modal-backdrop').forEach((b) => b.addEventListener('click', (e) => { if (e.target === b) b.hidden = true; }));
  document.querySelectorAll('#expiry-segmented .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#expiry-segmented .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.selectedExpiry = btn.getAttribute('data-expiry');
    });
  });

  document.getElementById('create-trip-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('trip-title-input').value.trim();
    const name = document.getElementById('trip-name-input').value.trim();
    const pin = document.getElementById('trip-pin-input').value.trim();
    if (pin && !/^\d{4}$/.test(pin)) { showToast('PIN must be exactly 4 digits', 'error'); return; }
    if (name) saveName(name);
    try {
      const keyStr = await window.PassframeCrypto.generateRoomKey();
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'trip', title: title || 'Untitled Trip Roll', expiry: state.selectedExpiry, pin }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not create Trip Roll');
      if (pin) savePin(data.room.code, pin);
      closeModal('trip-modal');
      document.getElementById('trip-title-input').value = '';
      document.getElementById('trip-pin-input').value = '';
      saveRecentRoom(data.room, keyStr);
      navigate(`/trip/${data.room.code}#k=${keyStr}`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  function openQrModal() {
    if (!state.room) return;
    const url = getSenderShareUrl();
    document.getElementById('qr-modal-title').textContent = state.room.title;
    const qrImg = document.getElementById('qr-modal-img');
    if (state.roomKeyStr) {
      qrImg.removeAttribute('src');
      window.PassframeCrypto.makeQrDataUrl(url).then((dataUrl) => { qrImg.src = dataUrl; }).catch(() => {});
    } else {
      qrImg.src = `/api/qr?text=${encodeURIComponent(url)}`;
    }
    document.getElementById('qr-modal-code').textContent = state.room.code;
    document.getElementById('qr-modal-url').textContent = url;
    document.getElementById('qr-modal-pin').hidden = !state.room.hasPin;
    document.getElementById('qr-modal-open-tab').href = url;
    document.getElementById('qr-modal-copy').onclick = () => copyText(url, 'Share link copied!');
    document.getElementById('qr-modal-print').onclick = () => window.print();
    openModal('qr-modal');
  }

  // Lightbox + 1-tap Save as JPG (client-side canvas conversion, $0 server cost)
  function openLightbox(idx) {
    if (idx < 0 || idx >= state.filteredFiles.length) return;
    state.lightboxIndex = idx;
    const file = state.filteredFiles[idx];
    document.getElementById('lightbox').hidden = false;
    document.getElementById('lb-index').textContent = `${String(idx + 1).padStart(2, '0')} / ${String(state.filteredFiles.length).padStart(2, '0')}`;
    document.getElementById('lb-filename').textContent = file.originalName;
    document.getElementById('lb-download').href = file.downloadUrl;
    document.getElementById('lb-download').setAttribute('download', file.originalName);
    const dims = file.width && file.height ? ` · ${file.width}×${file.height}` : '';
    document.getElementById('lb-specs').textContent = `${getExt(file.originalName)} · ${formatBytes(file.size)}${dims}`;
    document.getElementById('lb-uploader').textContent = `FROM ${file.uploader.toUpperCase()}`;

    const jpgBtn = document.getElementById('lb-jpg-btn');
    const isNonJpgImage = file.kind === 'image' && !/\.jpe?g$/i.test(file.originalName);
    jpgBtn.hidden = !isNonJpgImage;
    jpgBtn.onclick = async () => {
      try {
        jpgBtn.textContent = 'Converting…';
        const img = new Image();
        img.crossOrigin = 'anonymous';
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = file.url; });
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d').drawImage(img, 0, 0);
        canvas.toBlob((blob) => {
          if (!blob) { showToast('Could not convert in this browser', 'error'); return; }
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = file.originalName.replace(/\.[^.]+$/, '') + '.jpg';
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 5000);
          showToast('Saved as JPG!', 'success');
          jpgBtn.textContent = 'Save as JPG';
        }, 'image/jpeg', 0.92);
      } catch {
        jpgBtn.textContent = 'Save as JPG';
        showToast('Browser cannot decode this format — use Download Original.', 'error');
      }
    };

    const wrap = document.getElementById('lb-media-wrap');
    if (file.kind === 'video') wrap.innerHTML = `<video src="${file.url}" controls autoplay playsinline></video>`;
    else if (file.kind === 'image') wrap.innerHTML = `<img src="${file.url}" alt="${escapeHtml(file.originalName)}" />`;
    else wrap.innerHTML = `<div style="text-align:center"><p style="font-size:1.2rem">${escapeHtml(file.originalName)}</p><a class="btn btn-light" href="${file.downloadUrl}" download>Download Original</a></div>`;
  }

  function closeLightbox() { document.getElementById('lightbox').hidden = true; document.getElementById('lb-media-wrap').innerHTML = ''; state.lightboxIndex = -1; }
  document.getElementById('lb-close').addEventListener('click', closeLightbox);
  document.getElementById('lb-prev').addEventListener('click', () => { if (state.lightboxIndex > 0) openLightbox(state.lightboxIndex - 1); });
  document.getElementById('lb-next').addEventListener('click', () => { if (state.lightboxIndex < state.filteredFiles.length - 1) openLightbox(state.lightboxIndex + 1); });
  document.getElementById('lb-delete').addEventListener('click', async () => {
    const file = state.filteredFiles[state.lightboxIndex];
    if (!file || !state.room) return;
    const res = await fetch(`/api/rooms/${state.room.code}/files/${file.id}`, { method: 'DELETE', headers: pinHeaders() });
    if (res.ok) {
      showToast('File deleted', 'info');
      state.selectedIds.delete(file.id);
      state.room.files = state.room.files.filter((f) => f.id !== file.id);
      state.room.fileCount = state.room.files.length;
      state.room.totalBytes = state.room.files.reduce((s, f) => s + (f.size || 0), 0);
      updateSelectionBar();
      closeLightbox();
      renderRoomContent();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (document.getElementById('lightbox').hidden) return;
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowLeft' && state.lightboxIndex > 0) openLightbox(state.lightboxIndex - 1);
    if (e.key === 'ArrowRight' && state.lightboxIndex < state.filteredFiles.length - 1) openLightbox(state.lightboxIndex + 1);
  });

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  loadNetworkInfo();
  route();
})();
