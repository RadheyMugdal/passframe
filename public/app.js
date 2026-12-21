(() => {
  const appEl = document.getElementById('app');
  const fileInput = document.getElementById('global-file-input');
  const networkLabel = document.getElementById('network-label');
  const toastStack = document.getElementById('toast-stack');

  const RECENT_KEY = 'passframe_recent_rooms';
  const NAME_KEY = 'passframe_display_name';

  let state = {
    room: null,
    shareUrl: '',
    sharePath: '',
    filterContributor: 'all',
    filterKind: 'all',
    ws: null,
    pollTimer: null,
    expiryTimer: null,
    selectedExpiry: '24h',
    lightboxIndex: -1,
    filteredFiles: [],
    uploading: false,
    uploadPct: 0,
    uploadLabel: '',
    networkInfo: null,
    isSenderMode: false,
    senderSentItems: [],
  };

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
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

  function getSavedName() {
    return localStorage.getItem(NAME_KEY) || '';
  }

  function saveName(name) {
    const clean = String(name || '').trim().slice(0, 32);
    if (clean) localStorage.setItem(NAME_KEY, clean);
  }

  function getRecentRooms() {
    try {
      const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(list) ? list.slice(0, 6) : [];
    } catch {
      return [];
    }
  }

  function saveRecentRoom(room) {
    const existing = getRecentRooms().filter((r) => r.code !== room.code);
    existing.unshift({
      code: room.code,
      mode: room.mode,
      title: room.title,
      savedAt: Date.now(),
    });
    localStorage.setItem(RECENT_KEY, JSON.stringify(existing.slice(0, 6)));
  }

  function showToast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    toastStack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3200);
  }

  async function copyText(text, successMsg = 'Link copied!') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg, 'success');
    } catch {
      const temp = document.createElement('input');
      temp.value = text;
      document.body.appendChild(temp);
      temp.select();
      document.execCommand('copy');
      temp.remove();
      showToast(successMsg, 'success');
    }
  }

  function readImageDimensions(file) {
    return new Promise((resolve) => {
      if (!file.type || !file.type.startsWith('image/')) return resolve({ w: 0, h: 0 });
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { URL.revokeObjectURL(url); } catch {}
        resolve(val);
      };
      const url = URL.createObjectURL(file);
      const timer = setTimeout(() => finish({ w: 0, h: 0 }), 2000);
      const img = new Image();
      img.onload = () => finish({ w: img.naturalWidth || 0, h: img.naturalHeight || 0 });
      img.onerror = () => finish({ w: 0, h: 0 });
      img.src = url;
    });
  }

  // ---------------------------------------------------------------------------
  // Network & WebSocket
  // ---------------------------------------------------------------------------
  async function loadNetworkInfo() {
    try {
      const res = await fetch('/api/network');
      if (!res.ok) return;
      state.networkInfo = await res.json();
      if (state.networkInfo.mode === 'cloud') {
        networkLabel.textContent =
          state.networkInfo.storage === 'r2' ? 'Cloudflare R2' : 'Cloud · Live';
      } else {
        const host = new URL(state.networkInfo.baseUrl).hostname;
        networkLabel.textContent = host === 'localhost' ? 'Local Mode' : `Wi-Fi · ${host}`;
      }
    } catch {}
  }

  function closeSocket() {
    if (state.ws) {
      try { state.ws.close(); } catch {}
      state.ws = null;
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.expiryTimer) {
      clearInterval(state.expiryTimer);
      state.expiryTimer = null;
    }
  }

  function connectSocket(code) {
    closeSocket();

    state.expiryTimer = setInterval(() => {
      const el = document.getElementById('expiry-label');
      if (el && state.room) {
        el.textContent = formatRemaining(state.room.expiresAt);
      }
    }, 30000);

    // On Vercel (serverless), use lightweight smart polling instead of WebSockets
    if (state.networkInfo?.mode === 'cloud') {
      const liveEl = document.getElementById('live-count-label');
      if (liveEl) liveEl.textContent = 'Live sync on';

      state.pollTimer = setInterval(async () => {
        if (document.hidden || !state.room || state.room.code !== code || state.uploading) return;
        try {
          const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, { cache: 'no-store' });
          if (res.status === 404) {
            showToast('This Passframe link has expired.', 'error');
            navigate('/');
            return;
          }
          if (!res.ok) return;
          const data = await res.json();
          const prevIds = new Set(state.room.files.map((f) => f.id));
          const added = data.room.files.filter((f) => !prevIds.has(f.id));
          const changed =
            added.length > 0 || data.room.files.length !== state.room.files.length;

          if (changed) {
            state.room = data.room;
            if (!state.isSenderMode) {
              renderRoomContent();
              if (added.length > 0) {
                showToast(
                  added.length === 1
                    ? `New frame from ${added[0].uploader}`
                    : `${added.length} new frames arrived`,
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
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!state.room || state.room.code !== code) return;

      if (msg.type === 'connected' || msg.type === 'presence') {
        state.room.liveCount = msg.liveCount;
        const liveEl = document.getElementById('live-count-label');
        if (liveEl) {
          liveEl.textContent = `${msg.liveCount} connected`;
        }
      } else if (msg.type === 'file_added') {
        const exists = state.room.files.some((f) => f.id === msg.file.id);
        if (!exists) {
          state.room.files.unshift(msg.file);
          state.room.fileCount = msg.fileCount;
          state.room.totalBytes = msg.totalBytes;
          state.room.contributors = msg.contributors;
          if (!state.isSenderMode) {
            renderRoomContent();
            showToast(`New frame from ${msg.file.uploader}`, 'success');
          }
        }
      } else if (msg.type === 'file_deleted') {
        state.room.files = state.room.files.filter((f) => f.id !== msg.fileId);
        state.room.fileCount = msg.fileCount;
        state.room.totalBytes = msg.totalBytes;
        state.room.contributors = msg.contributors;
        if (!state.isSenderMode) {
          renderRoomContent();
        }
      } else if (msg.type === 'room_expired') {
        showToast('This Passframe link has expired.', 'error');
        navigate('/');
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Routing
  // ---------------------------------------------------------------------------
  function navigate(path) {
    window.history.pushState({}, '', path);
    route();
  }

  async function route() {
    closeSocket();
    state.room = null;
    state.filterContributor = 'all';
    state.filterKind = 'all';
    state.isSenderMode = false;
    state.senderSentItems = [];

    const pathname = window.location.pathname;
    const params = new URLSearchParams(window.location.search);

    const dropMatch = pathname.match(/^\/drop\/([A-Za-z0-9]{6})\/?$/);
    const tripMatch = pathname.match(/^\/trip\/([A-Za-z0-9]{6})\/?$/);

    if (dropMatch) {
      state.isSenderMode = params.get('sender') === '1';
      await loadAndRenderRoom(dropMatch[1].toUpperCase());
      return;
    }

    if (tripMatch) {
      await loadAndRenderRoom(tripMatch[1].toUpperCase());
      return;
    }

    renderHome();
  }

  window.addEventListener('popstate', route);
  document.getElementById('brand-link').addEventListener('click', (e) => {
    e.preventDefault();
    navigate('/');
  });

  // ---------------------------------------------------------------------------
  // Home View
  // ---------------------------------------------------------------------------
  function renderHome() {
    const recents = getRecentRooms();
    const recentHtml = recents.length
      ? `
        <section class="recent-section fade-up delay-3">
          <p class="section-label">Your Recent Frames</p>
          <div class="recent-grid">
            ${recents
              .map(
                (r) => `
                <a class="recent-card" href="/${r.mode}/${r.code}" data-nav="/${r.mode}/${r.code}">
                  <div>
                    <strong>${escapeHtml(r.title)}</strong>
                    <span>${r.mode === 'drop' ? 'QUICK DROP' : 'TRIP ROLL'} · ${r.code}</span>
                  </div>
                  <span style="font-size:1.1rem">→</span>
                </a>
              `
              )
              .join('')}
          </div>
        </section>
      `
      : '';

    appEl.innerHTML = `
      <section class="hero fade-up">
        <div>
          <p class="eyebrow">iPhone · Android · Mac · Windows — No Number Needed</p>
          <h1 class="hero-title">Share full-quality photos across any phone — <em>no app, no number.</em></h1>
          <p class="hero-copy">
            One scannable QR code replaces AirDrop limits and awkward WhatsApp number swaps. Perfect for group trips, events, coworkers, or getting a shot back from a stranger — untouched original quality, auto-expiring links.
          </p>
        </div>
        <div class="hero-stats">
          <div class="stat-item">
            <strong>100%</strong>
            <span>Original bytes &amp; EXIF</span>
          </div>
          <div class="stat-item">
            <strong>0</strong>
            <span>Phone numbers or apps</span>
          </div>
          <div class="stat-item">
            <strong>Auto</strong>
            <span>Self-destructing links</span>
          </div>
        </div>
      </section>

      <section class="mode-grid fade-up delay-1">
        <article class="mode-card">
          <div>
            <span class="mode-index">01 · INSTANT 1-ON-1 DROP</span>
            <h2 class="mode-title">Quick Drop</h2>
            <p class="mode-desc">
              Receive full-quality photos or videos from anyone — a friend, client, coworker, or stranger who clicked your photo. Flash your QR code, they scan with their camera, and shots arrive instantly. Zero contact info shared.
            </p>
          </div>
          <div class="mode-footer">
            <span class="mode-meta">1H EXPIRY · WHATSAPP-FREE</span>
            <button class="btn btn-primary" type="button" id="start-drop-btn">Show My QR →</button>
          </div>
        </article>

        <article class="mode-card mode-card-dark">
          <div>
            <span class="mode-index">02 · SHARED GROUP ALBUM</span>
            <h2 class="mode-title">Trip Roll</h2>
            <p class="mode-desc">
              One shared link for trips, weddings, birthdays, and team events. Mixed iPhone and Android users drop originals in one place, filter by person, and download everything as a single uncompressed ZIP.
            </p>
          </div>
          <div class="mode-footer">
            <span class="mode-meta">6H / 24H / 7D · ZIP EXPORT</span>
            <button class="btn btn-light" type="button" id="start-trip-btn">Create Trip Roll →</button>
          </div>
        </article>
      </section>

      <section class="join-bar fade-up delay-2">
        <div class="join-bar-text">
          <strong>Already have a 6-character code?</strong>
          <span>Jump straight into someone's Quick Drop or Trip Roll.</span>
        </div>
        <form class="join-form" id="join-form">
          <input
            type="text"
            class="code-input"
            id="join-code-input"
            placeholder="ABC234"
            maxlength="6"
            autocomplete="off"
            aria-label="Room code"
          />
          <button class="btn btn-dark" type="submit">Join</button>
        </form>
      </section>

      ${recentHtml}

      <section class="how-strip fade-up delay-3">
        <div class="how-step">
          <span class="how-num">STEP 01</span>
          <h3>Open a frame &amp; flash the QR</h3>
          <p>Works on any Wi-Fi or local network immediately; deploy to a public domain to work over 4G/5G anywhere.</p>
        </div>
        <div class="how-step">
          <span class="how-num">STEP 02</span>
          <h3>Scan with the built-in camera</h3>
          <p>Opens cleanly in Safari or Chrome. No App Store redirect, no sign-in wall, no phone number revealed.</p>
        </div>
        <div class="how-step">
          <span class="how-num">STEP 03</span>
          <h3>Receive untouched originals</h3>
          <p>HEIC, RAW, JPEG, and 4K MOV/MP4 arrive byte-for-byte with live preview and one-tap ZIP download.</p>
        </div>
      </section>
    `;

    document.getElementById('start-drop-btn').addEventListener('click', createQuickDrop);
    document.getElementById('start-trip-btn').addEventListener('click', () => openModal('trip-modal'));

    document.getElementById('join-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = document.getElementById('join-code-input').value.trim().toUpperCase();
      if (!/^[A-Z2-9]{6}$/.test(raw)) {
        showToast('Enter a valid 6-character code', 'error');
        return;
      }
      try {
        const res = await fetch(`/api/rooms/${raw}`);
        if (!res.ok) {
          showToast('Room not found or expired', 'error');
          return;
        }
        const data = await res.json();
        navigate(data.sharePath);
      } catch {
        showToast('Could not connect to server', 'error');
      }
    });

    appEl.querySelectorAll('[data-nav]').forEach((link) => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        navigate(link.getAttribute('data-nav'));
      });
    });
  }

  async function createQuickDrop() {
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'drop', title: 'Quick Drop', expiry: '1h' }),
      });
      if (!res.ok) throw new Error('Failed to create Quick Drop');
      const data = await res.json();
      saveRecentRoom(data.room);
      navigate(`/drop/${data.room.code}`);
    } catch (err) {
      showToast(err.message || 'Could not create room', 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // Room Loading & Rendering
  // ---------------------------------------------------------------------------
  async function loadAndRenderRoom(code) {
    appEl.innerHTML = `<div class="empty-state"><h3>Opening roll…</h3><p>Connecting to ${escapeHtml(code)}</p></div>`;
    try {
      const res = await fetch(`/api/rooms/${code}`);
      if (!res.ok) {
        appEl.innerHTML = `
          <div class="empty-state fade-up">
            <h3>This link has expired</h3>
            <p>Passframe rolls automatically delete originals after their timer runs out.</p>
            <div style="margin-top:20px">
              <button class="btn btn-primary" type="button" id="back-home-btn">Start a New Frame</button>
            </div>
          </div>
        `;
        document.getElementById('back-home-btn').addEventListener('click', () => navigate('/'));
        return;
      }

      const data = await res.json();
      state.room = data.room;
      state.sharePath = data.sharePath;
      state.shareUrl = data.shareUrl;
      saveRecentRoom(data.room);

      if (state.isSenderMode && data.room.mode === 'drop') {
        renderSenderView();
      } else {
        renderRoomShell();
        renderRoomContent();
      }

      connectSocket(code);
    } catch {
      showToast('Failed to load room', 'error');
    }
  }

  function getSenderShareUrl() {
    if (!state.room) return '';
    return state.room.mode === 'drop' ? `${state.shareUrl}?sender=1` : state.shareUrl;
  }

  function renderSenderView() {
    const room = state.room;
    appEl.innerHTML = `
      <div class="sender-shell fade-up">
        <p class="eyebrow">QUICK DROP · ${room.code}</p>
        <h1 class="room-title">Send your shots</h1>
        <p class="sender-copy">
          Original full quality, straight from your camera roll. No app install and no phone number shared.
        </p>

        <input
          type="text"
          id="sender-name-input"
          class="text-input"
          placeholder="Your first name (optional)"
          value="${escapeHtml(getSavedName())}"
          maxlength="32"
        />

        <button type="button" class="sender-pick-btn" id="sender-pick-btn">
          <span>＋ Select Photos &amp; Videos</span>
          <small>Max 50 MB each · 500 MB / 100 files per room</small>
        </button>

        <div id="sender-progress" hidden>
          <div class="progress-track"><div class="progress-fill" id="sender-progress-fill"></div></div>
          <div class="progress-label">
            <span id="sender-progress-text">Uploading…</span>
            <span id="sender-progress-pct">0%</span>
          </div>
        </div>

        <div class="sent-list" id="sender-sent-list" ${state.senderSentItems.length ? '' : 'hidden'}>
          <p class="section-label" style="margin-bottom:8px">Delivered in Original Quality</p>
          <div id="sender-sent-rows"></div>
        </div>
      </div>
    `;

    document.getElementById('sender-pick-btn').addEventListener('click', () => {
      const nameVal = document.getElementById('sender-name-input').value;
      saveName(nameVal);
      fileInput.value = '';
      fileInput.click();
    });
  }

  function renderRoomShell() {
    const room = state.room;
    const isDrop = room.mode === 'drop';
    const scanUrl = getSenderShareUrl();
    const qrSrc = `/api/qr?text=${encodeURIComponent(scanUrl)}`;

    const headerHtml = `
      <section class="room-header fade-up">
        <div>
          <p class="eyebrow">${isDrop ? 'QUICK DROP · STRANGER → YOU' : 'TRIP ROLL · GROUP ALBUM'}</p>
          <div class="room-title-row">
            <h1 class="room-title">${escapeHtml(room.title)}</h1>
            <span class="status-pill">
              <span class="dot"></span>
              <span id="live-count-label">${room.liveCount || 1} connected</span>
            </span>
          </div>
          <div class="room-meta-line">
            <span>CODE <strong>${room.code}</strong></span>
            <span>·</span>
            <span id="meta-frame-count"><strong>${room.fileCount}</strong> FRAMES</span>
            <span>·</span>
            <span id="meta-total-size">${formatBytes(room.totalBytes)}</span>
            <span>·</span>
            <span id="expiry-label">${formatRemaining(room.expiresAt)}</span>
          </div>
        </div>
        <div class="room-actions">
          ${!isDrop ? `<button class="btn btn-dark btn-sm" type="button" id="open-qr-btn">Show QR Code</button>` : ''}
          <button class="btn btn-ghost btn-sm" type="button" id="copy-link-btn">Copy Link</button>
          <a class="btn btn-primary btn-sm" id="zip-btn" href="/api/rooms/${room.code}/zip">Download ZIP</a>
        </div>
      </section>
    `;

    const uploadZoneHtml = `
      <div class="upload-zone" id="upload-zone">
        <div class="upload-zone-info">
          <strong>Drop original photos or videos here</strong>
          <span>Zero compression · Max 50 MB/file · 500 MB &amp; 100 files/room</span>
        </div>
        <div class="upload-controls">
          <input
            type="text"
            class="name-mini"
            id="uploader-name-input"
            placeholder="Your name"
            value="${escapeHtml(getSavedName())}"
            maxlength="32"
          />
          <button class="btn btn-dark btn-sm" type="button" id="pick-files-btn">+ Add Files</button>
        </div>
        <div class="progress-bar-wrap" id="room-progress" hidden>
          <div class="progress-track"><div class="progress-fill" id="room-progress-fill"></div></div>
          <div class="progress-label">
            <span id="room-progress-text">Uploading…</span>
            <span id="room-progress-pct">0%</span>
          </div>
        </div>
      </div>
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
              <img src="${qrSrc}" alt="Quick Drop QR Code" />
            </div>
            <p class="mono-code-lg">${room.code}</p>
            <p class="qr-hint">${escapeHtml(scanUrl)}</p>
            <div class="qr-panel-buttons">
              <button class="btn btn-primary" type="button" id="panel-copy-btn">Copy Sender Link</button>
              <a class="btn btn-ghost" href="/drop/${room.code}?sender=1" target="_blank" rel="noopener">Preview Stranger View ↗</a>
            </div>
            <p class="qr-note">
              Keep this tab open. Photos appear live on the right the instant they hit Send.
            </p>
          </aside>
          <div>
            ${uploadZoneHtml}
            <div id="room-content"></div>
          </div>
        </div>
      `;
      document.getElementById('panel-copy-btn').addEventListener('click', () =>
        copyText(scanUrl, 'Sender link copied!')
      );
    } else {
      appEl.innerHTML = `
        ${headerHtml}
        <div class="fade-up delay-1">
          ${uploadZoneHtml}
          <div id="room-content"></div>
        </div>
      `;
      document.getElementById('open-qr-btn').addEventListener('click', openQrModal);
    }

    document.getElementById('copy-link-btn').addEventListener('click', () =>
      copyText(scanUrl, 'Share link copied!')
    );

    const pickBtn = document.getElementById('pick-files-btn');
    const zone = document.getElementById('upload-zone');

    pickBtn.addEventListener('click', () => {
      const nameInput = document.getElementById('uploader-name-input');
      if (nameInput) saveName(nameInput.value);
      fileInput.value = '';
      fileInput.click();
    });

    ['dragenter', 'dragover'].forEach((evt) => {
      zone.addEventListener(evt, (e) => {
        e.preventDefault();
        zone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      zone.addEventListener(evt, (e) => {
        e.preventDefault();
        zone.classList.remove('dragover');
      });
    });
    zone.addEventListener('drop', (e) => {
      if (e.dataTransfer?.files?.length) {
        handleUpload(Array.from(e.dataTransfer.files));
      }
    });
  }

  function renderRoomContent() {
    const room = state.room;
    const contentEl = document.getElementById('room-content');
    if (!room || !contentEl) return;

    // Update header stats
    const countEl = document.getElementById('meta-frame-count');
    const sizeEl = document.getElementById('meta-total-size');
    const zipBtn = document.getElementById('zip-btn');
    if (countEl) countEl.innerHTML = `<strong>${room.fileCount}</strong> FRAMES`;
    if (sizeEl) sizeEl.textContent = formatBytes(room.totalBytes);
    if (zipBtn) {
      zipBtn.style.pointerEvents = room.fileCount > 0 ? 'auto' : 'none';
      zipBtn.style.opacity = room.fileCount > 0 ? '1' : '0.45';
    }

    const filtered = room.files.filter((f) => {
      const matchUser = state.filterContributor === 'all' || f.uploader === state.filterContributor;
      const matchKind = state.filterKind === 'all' || f.kind === state.filterKind;
      return matchUser && matchKind;
    });
    state.filteredFiles = filtered;

    const contributors = room.contributors || [];
    const filterHtml =
      room.files.length > 0
        ? `
          <div class="filter-bar">
            <div class="chip-group">
              <button class="chip ${state.filterKind === 'all' ? 'active' : ''}" data-kind="all">All (${room.files.length})</button>
              <button class="chip ${state.filterKind === 'image' ? 'active' : ''}" data-kind="image">Photos</button>
              <button class="chip ${state.filterKind === 'video' ? 'active' : ''}" data-kind="video">Videos</button>
            </div>
            ${
              contributors.length > 1
                ? `<div class="chip-group">
                    <button class="chip ${state.filterContributor === 'all' ? 'active' : ''}" data-user="all">Everyone</button>
                    ${contributors
                      .map(
                        (u) =>
                          `<button class="chip ${state.filterContributor === u ? 'active' : ''}" data-user="${escapeHtml(u)}">${escapeHtml(u)}</button>`
                      )
                      .join('')}
                  </div>`
                : ''
            }
          </div>
        `
        : '';

    if (room.files.length === 0) {
      contentEl.innerHTML = `
        <div class="empty-state">
          <h3>Waiting for the first frame</h3>
          <p>${
            room.mode === 'drop'
              ? 'Scan the QR code with a phone camera (or click “Preview Stranger View” to test right here).'
              : 'Share the QR code with your group or drag photos into the bar above.'
          }</p>
        </div>
      `;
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
            const preview =
              f.kind === 'video'
                ? `<video src="${f.url}" muted preload="metadata"></video>`
                : f.kind === 'image'
                ? `<img src="${f.url}" alt="${escapeHtml(f.originalName)}" loading="lazy" />`
                : `<div class="frame-file-placeholder"><strong>${ext}</strong><span>${formatBytes(f.size)}</span></div>`;

            return `
              <article class="frame-card" data-lb-idx="${idx}">
                <div class="frame-media">
                  ${preview}
                  <span class="frame-badge">#${num}${f.kind === 'video' ? ' · VIDEO' : ''}</span>
                  <span class="frame-ext">${ext}</span>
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

    contentEl.querySelectorAll('.frame-card').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-stop]')) return;
        openLightbox(Number(card.getAttribute('data-lb-idx')));
      });
    });
  }

  function bindFilterChips(container) {
    container.querySelectorAll('[data-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filterKind = btn.getAttribute('data-kind');
        renderRoomContent();
      });
    });
    container.querySelectorAll('[data-user]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filterContributor = btn.getAttribute('data-user');
        renderRoomContent();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Upload Handling (XHR for real progress bar)
  // ---------------------------------------------------------------------------
  fileInput.addEventListener('change', () => {
    const selected = fileInput.files ? Array.from(fileInput.files) : [];
    fileInput.value = '';
    if (selected.length > 0) {
      handleUpload(selected);
    }
  });

  async function handleUpload(files) {
    if (!state.room || !files.length) return;

    const maxFileBytes = state.networkInfo?.limits?.maxFileBytes || 50 * 1024 * 1024;
    const maxRoomBytes = state.networkInfo?.limits?.maxRoomBytes || 500 * 1024 * 1024;
    const maxRoomFiles = state.networkInfo?.limits?.maxRoomFiles || 100;
    const maxBatchFiles = state.networkInfo?.limits?.maxBatchFiles || 30;

    if (files.length > maxBatchFiles) {
      showToast(`Please select up to ${maxBatchFiles} files at a time.`, 'error');
      return;
    }
    if ((state.room.fileCount || 0) >= maxRoomFiles) {
      showToast(`This room reached its limit of ${maxRoomFiles} files.`, 'error');
      return;
    }
    const oversized = files.filter((f) => (f.size || 0) > maxFileBytes);
    const validFiles = files.filter((f) => (f.size || 0) <= maxFileBytes);
    if (oversized.length > 0) {
      showToast(
        `${oversized.length} file${oversized.length === 1 ? '' : 's'} skipped (over ${Math.round(
          maxFileBytes / (1024 * 1024)
        )} MB limit).`,
        'error'
      );
    }
    if (validFiles.length === 0) return;

    const availableCount = Math.max(0, maxRoomFiles - (state.room.fileCount || 0));
    const batch = validFiles.slice(0, availableCount);
    if (batch.length < validFiles.length) {
      showToast(`Only adding ${batch.length} files to stay within the ${maxRoomFiles}-file room limit.`, 'info');
    }
    if ((state.room.totalBytes || 0) + (batch[0]?.size || 0) > maxRoomBytes) {
      showToast(`Room storage limit (${Math.round(maxRoomBytes / (1024 * 1024))} MB) reached.`, 'error');
      return;
    }
    files = batch;

    const uploaderEl =
      document.getElementById('sender-name-input') ||
      document.getElementById('uploader-name-input');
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

    function onUploadSuccess(res) {
      if (fill) fill.style.width = '100%';
      if (pctEl) pctEl.textContent = '100%';
      state.uploading = false;
      setTimeout(() => {
        if (wrap) wrap.hidden = true;
      }, 600);

      if (state.isSenderMode) {
        state.senderSentItems.unshift(...res.files);
        const listWrap = document.getElementById('sender-sent-list');
        const rows = document.getElementById('sender-sent-rows');
        if (listWrap && rows) {
          listWrap.hidden = false;
          rows.innerHTML = state.senderSentItems
            .map(
              (item) => `
                <div class="sent-item">
                  <span>${escapeHtml(item.originalName)}</span>
                  <span>✓ ${formatBytes(item.size)}</span>
                </div>
              `
            )
            .join('');
        }
        showToast(`Sent ${res.files.length} full-quality ${res.files.length === 1 ? 'frame' : 'frames'}!`, 'success');
      } else {
        state.room = res.room;
        renderRoomContent();
        showToast(`Added ${res.files.length} original ${res.files.length === 1 ? 'frame' : 'frames'}`, 'success');
      }
    }

    state.uploading = true;

    function putFileWithProgress(url, file, contentType, onProgress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', url);
        xhr.setRequestHeader('Content-Type', contentType || 'application/octet-stream');
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable && onProgress) onProgress(e.loaded);
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new Error(`R2 upload failed (HTTP ${xhr.status})`));
        };
        xhr.onerror = () => reject(new Error('Network error uploading to R2 (check CORS policy)'));
        xhr.send(file);
      });
    }

    // Cloud mode (Vercel): upload directly to Cloudflare R2 (if configured) or Vercel Blob
    if (state.networkInfo?.mode === 'cloud') {
      const useR2 = state.networkInfo?.storage === 'r2';
      try {
        const blobMod = useR2 ? null : await import('https://esm.sh/@vercel/blob@3/client');
        const totalBytes = files.reduce((s, f) => s + (f.size || 0), 0) || 1;
        let completedBytes = 0;
        let savedCount = 0;
        let failedCount = 0;
        let lastError = '';

        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const safeName = String(f.name || `frame-${i + 1}`)
            .replace(/[^a-zA-Z0-9._-]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 120) || `frame-${i + 1}`;
          if (text) text.textContent = `Sending ${i + 1} / ${files.length}: ${f.name || safeName}`;

          try {
            let blobUrl = '';
            let downloadUrl = '';
            let storageKey = null;

            if (useR2) {
              const contentType = f.type || 'application/octet-stream';
              const signRes = await fetch(`/api/rooms/${state.room.code}/r2-upload`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  filename: f.name || safeName,
                  contentType,
                  size: f.size || 0,
                }),
              });
              if (!signRes.ok) {
                const errBody = await signRes.json().catch(() => ({}));
                throw new Error(errBody.error || 'Could not get R2 upload URL');
              }
              const signed = await signRes.json();
              await putFileWithProgress(signed.uploadUrl, f, contentType, (loaded) => {
                const pct = Math.min(99, Math.round(((completedBytes + loaded) / totalBytes) * 100));
                if (fill) fill.style.width = `${pct}%`;
                if (pctEl) pctEl.textContent = `${pct}%`;
              });
              blobUrl = signed.publicUrl;
              downloadUrl = signed.publicUrl;
              storageKey = signed.key;
            } else {
              const uniquePrefix = `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`;
              const blob = await blobMod.upload(
                `rooms/${state.room.code}/media/${uniquePrefix}-${safeName}`,
                f,
                {
                  access: 'public',
                  handleUploadUrl: `/api/rooms/${state.room.code}/upload`,
                  onUploadProgress: (evt) => {
                    const loaded = completedBytes + (evt.loaded || 0);
                    const pct = Math.min(99, Math.round((loaded / totalBytes) * 100));
                    if (fill) fill.style.width = `${pct}%`;
                    if (pctEl) pctEl.textContent = `${pct}%`;
                  },
                }
              );
              blobUrl = blob.url;
              downloadUrl = blob.downloadUrl;
            }

            completedBytes += f.size || 0;

            const saveRes = await fetch(`/api/rooms/${state.room.code}/files`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                uploader,
                files: [
                  {
                    originalName: f.name || safeName,
                    mimeType: f.type || 'application/octet-stream',
                    size: f.size || 0,
                    width: dims[i]?.w || 0,
                    height: dims[i]?.h || 0,
                    blobUrl,
                    downloadUrl,
                    storageKey,
                  },
                ],
              }),
            });

            if (!saveRes.ok) {
              const errBody = await saveRes.json().catch(() => ({}));
              throw new Error(errBody.error || 'Could not save upload metadata');
            }

            const data = await saveRes.json();
            savedCount += data.files.length;

            if (state.isSenderMode) {
              state.senderSentItems.unshift(...data.files);
              const listWrap = document.getElementById('sender-sent-list');
              const rows = document.getElementById('sender-sent-rows');
              if (listWrap && rows) {
                listWrap.hidden = false;
                rows.innerHTML = state.senderSentItems
                  .map(
                    (item) => `
                      <div class="sent-item">
                        <span>${escapeHtml(item.originalName)}</span>
                        <span>✓ ${formatBytes(item.size)}</span>
                      </div>
                    `
                  )
                  .join('');
              }
            } else {
              state.room = data.room;
              renderRoomContent();
            }
          } catch (fileErr) {
            failedCount++;
            lastError = fileErr.message || 'Upload failed';
            console.error('Failed uploading file:', f.name, fileErr);
          }
        }

        state.uploading = false;
        if (fill) fill.style.width = '100%';
        if (pctEl) pctEl.textContent = '100%';
        setTimeout(() => {
          if (wrap) wrap.hidden = true;
        }, 600);

        if (savedCount > 0 && failedCount === 0) {
          showToast(
            `${state.isSenderMode ? 'Sent' : 'Added'} ${savedCount} full-quality ${savedCount === 1 ? 'frame' : 'frames'}!`,
            'success'
          );
        } else if (savedCount > 0 && failedCount > 0) {
          showToast(`Uploaded ${savedCount}, failed ${failedCount} (${lastError})`, 'error');
        } else {
          showToast(lastError || 'Upload failed. Please try again.', 'error');
        }
      } catch (err) {
        state.uploading = false;
        if (wrap) wrap.hidden = true;
        showToast(err.message || 'Upload failed. Please try again.', 'error');
      }
      return;
    }

    // Local mode (node server.js): standard multipart upload
    const formData = new FormData();
    formData.append('uploader', uploader);
    formData.append('widths', JSON.stringify(dims.map((d) => d.w)));
    formData.append('heights', JSON.stringify(dims.map((d) => d.h)));
    files.forEach((f) => formData.append('files', f));

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/rooms/${state.room.code}/files`);

    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
      if (fill) fill.style.width = `${pct}%`;
      if (pctEl) pctEl.textContent = `${pct}%`;
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onUploadSuccess(JSON.parse(xhr.responseText));
      } else {
        state.uploading = false;
        if (wrap) wrap.hidden = true;
        showToast('Upload failed. Please try again.', 'error');
      }
    };

    xhr.onerror = () => {
      state.uploading = false;
      if (wrap) wrap.hidden = true;
      showToast('Network error during upload', 'error');
    };

    xhr.send(formData);
  }

  // ---------------------------------------------------------------------------
  // Modals
  // ---------------------------------------------------------------------------
  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.hidden = false;
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
  });

  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.hidden = true;
    });
  });

  // Expiry segmented buttons
  document.querySelectorAll('#expiry-segmented .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#expiry-segmented .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.selectedExpiry = btn.getAttribute('data-expiry');
    });
  });

  // Trip Roll creation
  document.getElementById('create-trip-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('trip-title-input').value.trim();
    const name = document.getElementById('trip-name-input').value.trim();
    if (name) saveName(name);

    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'trip',
          title: title || 'Untitled Trip Roll',
          expiry: state.selectedExpiry,
        }),
      });
      if (!res.ok) throw new Error('Could not create Trip Roll');
      const data = await res.json();
      closeModal('trip-modal');
      document.getElementById('trip-title-input').value = '';
      saveRecentRoom(data.room);
      navigate(`/trip/${data.room.code}`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  function openQrModal() {
    if (!state.room) return;
    const url = getSenderShareUrl();
    document.getElementById('qr-modal-title').textContent = state.room.title;
    document.getElementById('qr-modal-img').src = `/api/qr?text=${encodeURIComponent(url)}`;
    document.getElementById('qr-modal-code').textContent = state.room.code;
    document.getElementById('qr-modal-url').textContent = url;
    document.getElementById('qr-modal-open-tab').href = url;
    document.getElementById('qr-modal-copy').onclick = () => copyText(url, 'Trip Roll link copied!');
    openModal('qr-modal');
  }

  // ---------------------------------------------------------------------------
  // Lightbox
  // ---------------------------------------------------------------------------
  function openLightbox(idx) {
    if (idx < 0 || idx >= state.filteredFiles.length) return;
    state.lightboxIndex = idx;
    const file = state.filteredFiles[idx];
    const lb = document.getElementById('lightbox');
    lb.hidden = false;

    document.getElementById('lb-index').textContent = `${String(idx + 1).padStart(2, '0')} / ${String(
      state.filteredFiles.length
    ).padStart(2, '0')}`;
    document.getElementById('lb-filename').textContent = file.originalName;
    document.getElementById('lb-download').href = file.downloadUrl;
    document.getElementById('lb-download').setAttribute('download', file.originalName);

    const dims = file.width && file.height ? ` · ${file.width}×${file.height}` : '';
    document.getElementById('lb-specs').textContent = `${getExt(file.originalName)} · ${formatBytes(file.size)}${dims}`;
    document.getElementById('lb-uploader').textContent = `FROM ${file.uploader.toUpperCase()}`;

    const wrap = document.getElementById('lb-media-wrap');
    if (file.kind === 'video') {
      wrap.innerHTML = `<video src="${file.url}" controls autoplay playsinline></video>`;
    } else if (file.kind === 'image') {
      wrap.innerHTML = `<img src="${file.url}" alt="${escapeHtml(file.originalName)}" />`;
    } else {
      wrap.innerHTML = `<div style="text-align:center"><p style="font-size:1.2rem">${escapeHtml(file.originalName)}</p><a class="btn btn-light" href="${file.downloadUrl}" download>Download Original</a></div>`;
    }
  }

  function closeLightbox() {
    document.getElementById('lightbox').hidden = true;
    document.getElementById('lb-media-wrap').innerHTML = '';
    state.lightboxIndex = -1;
  }

  document.getElementById('lb-close').addEventListener('click', closeLightbox);
  document.getElementById('lb-prev').addEventListener('click', () => {
    if (state.lightboxIndex > 0) openLightbox(state.lightboxIndex - 1);
  });
  document.getElementById('lb-next').addEventListener('click', () => {
    if (state.lightboxIndex < state.filteredFiles.length - 1) openLightbox(state.lightboxIndex + 1);
  });
  document.getElementById('lb-delete').addEventListener('click', async () => {
    const file = state.filteredFiles[state.lightboxIndex];
    if (!file || !state.room) return;
    const res = await fetch(`/api/rooms/${state.room.code}/files/${file.id}`, { method: 'DELETE' });
    if (res.ok) {
      showToast('Frame deleted', 'info');
      state.room.files = state.room.files.filter((f) => f.id !== file.id);
      state.room.fileCount = state.room.files.length;
      state.room.totalBytes = state.room.files.reduce((s, f) => s + (f.size || 0), 0);
      closeLightbox();
      renderRoomContent();
    }
  });

  document.addEventListener('keydown', (e) => {
    const lb = document.getElementById('lightbox');
    if (lb.hidden) return;
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowLeft' && state.lightboxIndex > 0) openLightbox(state.lightboxIndex - 1);
    if (e.key === 'ArrowRight' && state.lightboxIndex < state.filteredFiles.length - 1) {
      openLightbox(state.lightboxIndex + 1);
    }
  });

  // Register Service Worker for PWA installability
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // Boot
  loadNetworkInfo();
  route();
})();
