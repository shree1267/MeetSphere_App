const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { v4: uuid } = require('uuid');

const PORT = process.env.PORT || 3002;
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const MAX_PARTICIPANTS = 6;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

// ---------- Simple JSON database ----------
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify({ users: [] }, null, 2));
const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
const saveDB = () => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

// ---------- Live meetings (kept in memory) ----------
const rooms = new Map(); // roomId -> { id, name, hostId, participants: Map<socketId, info> }

function newRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id;
  do {
    id = Array.from(crypto.randomBytes(6), (b) => chars[b % chars.length]).join('');
  } while (rooms.has(id));
  return id;
}

const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'meetsphere-dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 7 },
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 8 * 1024 * 1024 });

app.use(express.json({ limit: '100kb' }));
app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, 'public')));
io.engine.use(sessionMiddleware); // share login session with Socket.IO

// ---------- Helpers ----------
const findUser = (id) => db.users.find((u) => u.id === id);
const currentUser = (req) => findUser(req.session.userId);
const publicUser = (u) => ({ id: u.id, username: u.username, displayName: u.displayName, avatarColor: u.avatarColor });

function requireAuth(req, res, next) {
  if (!currentUser(req)) return res.status(401).json({ error: 'Please log in first' });
  next();
}

// ---------- Auth routes ----------
app.post('/api/signup', async (req, res) => {
  const username = String(req.body.username || '');
  const password = String(req.body.password || '');
  const displayName = String(req.body.displayName || '').trim().slice(0, 40);

  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-20 letters, numbers or underscores' });
  }
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(409).json({ error: 'Username already taken' });
  }

  const colors = ['#6366f1', '#ec4899', '#14b8a6', '#f59e0b', '#8b5cf6', '#ef4444', '#0ea5e9'];
  const user = {
    id: uuid(),
    username,
    displayName: displayName || username,
    avatarColor: colors[Math.floor(Math.random() * colors.length)],
    passwordHash: await bcrypt.hash(password, 10),
    createdAt: new Date().toISOString(),
  };
  db.users.push(user);
  saveDB();
  req.session.userId = user.id;
  res.status(201).json({ user: publicUser(user) });
});

app.post('/api/login', async (req, res) => {
  const username = String(req.body.username || '').toLowerCase();
  const password = String(req.body.password || '');
  const user = db.users.find((u) => u.username.toLowerCase() === username);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  req.session.userId = user.id;
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  const user = currentUser(req);
  res.json({ user: user ? publicUser(user) : null });
});

// ---------- Meeting routes ----------
app.post('/api/rooms', requireAuth, (req, res) => {
  const user = currentUser(req);
  const name = String(req.body.name || '').trim().slice(0, 60) || `${user.displayName}'s meeting`;
  const id = newRoomId();
  rooms.set(id, { id, name, hostId: user.id, participants: new Map() });
  res.status(201).json({ id, name });
});

app.get('/api/rooms/:id', requireAuth, (req, res) => {
  const room = rooms.get(String(req.params.id).toUpperCase());
  if (!room) return res.status(404).json({ error: 'Meeting not found or has ended' });
  res.json({ id: room.id, name: room.name, participants: room.participants.size });
});

// ---------- Socket.IO: only logged-in users may connect ----------
io.use((socket, next) => {
  const userId = socket.request.session && socket.request.session.userId;
  const user = userId && findUser(userId);
  if (!user) return next(new Error('unauthorized'));
  socket.user = publicUser(user);
  next();
});

const roomOf = (socket) => (socket.data.roomId ? rooms.get(socket.data.roomId) : null);
const isSealed = (p) => p && typeof p.iv === 'string' && typeof p.ct === 'string';

function leaveRoom(socket) {
  const room = roomOf(socket);
  if (!room) return;
  room.participants.delete(socket.id);
  socket.leave(room.id);
  socket.data.roomId = null;
  io.to(room.id).emit('peer-left', { socketId: socket.id });
  if (room.participants.size === 0) rooms.delete(room.id);
}

io.on('connection', (socket) => {
  socket.on('join-room', ({ roomId } = {}, ack = () => {}) => {
    const id = String(roomId || '').toUpperCase();
    const room = rooms.get(id);
    if (!room) return ack({ ok: false, error: 'Meeting not found or has ended' });
    if (room.participants.size >= MAX_PARTICIPANTS) {
      return ack({ ok: false, error: `This meeting is full (max ${MAX_PARTICIPANTS} people)` });
    }

    leaveRoom(socket);
    socket.join(id);
    socket.data.roomId = id;

    const existing = [...room.participants.entries()].map(([socketId, user]) => ({ socketId, user }));
    const info = { ...socket.user, audio: true, video: true, sharing: false };
    room.participants.set(socket.id, info);

    socket.to(id).emit('peer-joined', { socketId: socket.id, user: info });
    ack({
      ok: true,
      selfId: socket.id,
      room: { id, name: room.name, isHost: room.hostId === socket.user.id },
      existing,
    });
  });

  socket.on('leave-room', () => leaveRoom(socket));
  socket.on('disconnect', () => leaveRoom(socket));

  // WebRTC signalling (offers, answers, ICE candidates) relayed to one peer
  socket.on('signal', ({ to, data } = {}) => {
    const room = roomOf(socket);
    if (!room || !room.participants.has(to) || !data) return;
    io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('media-state', (state = {}) => {
    const room = roomOf(socket);
    const info = room && room.participants.get(socket.id);
    if (!info) return;
    info.audio = !!state.audio;
    info.video = !!state.video;
    info.sharing = !!state.sharing;
    socket.to(room.id).emit('media-state', {
      socketId: socket.id,
      audio: info.audio,
      video: info.video,
      sharing: info.sharing,
    });
  });

  // Encrypted chat: the server only ever sees ciphertext
  socket.on('chat', (payload) => {
    const room = roomOf(socket);
    if (!room || !isSealed(payload) || payload.ct.length > 20000) return;
    io.to(room.id).emit('chat', { from: socket.id, user: socket.user, at: Date.now(), payload });
  });

  // Encrypted file sharing (size-limited)
  socket.on('file', ({ meta, body } = {}) => {
    const room = roomOf(socket);
    const maxCipherChars = Math.ceil((MAX_FILE_BYTES * 4) / 3) + 2048;
    if (!room || !isSealed(meta) || !isSealed(body) || body.ct.length > maxCipherChars) return;
    io.to(room.id).emit('file', { from: socket.id, user: socket.user, at: Date.now(), meta, body });
  });

  // Whiteboard strokes (normalised 0-1 coordinates)
  socket.on('draw', (s = {}) => {
    const room = roomOf(socket);
    const numbers = [s.x0, s.y0, s.x1, s.y1, s.size];
    if (!room || !numbers.every(Number.isFinite)) return;
    if (typeof s.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(s.color)) return;
    socket.to(room.id).emit('draw', { x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1, size: s.size, color: s.color });
  });

  socket.on('board-clear', () => {
    const room = roomOf(socket);
    if (room) socket.to(room.id).emit('board-clear');
  });
});

server.listen(PORT, () => {
  console.log(`MeetSphere running at http://localhost:${PORT}`);
});
