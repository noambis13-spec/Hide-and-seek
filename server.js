'use strict';
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 15;
const COUNTDOWN = 3;
const HIDE_TIME = 20;

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/three.min.js', (req, res) =>
  res.sendFile(path.join(path.dirname(require.resolve('three')), 'three.min.js'), { maxAge: '7d' }));
app.get('/health', (req, res) => res.send('ok'));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const rooms = new Map();

const num = (v, min, max, d) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
const hex = (v, d) => (/^#[0-9a-fA-F]{6}$/.test(v) ? v : d);

function cleanProfile(p) {
  p = p || {};
  return {
    name: String(p.name || 'Player').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 14) || 'Player',
    skin: hex(p.skin, '#e0ac82'),
    hairStyle: num(p.hairStyle, 0, 5, 0) | 0,
    hair: hex(p.hair, '#3b2416'),
    shirt: hex(p.shirt, '#2e6fd0'),
    pants: hex(p.pants, '#2b2f3a')
  };
}

function lobbyInfo(room) {
  return {
    code: room.code, hostId: room.hostId, mode: room.mode, time: room.time, playing: room.phase === 'play',
    players: [...room.players.values()].map(p => ({ id: p.id, profile: p.profile }))
  };
}
const sendLobby = room => io.to(room.code).emit('lobby', lobbyInfo(room));
const byRole = (room, role) => [...room.players.values()].filter(p => p.role === role);

function newCode() {
  let code;
  do { code = String(Math.floor(100000 + Math.random() * 900000)); } while (rooms.has(code));
  return code;
}

function stopTimers(room) {
  clearTimeout(room.endTimer);
  clearInterval(room.tick);
}

function endGame(room, reason) {
  if (room.phase !== 'play') return;
  stopTimers(room);
  const winners = reason === 'cancel' ? [] : byRole(room, 'hider').map(p => p.id);
  io.to(room.code).emit('end', { reason, winners, order: room.order, names: room.names, catches: room.catches });
  room.phase = 'lobby';
  room.players.forEach(p => { p.role = null; p.state = null; });
  sendLobby(room);
}

function checkEnd(room) {
  if (byRole(room, 'hider').length <= 1) endGame(room, 'last');
}

function startGame(room) {
  room.phase = 'play';
  room.round++;
  room.order = [];
  room.catches = {};
  room.names = {};
  const list = [...room.players.values()];
  const seeker = list[Math.floor(Math.random() * list.length)];
  list.forEach(p => {
    p.role = p === seeker ? 'seeker' : 'hider';
    p.state = null;
    room.names[p.id] = p.profile;
  });
  const seed = Number(room.code) + room.round;
  room.releaseAt = Date.now() + (COUNTDOWN + HIDE_TIME) * 1000;
  io.to(room.code).emit('start', {
    seed, map: seed % 4, mode: room.mode, duration: room.time,
    players: list.map((p, i) => ({ id: p.id, profile: p.profile, role: p.role, slot: i }))
  });
  room.endTimer = setTimeout(() => endGame(room, 'time'), (COUNTDOWN + HIDE_TIME + room.time) * 1000);
  room.tick = setInterval(() => {
    const snap = [];
    room.players.forEach(p => { if (p.state) snap.push([p.id, ...p.state]); });
    if (snap.length) io.to(room.code).volatile.emit('snap', snap);
  }, 66);
}

function leave(socket) {
  const room = rooms.get(socket.data.code);
  socket.data.code = null;
  if (!room) return;
  const p = room.players.get(socket.id);
  if (!p) return;
  room.players.delete(socket.id);
  socket.leave(room.code);
  if (!room.players.size) {
    stopTimers(room);
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === socket.id) room.hostId = room.players.keys().next().value;
  if (room.phase === 'play') {
    io.to(room.code).emit('left', { id: socket.id });
    if (!byRole(room, 'seeker').length) {
      const hiders = byRole(room, 'hider');
      if (hiders.length < 3) return endGame(room, 'cancel');
      const s = hiders[Math.floor(Math.random() * hiders.length)];
      s.role = 'seeker';
      io.to(room.code).emit('newseeker', { id: s.id });
    }
    checkEnd(room);
  }
  sendLobby(room);
}

io.on('connection', socket => {
  const reply = (ack, data) => { if (typeof ack === 'function') ack(data); };
  const current = () => rooms.get(socket.data.code);

  function enter(room, profile, ack) {
    room.players.set(socket.id, { id: socket.id, profile: cleanProfile(profile), role: null, state: null });
    socket.data.code = room.code;
    socket.join(room.code);
    reply(ack, { ok: true, id: socket.id, lobby: lobbyInfo(room) });
    sendLobby(room);
  }

  socket.on('create', (profile, ack) => {
    leave(socket);
    const room = { code: newCode(), players: new Map(), hostId: socket.id, mode: 'infect', time: 180, phase: 'lobby', round: 0 };
    rooms.set(room.code, room);
    enter(room, profile, ack);
  });

  socket.on('join', (data, ack) => {
    leave(socket);
    const room = rooms.get(String((data && data.code) || ''));
    if (!room) return reply(ack, { ok: false, error: 'Wrong code. No room with that number exists.' });
    if (room.players.size >= MAX_PLAYERS) return reply(ack, { ok: false, error: 'Room is full (15 players maximum).' });
    if (room.phase === 'play') return reply(ack, { ok: false, error: 'That room is in the middle of a game. Try again when it ends.' });
    enter(room, data.profile, ack);
  });

  socket.on('settings', data => {
    const room = current();
    if (!room || room.hostId !== socket.id || room.phase !== 'lobby' || !data) return;
    if (data.mode === 'infect' || data.mode === 'spectate') room.mode = data.mode;
    if ([120, 180, 300, 480].includes(data.time)) room.time = data.time;
    sendLobby(room);
  });

  socket.on('start', (_, ack) => {
    const room = current();
    if (!room) return reply(ack, { ok: false, error: 'This room no longer exists. Go back home and create a new one.' });
    if (room.hostId !== socket.id) return reply(ack, { ok: false, error: 'Only the host can start.' });
    if (room.phase !== 'lobby') return reply(ack, { ok: false, error: 'The game is already running.' });
    if (room.players.size < MIN_PLAYERS) return reply(ack, { ok: false, error: 'Need at least 3 players to start.' });
    reply(ack, { ok: true });
    startGame(room);
  });

  socket.on('state', s => {
    const room = current();
    if (!room || room.phase !== 'play' || !Array.isArray(s)) return;
    const p = room.players.get(socket.id);
    if (!p) return;
    p.state = [
      num(s[0], -40, 40, 0), num(s[1], 0, 10, 0), num(s[2], -40, 40, 0), num(s[3], -10, 10, 0),
      String(s[4]).slice(0, 8), String(s[5]).slice(0, 8), s[6] ? hex(s[6], null) : null,
      s[7] ? 1 : 0, num(s[8], -2, 2, 0), s[9] ? 1 : 0
    ];
  });

  socket.on('catch', data => {
    const room = current();
    if (!room || room.phase !== 'play' || Date.now() < room.releaseAt - 500 || !data) return;
    const by = room.players.get(socket.id);
    const target = room.players.get(data.id);
    if (!by || !target || by.role !== 'seeker' || target.role !== 'hider') return;
    if (by.state && target.state &&
        Math.hypot(by.state[0] - target.state[0], by.state[2] - target.state[2]) > 40) return;
    target.role = room.mode === 'infect' ? 'seeker' : 'spectator';
    room.order.push({ id: target.id, by: by.id });
    room.catches[by.id] = (room.catches[by.id] || 0) + 1;
    io.to(room.code).emit('caught', { id: target.id, by: by.id });
    checkEnd(room);
  });

  socket.on('chat', text => {
    const room = current();
    if (!room) return;
    const me = room.players.get(socket.id);
    const msg = String(text || '').trim().slice(0, 120);
    if (!me || !msg) return;
    const spec = me.role === 'spectator';
    room.players.forEach(p => {
      if ((p.role === 'spectator') === spec) io.to(p.id).emit('chat', { name: me.profile.name, text: msg, spec });
    });
  });

  socket.on('leave', () => leave(socket));
  socket.on('disconnect', () => leave(socket));
});

server.listen(PORT, '0.0.0.0', () => console.log('Hide and Seek 3D listening on port ' + PORT));
