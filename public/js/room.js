(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const params = new URLSearchParams(location.search);
  const roomId = (params.get('id') || '').toUpperCase();
  if (!roomId) location.replace('/');

  const MAX_FILE_BYTES = 5 * 1024 * 1024;
  const RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const state = { audio: true, video: true, sharing: false };
  const peers = new Map(); // socketId -> { pc, user, media, stream, audioSender, videoSender, pending }
  let me = null;
  let socket = null;
  let selfId = null;
  let cryptoKey = null;
  let passphrase = '';
  let localStream = null;
  let cameraTrack = null;
  let micTrack = null;
  let screenTrack = null;

  // ---------- Encryption: AES-GCM, key derived from the meeting passphrase ----------
  const toB64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  };

  const fromB64 = (b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };

  async function deriveKey(pass) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode('meetsphere:' + roomId), iterations: 150000, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function seal(data) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, data);
    return { iv: toB64(iv), ct: toB64(ct) };
  }

  function open(sealed) {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(sealed.iv) }, cryptoKey, fromB64(sealed.ct));
  }

  // ---------- UI helpers ----------
  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    $('#toasts').appendChild(t);
    setTimeout(() => t.classList.add('out'), 2600);
    setTimeout(() => t.remove(), 3000);
  }

  const initials = (name) => (name || '?').split(' ').filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

  function updateCount() {
    const n = $('#grid').children.length;
    $('#count').textContent = `${n} in meeting`;
  }

  function currentVideoTrack() {
    return screenTrack || cameraTrack;
  }

  function ensureTile(key, name, color, isLocal) {
    let tile = document.getElementById('tile-' + key);
    if (!tile) {
      tile = document.createElement('div');
      tile.id = 'tile-' + key;
      tile.className = 'tile';
      tile.innerHTML = `
        <video autoplay playsinline ${isLocal ? 'muted' : ''}></video>
        <div class="avatar-big"></div>
        <div class="tile-bar"><span class="tile-name"></span><span class="tile-icons"></span></div>`;
      $('#grid').appendChild(tile);
    }
    tile.querySelector('.tile-name').textContent = name + (isLocal ? ' (You)' : '');
    const av = tile.querySelector('.avatar-big');
    av.textContent = initials(name);
    av.style.background = `linear-gradient(135deg, ${color || '#6366f1'}, #ec4899)`;
    updateCount();
    return tile;
  }

  function paintTile(tile, media) {
    tile.classList.toggle('cam-off', !media.video && !media.sharing);
    tile.classList.toggle('is-sharing', !!media.sharing);
    tile.querySelector('.tile-icons').textContent =
      (media.audio ? '' : '🔇 ') + (media.video ? '' : '🚫 ') + (media.sharing ? '🖥️' : '');
  }

  function removeTile(key) {
    document.getElementById('tile-' + key)?.remove();
    updateCount();
  }

  function renderLocal() {
    const tile = ensureTile('local', me.displayName, me.avatarColor, true);
    const video = tile.querySelector('video');
    const track = currentVideoTrack();
    video.srcObject = track ? new MediaStream([track]) : null;
    paintTile(tile, state);
  }

  function renderPeer(id) {
    const p = peers.get(id);
    if (!p) return;
    const tile = ensureTile(id, p.user?.displayName || 'Guest', p.user?.avatarColor, false);
    tile.querySelector('video').srcObject = p.stream;
    paintTile(tile, p.media);
  }

  function updateControlButtons() {
    const mic = $('#btn-mic');
    const cam = $('#btn-cam');
    const share = $('#btn-share');
    mic.classList.toggle('off', !state.audio);
    mic.querySelector('.ico').textContent = state.audio ? '🎙️' : '🔇';
    cam.classList.toggle('off', !state.video);
    cam.querySelector('.ico').textContent = state.video ? '📷' : '🚫';
    share.classList.toggle('active', state.sharing);
  }

  function emitMedia() {
    socket?.emit('media-state', { audio: state.audio, video: state.video, sharing: state.sharing });
  }

  function afterLocalChange() {
    updateControlButtons();
    renderLocal();
    emitMedia();
  }

  // ---------- WebRTC (mesh: every participant connects to every other one) ----------
  function mediaOf(user) {
    return user
      ? { audio: user.audio, video: user.video, sharing: user.sharing }
      : { audio: true, video: true, sharing: false };
  }

  function addPeer(id, user) {
    if (peers.has(id)) {
      const existing = peers.get(id);
      if (user) {
        existing.user = user;
        existing.media = mediaOf(user);
        renderPeer(id);
      }
      return existing;
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const stream = new MediaStream();
    // Same order on both sides (audio, then video) so the connection negotiates cleanly
    const audioSender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender;
    const videoSender = pc.addTransceiver('video', { direction: 'sendrecv' }).sender;
    audioSender.replaceTrack(micTrack).catch(() => {});
    videoSender.replaceTrack(currentVideoTrack()).catch(() => {});

    const peer = { pc, user, media: mediaOf(user), stream, audioSender, videoSender, pending: [] };
    peers.set(id, peer);

    pc.onicecandidate = (e) => {
      if (e.candidate) socket.emit('signal', { to: id, data: { candidate: e.candidate } });
    };
    pc.ontrack = (e) => {
      if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
      renderPeer(id);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        toast(`Connection with ${peer.user?.displayName || 'a participant'} failed`);
      }
    };

    renderPeer(id);
    return peer;
  }

  function removePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    p.pc.close();
    peers.delete(id);
    removeTile(id);
  }

  async function callPeer(id) {
    const p = peers.get(id);
    const offer = await p.pc.createOffer();
    await p.pc.setLocalDescription(offer);
    socket.emit('signal', { to: id, data: { description: p.pc.localDescription } });
  }

  async function onSignal({ from, data }) {
    const p = peers.get(from) || addPeer(from, null);
    try {
      if (data.description) {
        await p.pc.setRemoteDescription(data.description);
        for (const c of p.pending.splice(0)) await p.pc.addIceCandidate(c).catch(() => {});
        if (data.description.type === 'offer') {
          await p.pc.setLocalDescription(await p.pc.createAnswer());
          socket.emit('signal', { to: from, data: { description: p.pc.localDescription } });
        }
      } else if (data.candidate) {
        if (p.pc.remoteDescription) await p.pc.addIceCandidate(data.candidate).catch(() => {});
        else p.pending.push(data.candidate);
      }
    } catch (err) {
      console.warn('Signalling error', err);
    }
  }

  async function replaceOutgoingVideo(track) {
    await Promise.all([...peers.values()].map((p) => p.videoSender.replaceTrack(track).catch(() => {})));
  }

  // ---------- Camera, microphone and screen sharing ----------
  async function startShare() {
    if (!navigator.mediaDevices?.getDisplayMedia) return toast('Screen sharing is not supported in this browser');
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      screenTrack = stream.getVideoTracks()[0];
      screenTrack.addEventListener('ended', stopShare);
      state.sharing = true;
      await replaceOutgoingVideo(screenTrack);
      afterLocalChange();
      toast('You are sharing your screen');
    } catch {
      toast('Screen share was cancelled');
    }
  }

  async function stopShare() {
    if (!state.sharing) return;
    screenTrack?.stop();
    screenTrack = null;
    state.sharing = false;
    await replaceOutgoingVideo(cameraTrack);
    afterLocalChange();
  }

  async function startMeeting() {
    cryptoKey = await deriveKey(passphrase);
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch {
      toast('Camera or microphone not available. You can still chat and share files.');
      localStream = null;
    }
    cameraTrack = localStream?.getVideoTracks()[0] || null;
    micTrack = localStream?.getAudioTracks()[0] || null;
    state.audio = !!micTrack;
    state.video = !!cameraTrack;
    updateControlButtons();
    renderLocal();
    connect();
  }

  // ---------- Signalling connection ----------
  function connect() {
    socket = io({ reconnection: false });

    socket.on('connect', () => {
      socket.emit('join-room', { roomId }, (res) => {
        if (!res.ok) {
          alert(res.error);
          return location.replace('/');
        }
        selfId = res.selfId;
        $('#room-name').textContent = res.room.name;
        res.existing.forEach(({ socketId, user }) => {
          addPeer(socketId, user);
          callPeer(socketId);
        });
        emitMedia();
        toast(`Joined "${res.room.name}"`);
      });
    });

    socket.on('connect_error', (err) => toast('Could not connect: ' + err.message));
    socket.on('disconnect', () => toast('Disconnected from the meeting. Reload to rejoin.'));

    socket.on('peer-joined', ({ socketId, user }) => {
      addPeer(socketId, user);
      toast(`${user.displayName} joined`);
    });
    socket.on('peer-left', ({ socketId }) => removePeer(socketId));
    socket.on('signal', onSignal);
    socket.on('media-state', ({ socketId, audio, video, sharing }) => {
      const p = peers.get(socketId);
      if (!p) return;
      p.media = { audio, video, sharing };
      renderPeer(socketId);
    });
    socket.on('chat', onChat);
    socket.on('file', onFile);
    socket.on('draw', drawStroke);
    socket.on('board-clear', clearBoard);
  }

  // ---------- Encrypted chat ----------
  function appendMessage({ fromId, user, text, at, notice = false }) {
    const list = $('#chat-list');
    const el = document.createElement('div');
    if (notice) {
      el.className = 'notice';
      el.textContent = text;
    } else {
      el.className = 'msg' + (fromId === selfId ? ' mine' : '');
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = `${user.displayName} · ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      const body = document.createElement('div');
      body.textContent = text;
      el.append(who, body);
    }
    list.appendChild(el);
    list.scrollTop = list.scrollHeight;
  }

  async function onChat({ from, user, at, payload }) {
    try {
      const { text } = JSON.parse(dec.decode(await open(payload)));
      appendMessage({ fromId: from, user, text, at });
    } catch {
      appendMessage({ text: `🔒 A message from ${user.displayName} could not be decrypted. Check the passphrase.`, notice: true });
    }
  }

  // ---------- Encrypted file sharing ----------
  async function sendFile(file) {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) return toast('File is larger than 5 MB');
    toast('Encrypting and sending file…');
    const meta = await seal(enc.encode(JSON.stringify({ name: file.name, type: file.type, size: file.size })));
    const body = await seal(await file.arrayBuffer());
    socket.emit('file', { meta, body });
  }

  function appendFile({ fromId, user, at, info, url }) {
    const list = $('#file-list');
    const item = document.createElement('div');
    item.className = 'file-item';
    const left = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = info.name;
    const sub = document.createElement('small');
    sub.textContent = `${(info.size / 1024).toFixed(1)} KB · from ${fromId === selfId ? 'you' : user.displayName}`;
    left.append(name, sub);
    const link = document.createElement('a');
    link.href = url;
    link.download = info.name;
    link.textContent = 'Download';
    item.append(left, link);
    list.prepend(item);
  }

  async function onFile({ from, user, at, meta, body }) {
    try {
      const info = JSON.parse(dec.decode(await open(meta)));
      const bytes = await open(body);
      const url = URL.createObjectURL(new Blob([bytes], { type: info.type || 'application/octet-stream' }));
      appendFile({ fromId: from, user, at, info, url });
    } catch {
      toast('A file could not be decrypted. Check the passphrase.');
    }
  }

  // ---------- Whiteboard ----------
  const board = $('#board');
  const ctx = board.getContext('2d');
  board.width = 1600;
  board.height = 900;
  clearBoard(false);

  function clearBoard(broadcast = false) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, board.width, board.height);
    if (broadcast) socket?.emit('board-clear');
  }

  function drawStroke(s) {
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.size;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(s.x0 * board.width, s.y0 * board.height);
    ctx.lineTo(s.x1 * board.width, s.y1 * board.height);
    ctx.stroke();
  }

  let drawing = false;
  let last = null;
  const boardPos = (e) => {
    const r = board.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };

  board.addEventListener('pointerdown', (e) => {
    drawing = true;
    last = boardPos(e);
    board.setPointerCapture(e.pointerId);
  });
  board.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = boardPos(e);
    const stroke = { x0: last.x, y0: last.y, x1: p.x, y1: p.y, color: $('#pen-color').value, size: Number($('#pen-size').value) };
    drawStroke(stroke);
    socket?.emit('draw', stroke);
    last = p;
  });
  const stopDrawing = () => { drawing = false; };
  board.addEventListener('pointerup', stopDrawing);
  board.addEventListener('pointercancel', stopDrawing);

  // ---------- Controls ----------
  $('#btn-mic').addEventListener('click', () => {
    if (!micTrack) return toast('No microphone detected');
    state.audio = !state.audio;
    micTrack.enabled = state.audio;
    afterLocalChange();
  });

  $('#btn-cam').addEventListener('click', () => {
    if (!cameraTrack) return toast('No camera detected');
    state.video = !state.video;
    cameraTrack.enabled = state.video;
    afterLocalChange();
  });

  $('#btn-share').addEventListener('click', () => (state.sharing ? stopShare() : startShare()));
  $('#btn-board').addEventListener('click', () => $('#board-view').classList.toggle('hidden'));
  $('#board-close').addEventListener('click', () => $('#board-view').classList.add('hidden'));
  $('#board-clear').addEventListener('click', () => clearBoard(true));
  $('#btn-side').addEventListener('click', () => $('#side').classList.toggle('open'));
  $('#side-close').addEventListener('click', () => $('#side').classList.remove('open'));

  document.querySelectorAll('.side-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.side-tab').forEach((b) => b.classList.toggle('active', b === btn));
      $('#pane-chat').classList.toggle('hidden', btn.dataset.tab !== 'chat');
      $('#pane-files').classList.toggle('hidden', btn.dataset.tab !== 'files');
    });
  });

  $('#chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#chat-input').value.trim();
    if (!text || !socket) return;
    const payload = await seal(enc.encode(JSON.stringify({ text })));
    socket.emit('chat', payload);
    $('#chat-input').value = '';
  });

  $('#file-pick').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (e) => {
    sendFile(e.target.files[0]);
    e.target.value = '';
  });
  const drop = $('#file-drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('drag');
    sendFile(e.dataTransfer.files[0]);
  });

  $('#copy-code').textContent = roomId;
  $('#copy-code').addEventListener('click', () => {
    navigator.clipboard?.writeText(roomId).then(() => toast('Meeting code copied'));
  });

  $('#btn-leave').addEventListener('click', () => {
    socket?.emit('leave-room');
    socket?.disconnect();
    localStream?.getTracks().forEach((t) => t.stop());
    screenTrack?.stop();
    peers.forEach((p) => p.pc.close());
    location.href = '/';
  });

  // ---------- Start ----------
  async function init() {
    const { user } = await fetch('/api/me').then((r) => r.json());
    if (!user) return location.replace('/');
    me = user;

    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`);
    if (!res.ok) {
      alert('This meeting was not found or has ended.');
      return location.replace('/');
    }
    const room = await res.json();
    $('#room-name').textContent = room.name;

    passphrase = sessionStorage.getItem('meet-pass-' + roomId) || '';
    if (passphrase) return startMeeting();

    $('#pass-modal').classList.add('show');
    $('#pass-form').addEventListener('submit', (e) => {
      e.preventDefault();
      passphrase = $('#pass-input').value;
      sessionStorage.setItem('meet-pass-' + roomId, passphrase);
      $('#pass-modal').classList.remove('show');
      startMeeting();
    });
  }

  init().catch((err) => {
    console.error(err);
    toast('Something went wrong while opening the meeting');
  });
})();
