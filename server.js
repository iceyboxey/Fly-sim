// Fly Sim multiplayer server.
// - serves the game page (public/index.html) over HTTP
// - relays every player's fly over WebSockets, in two kinds of rooms: "tag" and "notag"
// - runs the game rules: who is "it" and tag hand-overs (tag rooms), shared orbs and scoring (no-tag rooms)
// Each player's fly is simulated and trained in their own browser; the server only trusts positions loosely
// (clamped to the map) and decides the rules.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const lib = require('./lib.js')();
const MAP_IDX = lib.MAPS.findIndex((m) => m.id === 'multiplayer');
const MAP = lib.MAPS[MAP_IDX];
const mapHelper = new lib.Env(MAP_IDX);   // used for "is this spot free of obstacles"

const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_ROOM = parseInt(process.env.MAX_ROOM || '16', 10);
const MAX_TOTAL = parseInt(process.env.MAX_TOTAL || '120', 10);
const TICK_MS = 100;
const TAG_RADIUS = 1.4;       // "it" must get this close to tag someone
const TAG_GRACE_MS = 2500;    // a freshly tagged player can't tag back right away
const ORB_RADIUS = 1.2;
const ORB_COUNT = 6;
const IDLE_KICK_MS = 20000;

const INDEX = path.join(__dirname, 'public', 'index.html');

// ----------------------------------------------------------------------------- http
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  if (url === '/healthz') { res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' }); res.end('ok'); return; }
  if (url === '/' || url === '/index.html') {
    fs.readFile(INDEX, (err, data) => {
      if (err) { res.writeHead(503, { ...headers, 'Content-Type': 'text/plain' }); res.end('Game page not built yet (run: npm run build)'); return; }
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
    return;
  }
  if (url === '/stats') {
    const out = [];
    for (const r of rooms.values()) out.push({ room: r.id, mode: r.mode, players: r.players.size });
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ rooms: out }));
    return;
  }
  res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' }); res.end('not found');
});

// ----------------------------------------------------------------------------- helpers
const rooms = new Map();
let totalPlayers = 0;
let nextPlayerId = 1;
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null);
const r2 = (v) => Math.round(v * 100) / 100;
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  const n = raw.replace(/[^A-Za-z0-9 _\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  return n.length >= 2 ? n : null;
}

class Room {
  constructor(id, mode) {
    this.id = id; this.mode = mode;
    this.players = new Map();
    this.it = null;            // player id of the tagger (tag rooms)
    this.orbs = [];            // [id, x, y, z] (no-tag rooms)
    this.nextOrb = 1;
    this.boardDirty = true;
    this.lastBoard = 0;
    if (mode === 'notag') for (let i = 0; i < ORB_COUNT; i++) this.orbs.push(this.newOrb());
  }
  newOrb() {
    let x = 0, y = 0, z = 1;
    for (let k = 0; k < 60; k++) {
      x = (Math.random() * 2 - 1) * (MAP.Lx - 2); y = (Math.random() * 2 - 1) * (MAP.Ly - 2); z = 0.7 + Math.random() * 3;
      if (mapHelper.free(x, y, z, 0.8)) break;
    }
    return [this.nextOrb++, r2(x), r2(y), r2(z)];
  }
  send(p, msg) { if (p.ws.readyState === 1) p.ws.send(JSON.stringify(msg)); }
  broadcast(msg, exceptId) {
    const data = JSON.stringify(msg);
    for (const p of this.players.values()) if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(data);
  }
  boardMsg() {
    const b = [...this.players.values()].sort((a, c) => c.score - a.score).slice(0, 12).map((p) => [p.id, p.name, p.score]);
    return { t: 'board', b, it: this.it };
  }
  pickIt(avoidId) {
    const ids = [...this.players.keys()].filter((id) => id !== avoidId);
    if (!ids.length) return null;
    return ids[Math.floor(Math.random() * ids.length)];
  }
  setIt(id, by) {
    this.it = id;
    const p = id ? this.players.get(id) : null;
    if (p) p.grace = Date.now() + TAG_GRACE_MS;
    this.broadcast({ t: 'it', id, by: by || null });
    this.boardDirty = true;
  }
  add(p) {
    this.players.set(p.id, p);
    this.broadcast({ t: 'join', id: p.id, name: p.name }, p.id);
    this.boardDirty = true;
  }
  remove(id) {
    if (!this.players.delete(id)) return;
    this.broadcast({ t: 'leave', id });
    if (this.it === id) this.setIt(this.players.size >= 2 ? this.pickIt(id) : null, null);
    this.boardDirty = true;
  }
  tick(now) {
    // positions of everyone, to everyone
    if (this.players.size) {
      const d = [];
      for (const p of this.players.values()) d.push([p.id, ...p.p, ...p.h, p.c]);
      this.broadcast({ t: 'st', d });
    }
    if (this.mode === 'tag') {
      if (this.players.size < 2) { if (this.it !== null) this.setIt(null, null); }
      else {
        if (this.it === null || !this.players.has(this.it)) this.setIt(this.pickIt(null), null);
        const itp = this.players.get(this.it);
        if (itp && now >= itp.grace) {
          for (const o of this.players.values()) {
            if (o.id === itp.id || now < o.immune) continue;
            if (dist(itp.p, o.p) < TAG_RADIUS) {
              itp.score++;
              itp.immune = now + TAG_GRACE_MS;   // the old tagger can't be re-tagged instantly either
              this.broadcast({ t: 'tag', from: itp.id, to: o.id, at: o.p.map(r2) });
              this.setIt(o.id, itp.id);
              break;
            }
          }
        }
      }
    } else {
      let changed = false;
      for (const p of this.players.values()) {
        for (let i = 0; i < this.orbs.length; i++) {
          const o = this.orbs[i];
          if (Math.hypot(p.p[0] - o[1], p.p[1] - o[2], p.p[2] - o[3]) < ORB_RADIUS) {
            p.score++;
            this.broadcast({ t: 'got', id: p.id, at: [o[1], o[2], o[3]] });
            this.orbs[i] = this.newOrb();
            changed = true; this.boardDirty = true;
          }
        }
      }
      if (changed) this.broadcast({ t: 'orbs', o: this.orbs });
    }
    if (this.boardDirty && now - this.lastBoard > 400) { this.boardDirty = false; this.lastBoard = now; this.broadcast(this.boardMsg()); }
  }
}

function findRoom(mode) {
  for (const r of rooms.values()) if (r.mode === mode && r.players.size < MAX_ROOM) return r;
  let n = 1; while (rooms.has(`${mode}-${n}`)) n++;
  const r = new Room(`${mode}-${n}`, mode);
  rooms.set(r.id, r);
  return r;
}

// ----------------------------------------------------------------------------- websocket
const wss = new WebSocketServer({ server, maxPayload: 1024 });

wss.on('connection', (ws) => {
  let player = null, room = null;
  let tokens = 40, lastRefill = Date.now();
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    const now = Date.now();
    tokens = Math.min(40, tokens + ((now - lastRefill) / 1000) * 40); lastRefill = now;
    if (--tokens < 0) { ws.close(1008, 'slow down'); return; }
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;

    if (m.t === 'join' && !player) {
      const name = cleanName(m.name);
      const mode = m.mode === 'tag' ? 'tag' : m.mode === 'notag' ? 'notag' : null;
      if (!name || !mode) { ws.send(JSON.stringify({ t: 'error', msg: 'Pick a name (2-16 letters, numbers, spaces) and a mode.' })); return; }
      if (totalPlayers >= MAX_TOTAL) { ws.send(JSON.stringify({ t: 'error', msg: 'Server is full, try again in a bit.' })); return; }
      room = findRoom(mode);
      let unique = name, k = 2;
      while ([...room.players.values()].some((p) => p.name.toLowerCase() === unique.toLowerCase())) unique = `${name} ${k++}`.slice(0, 16);
      player = { id: nextPlayerId++, ws, name: unique, p: [0, 0, 0.3], h: [0.25, 0.2, -0.2, -0.25, 0.2, -0.2], c: 0, score: 0, last: now, grace: 0, immune: 0 };
      totalPlayers++;
      room.add(player);
      ws.send(JSON.stringify({
        t: 'welcome', id: player.id, name: player.name, room: room.id, mode: room.mode, it: room.it, orbs: room.orbs,
        players: [...room.players.values()].map((p) => [p.id, p.name]), board: room.boardMsg().b,
      }));
      return;
    }
    if (!player) return;
    if (m.t === 's') {
      if (!Array.isArray(m.p) || m.p.length !== 3 || !Array.isArray(m.h) || m.h.length !== 6) return;
      const x = num(m.p[0], -MAP.Lx, MAP.Lx), y = num(m.p[1], -MAP.Ly, MAP.Ly), z = num(m.p[2], 0, MAP.H);
      if (x === null || y === null || z === null) return;
      const h = m.h.map((v) => num(v, -1, 1));
      if (h.some((v) => v === null)) return;
      player.p = [x, y, z]; player.h = h.map(r2); player.c = (m.c | 0) & 3; player.last = now;
    }
  });

  ws.on('close', () => {
    if (player && room) { room.remove(player.id); totalPlayers--; if (!room.players.size) rooms.delete(room.id); }
    player = null;
  });
  ws.on('error', () => {});
});

setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) {
    for (const p of [...r.players.values()]) if (now - p.last > IDLE_KICK_MS) { try { p.ws.close(1000, 'idle'); } catch (e) { /* ignore */ } r.remove(p.id); }
    r.tick(now);
  }
}, TICK_MS);

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) { /* ignore */ } }
}, 15000);

server.listen(PORT, () => console.log(`Fly Sim server on :${PORT}`));
process.on('SIGTERM', () => { console.log('shutting down'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000); });
