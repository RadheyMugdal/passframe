// Direct Beam — Peer-to-Peer WebRTC DataChannel file & text transfer (DTLS end-to-end encrypted).
// Files stream directly between devices in 64 KB chunks and never touch R2 or Vercel storage.
window.PassframeP2P = (() => {
  const CHUNK_SIZE = 64 * 1024;
  const MAX_BUFFERED = 4 * 1024 * 1024;
  const ICE_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ],
  };

  let active = null;

  function stop() {
    if (!active) return;
    active.stopped = true;
    if (active.pollTimer) clearInterval(active.pollTimer);
    try { active.dc?.close(); } catch {}
    try { active.pc?.close(); } catch {}
    if (active.receivedUrls) {
      active.receivedUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch {} });
    }
    active = null;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function mount(appEl, code, isPeer, { onFallback, showToast, copyText }) {
    stop();
    const role = isPeer ? 'peer' : 'host';
    const session = {
      code,
      role,
      stopped: false,
      pollTimer: null,
      after: 0,
      pc: null,
      dc: null,
      incoming: null,
      receivedUrls: [],
      sending: false,
    };
    active = session;

    const peerUrl = `${window.location.origin}/beam/${code}?peer=1`;

    appEl.innerHTML = `
      <section class="room-header fade-up">
        <div>
          <p class="eyebrow">DIRECT BEAM · P2P WEBRTC · NO SERVER STORAGE</p>
          <div class="room-title-row">
            <h1 class="room-title">Direct Beam</h1>
            <span class="status-pill" id="beam-status-pill"><span class="dot"></span><span id="beam-status-text">${isPeer ? 'Connecting…' : 'Waiting for device…'}</span></span>
            <span class="e2ee-badge">E2EE · DTLS</span>
          </div>
          <div class="room-meta-line">
            <span>CODE <strong>${escapeHtml(code)}</strong></span><span>·</span>
            <span>NO SIZE LIMIT</span><span>·</span>
            <span>DEVICE-TO-DEVICE</span>
          </div>
        </div>
        <div class="room-actions">
          <button class="btn btn-ghost btn-sm" type="button" id="beam-fallback-btn">Use Quick Drop Instead</button>
        </div>
      </section>

      <div class="beam-layout fade-up delay-1">
        ${
          !isPeer
            ? `<aside class="qr-panel" id="beam-qr-panel">
                <p class="eyebrow" style="margin-bottom:10px">SCAN TO CONNECT DIRECTLY</p>
                <div class="qr-frame">
                  <span class="reticle tl"></span><span class="reticle tr"></span>
                  <span class="reticle bl"></span><span class="reticle br"></span>
                  <img id="beam-qr-img" alt="Direct Beam QR Code" />
                </div>
                <p class="mono-code-lg">${escapeHtml(code)}</p>
                <p class="qr-hint">${escapeHtml(peerUrl)}</p>
                <div class="qr-panel-buttons">
                  <button class="btn btn-primary" type="button" id="beam-copy-btn">Copy Beam Link</button>
                  <a class="btn btn-ghost" href="${escapeHtml(peerUrl)}" target="_blank" rel="noopener">Test in New Tab ↗</a>
                </div>
                <p class="qr-note">Keep both screens open during transfer. Files never touch our servers.</p>
              </aside>`
            : ''
        }

        <div class="beam-main">
          <div class="upload-zone" id="beam-dropzone">
            <div class="upload-zone-info">
              <strong id="beam-zone-title">${isPeer ? 'Connecting to sender…' : 'Waiting for the other device to scan…'}</strong>
              <span>Unlimited file size · Streamed direct in 64 KB encrypted chunks</span>
            </div>
            <div class="upload-controls">
              <input type="file" id="beam-file-input" multiple hidden />
              <button class="btn btn-dark btn-sm" type="button" id="beam-pick-btn" disabled>+ Send Files</button>
            </div>
            <div class="progress-bar-wrap" id="beam-progress" hidden>
              <div class="progress-track"><div class="progress-fill" id="beam-progress-fill"></div></div>
              <div class="progress-label"><span id="beam-progress-text">Transferring…</span><span id="beam-progress-pct">0%</span></div>
            </div>
          </div>

          <section class="notes-panel">
            <div class="notes-head">
              <strong>Beam Text / Link</strong>
              <span style="font-size:0.78rem;color:var(--ink-muted)">Instant E2EE message</span>
            </div>
            <form class="note-form" id="beam-note-form">
              <input type="text" class="note-input" id="beam-note-input" placeholder="Send a link, Wi-Fi password, or note directly…" maxlength="4000" disabled />
              <button class="btn btn-ghost btn-sm" type="submit" id="beam-note-btn" disabled>Beam Text</button>
            </form>
            <div class="note-list" id="beam-note-list"></div>
          </section>

          <div id="beam-files-wrap">
            <div class="empty-state" id="beam-empty">
              <h3>Ready to beam directly</h3>
              <p>Keep both devices open on this page. Once connected, drop any photo, 4K video, or PDF — zero cloud storage used.</p>
            </div>
            <div class="gallery-grid" id="beam-gallery"></div>
          </div>
        </div>
      </div>
    `;

    const statusText = document.getElementById('beam-status-text');
    const statusPill = document.getElementById('beam-status-pill');
    const zoneTitle = document.getElementById('beam-zone-title');
    const pickBtn = document.getElementById('beam-pick-btn');
    const fileInput = document.getElementById('beam-file-input');
    const noteInput = document.getElementById('beam-note-input');
    const noteBtn = document.getElementById('beam-note-btn');
    const progWrap = document.getElementById('beam-progress');
    const progFill = document.getElementById('beam-progress-fill');
    const progText = document.getElementById('beam-progress-text');
    const progPct = document.getElementById('beam-progress-pct');

    document.getElementById('beam-fallback-btn').addEventListener('click', () => {
      stop();
      onFallback();
    });

    if (!isPeer) {
      document.getElementById('beam-copy-btn')?.addEventListener('click', () => copyText(peerUrl, 'Direct Beam link copied!'));
      window.PassframeCrypto.makeQrDataUrl(peerUrl)
        .then((url) => { const img = document.getElementById('beam-qr-img'); if (img) img.src = url; })
        .catch(() => {});
    }

    function setConnected(ok, msg) {
      if (statusText) statusText.textContent = msg;
      if (statusPill) statusPill.classList.toggle('connected', ok);
      if (pickBtn) pickBtn.disabled = !ok;
      if (noteInput) noteInput.disabled = !ok;
      if (noteBtn) noteBtn.disabled = !ok;
      if (zoneTitle) zoneTitle.textContent = ok ? 'Connected directly (P2P E2EE) — drop files' : msg;
    }

    function addTextItem(text, fromMe) {
      const list = document.getElementById('beam-note-list');
      if (!list) return;
      const item = document.createElement('div');
      item.className = 'note-item';
      item.innerHTML = `<div style="min-width:0;flex:1"><p class="note-text">${escapeHtml(text)}</p><span class="note-meta">${fromMe ? 'Sent by you' : 'Received directly'}</span></div><button class="btn btn-ghost btn-sm" type="button">Copy</button>`;
      item.querySelector('button').addEventListener('click', () => copyText(text, 'Copied!'));
      list.prepend(item);
    }

    function addFileCard(name, mimeType, size, url, fromMe) {
      document.getElementById('beam-empty')?.remove();
      const gallery = document.getElementById('beam-gallery');
      if (!gallery) return;
      const isImg = String(mimeType || '').startsWith('image/');
      const isVid = String(mimeType || '').startsWith('video/');
      const ext = name.includes('.') ? name.split('.').pop().toUpperCase().slice(0, 5) : 'FILE';
      const card = document.createElement('article');
      card.className = 'frame-card';
      const media = isImg
        ? `<img src="${url}" alt="${escapeHtml(name)}" />`
        : isVid
        ? `<video src="${url}" controls muted preload="metadata"></video>`
        : `<div class="frame-file-placeholder"><strong>${escapeHtml(ext)}</strong><span>${formatBytes(size)}</span></div>`;
      card.innerHTML = `
        <div class="frame-media">${media}<span class="frame-badge">${fromMe ? 'SENT' : 'RECEIVED'}</span><span class="frame-ext">${escapeHtml(ext)}</span></div>
        <div class="frame-footer">
          <div class="frame-info"><span class="frame-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span><span class="frame-meta">${formatBytes(size)} · P2P</span></div>
          <a class="frame-dl" href="${url}" download="${escapeHtml(name)}" title="Save file">↓</a>
        </div>`;
      gallery.prepend(card);
    }

    async function sendSignal(type, payload = null) {
      if (session.stopped) return;
      await fetch(`/api/p2p/${code}?role=${role}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, payload }),
      }).catch(() => {});
    }

    function attachChannel(dc) {
      session.dc = dc;
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = MAX_BUFFERED / 2;

      dc.onopen = () => {
        setConnected(true, 'Connected directly (P2P)');
        showToast('Direct P2P connection established!', 'success');
      };
      dc.onclose = () => {
        if (!session.stopped) setConnected(false, 'Disconnected — refresh to reconnect');
      };
      dc.onmessage = (evt) => {
        if (typeof evt.data === 'string') {
          let msg;
          try { msg = JSON.parse(evt.data); } catch { return; }
          if (msg.type === 'text') {
            addTextItem(msg.text, false);
            showToast('Received a beamed note!', 'success');
          } else if (msg.type === 'file-meta') {
            session.incoming = {
              name: msg.name || 'file',
              mimeType: msg.mimeType || 'application/octet-stream',
              size: Number(msg.size) || 0,
              received: 0,
              chunks: [],
            };
            if (progWrap) progWrap.hidden = false;
            if (progText) progText.textContent = `Receiving ${session.incoming.name}…`;
            if (progFill) progFill.style.width = '0%';
            if (progPct) progPct.textContent = '0%';
          } else if (msg.type === 'file-end' && session.incoming) {
            const inc = session.incoming;
            session.incoming = null;
            const blob = new Blob(inc.chunks, { type: inc.mimeType });
            const url = URL.createObjectURL(blob);
            session.receivedUrls.push(url);
            addFileCard(inc.name, inc.mimeType, inc.size || blob.size, url, false);
            if (progWrap) progWrap.hidden = true;
            showToast(`Received ${inc.name}!`, 'success');
          }
          return;
        }
        if (session.incoming) {
          const buf = evt.data;
          session.incoming.chunks.push(buf);
          session.incoming.received += buf.byteLength;
          const pct = session.incoming.size
            ? Math.min(100, Math.round((session.incoming.received / session.incoming.size) * 100))
            : 100;
          if (progFill) progFill.style.width = `${pct}%`;
          if (progPct) progPct.textContent = `${pct}%`;
        }
      };
    }

    async function sendFiles(files) {
      if (!session.dc || session.dc.readyState !== 'open' || session.sending) return;
      session.sending = true;
      try {
        for (const file of files) {
          const mimeType = file.type || 'application/octet-stream';
          session.dc.send(JSON.stringify({ type: 'file-meta', name: file.name, mimeType, size: file.size }));
          if (progWrap) progWrap.hidden = false;
          if (progText) progText.textContent = `Beaming ${file.name}…`;

          let offset = 0;
          while (offset < file.size) {
            if (session.dc.bufferedAmount > MAX_BUFFERED) {
              await new Promise((resolve) => {
                session.dc.onbufferedamountlow = () => { session.dc.onbufferedamountlow = null; resolve(); };
              });
            }
            const slice = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
            session.dc.send(slice);
            offset += slice.byteLength;
            const pct = Math.min(100, Math.round((offset / (file.size || 1)) * 100));
            if (progFill) progFill.style.width = `${pct}%`;
            if (progPct) progPct.textContent = `${pct}%`;
          }
          session.dc.send(JSON.stringify({ type: 'file-end' }));
          const localUrl = URL.createObjectURL(file);
          session.receivedUrls.push(localUrl);
          addFileCard(file.name, mimeType, file.size, localUrl, true);
        }
        showToast(`Beamed ${files.length} file${files.length === 1 ? '' : 's'} directly!`, 'success');
      } catch (err) {
        showToast(err.message || 'Transfer interrupted', 'error');
      } finally {
        session.sending = false;
        setTimeout(() => { if (progWrap) progWrap.hidden = true; }, 600);
      }
    }

    pickBtn.addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });
    fileInput.addEventListener('change', () => {
      const files = fileInput.files ? Array.from(fileInput.files) : [];
      fileInput.value = '';
      if (files.length) sendFiles(files);
    });
    const dz = document.getElementById('beam-dropzone');
    ['dragenter', 'dragover'].forEach((e) => dz.addEventListener(e, (ev) => { ev.preventDefault(); dz.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach((e) => dz.addEventListener(e, (ev) => { ev.preventDefault(); dz.classList.remove('dragover'); }));
    dz.addEventListener('drop', (ev) => {
      if (ev.dataTransfer?.files?.length) sendFiles(Array.from(ev.dataTransfer.files));
    });

    document.getElementById('beam-note-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = noteInput.value.trim();
      if (!text || !session.dc || session.dc.readyState !== 'open') return;
      session.dc.send(JSON.stringify({ type: 'text', text }));
      addTextItem(text, true);
      noteInput.value = '';
    });

    // Build RTCPeerConnection
    const pc = new RTCPeerConnection(ICE_CONFIG);
    session.pc = pc;
    pc.onicecandidate = (e) => {
      if (e.candidate) sendSignal('candidate', e.candidate.toJSON());
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        setConnected(false, 'Direct connection blocked by network — use Quick Drop');
        showToast('Strict network blocked P2P. Tap “Use Quick Drop Instead”.', 'error');
      }
    };

    if (isPeer) {
      pc.ondatachannel = (e) => attachChannel(e.channel);
      await sendSignal('ready');
    } else {
      const dc = pc.createDataChannel('passframe-beam', { ordered: true });
      attachChannel(dc);
    }

    // Poll ephemeral Upstash Redis signaling mailbox
    let offerSent = false;
    session.pollTimer = setInterval(async () => {
      if (session.stopped) return;
      try {
        const res = await fetch(`/api/p2p/${code}?role=${role}&after=${session.after}`, { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        session.after = data.nextIndex || session.after;
        for (const msg of data.messages || []) {
          if (msg.type === 'ready' && !isPeer && !offerSent) {
            offerSent = true;
            setConnected(false, 'Device joined — establishing direct link…');
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await sendSignal('offer', pc.localDescription.toJSON());
          } else if (msg.type === 'offer' && isPeer) {
            await pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await sendSignal('answer', pc.localDescription.toJSON());
          } else if (msg.type === 'answer' && !isPeer) {
            await pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
          } else if (msg.type === 'candidate' && msg.payload) {
            try { await pc.addIceCandidate(new RTCIceCandidate(msg.payload)); } catch {}
          }
        }
      } catch {}
    }, 1000);
  }

  return { mount, stop };
})();
