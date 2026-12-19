
// ======================================================================= background trainer (runs in a Web Worker)
function workerMain() {
  const lib = GTAG_LIB();
  let tr = null, paused = false, delay = 300, timer = null;
  function loop() {
    clearTimeout(timer);
    if (!tr || paused) return;
    const t0 = performance.now();
    const out = tr.step();
    out.type = 'gen';
    self.postMessage(out);
    timer = setTimeout(loop, Math.max(0, delay - (performance.now() - t0)));
  }
  self.onmessage = (e) => {
    const m = e.data;
    if (m.cmd === 'start') {
      tr = m.opts.mode === 'tag' ? new lib.TagTrainer(m.opts) : new lib.Trainer(m.opts);
      const baseline = tr.randomBaseline();
      self.postMessage({ type: 'init', theta: Float32Array.from(tr.theta), thetaB: m.opts.mode === 'tag' ? Float32Array.from(tr.thetaB) : null, baseline });
      loop();
    } else if (m.cmd === 'pause') { paused = true; clearTimeout(timer); }
    else if (m.cmd === 'resume') { paused = false; loop(); }
    else if (m.cmd === 'delay') { delay = m.ms; }
  };
}

// ======================================================================= swarm trainer-free worker (extreme tag)
function swarmWorkerMain() {
  const lib = GTAG_LIB();
  let sw = null, timer = null, speed = 1, acc = 0, paused = false;
  function tick() {
    const t0 = performance.now();
    if (!paused) { acc += speed; let guard = 0; while (acc >= 1 && guard++ < 8) { sw.step(); acc -= 1; } }
    const snap = sw.snapshot();
    self.postMessage({ type: 'snap', buf: snap }, [snap.buffer]);
    timer = setTimeout(tick, Math.max(0, 50 - (performance.now() - t0)));
  }
  self.onmessage = (e) => {
    const m = e.data;
    if (m.cmd === 'start') { sw = new lib.Swarm(m.opts); self.postMessage({ type: 'ready', n: sw.n, mode: sw.mode }); tick(); }
    else if (m.cmd === 'human' && sw) sw.setHuman(m.p, m.v, m.on);
    else if (m.cmd === 'speed') speed = m.v;
    else if (m.cmd === 'pause') paused = m.v;
    else if (m.cmd === 'stop') { clearTimeout(timer); sw = null; }
  };
}

// ======================================================================= main thread
const lib = GTAG_LIB();
const CFG = lib.CFG, MAPS = lib.MAPS;
const $ = (id) => document.getElementById(id);

const STARTER_B64 = '__STARTER__';
let mode = 'solo', mapIdx = Math.max(0, MAPS.findIndex((m) => m.id === 'arena'));   // mode: solo | tag | extreme | online
MAPS.forEach((m, i) => { const o = document.createElement('option'); o.value = i; o.textContent = m.name; $('selMap').appendChild(o); });
$('selMap').value = String(mapIdx);

// ---- learner hosting (worker, with main-thread fallback)
let worker = null, localTr = null, localTimer = null, delayMs = 300, paused = false, runId = 0;
function localLoop() {
  clearTimeout(localTimer);
  if (!localTr || paused) return;
  const t0 = performance.now();
  const out = localTr.step(); out.type = 'gen'; onMsg(out);
  localTimer = setTimeout(localLoop, Math.max(0, delayMs - (performance.now() - t0)));
}
function startLocal(opts) {
  localTr = opts.mode === 'tag' ? new lib.TagTrainer(opts) : new lib.Trainer(opts);
  const baseline = localTr.randomBaseline();
  onMsg({ type: 'init', theta: Float32Array.from(localTr.theta), thetaB: opts.mode === 'tag' ? Float32Array.from(localTr.thetaB) : null, baseline });
  localLoop();
}
// ---- saving: every mode + map keeps its own brain and learning curve (localStorage, with an in-memory fallback)
const memStore = {};
const store = (() => {
  try {
    localStorage.setItem('__t', '1'); localStorage.removeItem('__t');
    return { ok: true, get: (k) => localStorage.getItem(k), set: (k, v) => localStorage.setItem(k, v), del: (k) => localStorage.removeItem(k), keys: () => Object.keys(localStorage) };
  } catch (e) {
    return { ok: false, get: (k) => (k in memStore ? memStore[k] : null), set: (k, v) => { memStore[k] = v; }, del: (k) => { delete memStore[k]; }, keys: () => Object.keys(memStore) };
  }
})();
const PREFIX = 'gtagfly.v1.';
const slotKey = (m, i) => PREFIX + m + '.' + MAPS[i].id;
const slotMode = () => (mode === 'tag' ? 'tag' : 'solo');   // online play trains the same fetch brain as solo
function enc(f) { const u = new Uint8Array(new Float32Array(f).buffer); let t = ''; for (let i = 0; i < u.length; i += 0x2000) t += String.fromCharCode.apply(null, u.subarray(i, i + 0x2000)); return btoa(t); }
function dec(t) { const b = atob(t), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new Float32Array(u.buffer); }
function ago(t) { const s = (Date.now() - t) / 1000; if (s < 90) return 'just now'; if (s < 5400) return Math.round(s / 60) + ' min ago'; if (s < 172800) return Math.round(s / 3600) + ' h ago'; return Math.round(s / 86400) + ' days ago'; }
function setStatus(msg) { $('saveInfo').textContent = msg + (store.ok ? '' : '  (saving is blocked in this browser, so progress is lost when you close the page)'); }
function readSlot(m, i) {
  try {
    const raw = store.get(slotKey(m, i)); if (!raw) return null;
    const o = JSON.parse(raw);
    if (o.v !== 1 || !o.a) return null;
    const a = dec(o.a); if (a.length !== net.n) return null;
    const b = o.b ? dec(o.b) : null;
    if (m === 'tag' && (!b || b.length !== net.n)) return null;
    return { a, b, gen: o.gen | 0, steps: o.steps || 0, best: o.best || 0, t: o.t || 0, hist: (o.hist || []).map((h) => ({ gen: h[0], v: h[1], gap: h[2] })) };
  } catch (e) { return null; }
}
let lastSavedGen = -1, resumeNote = '';
function saveSlot(manual) {
  if (!thetaA || gen < 1) return false;
  if (!manual && gen === lastSavedGen) return false;
  const o = { v: 1, mode: slotMode(), map: MAPS[mapIdx].id, gen, steps, best, t: Date.now(), a: enc(thetaA), b: mode === 'tag' && thetaB ? enc(thetaB) : null,
    hist: hist.slice(-600).map((h) => [h.gen, +h.v.toFixed(2), +(h.gap || 0).toFixed(1)]) };
  try { store.set(slotKey(slotMode(), mapIdx), JSON.stringify(o)); lastSavedGen = gen; setStatus(`${resumeNote}Saved · gen ${gen} · ${new Date(o.t).toLocaleTimeString()}`); return true; }
  catch (e) { setStatus('Could not save (storage full or blocked).'); return false; }
}

// ---- state fed by the learner
const net = new lib.Net([lib.OBS, 16, lib.ACT]);
const STARTER = STARTER_B64 && !STARTER_B64.startsWith('__') ? dec(STARTER_B64) : new Float32Array(net.n);
let thetaA = null, thetaB = null;
let zeroTheta = new Float32Array(net.n);
const hist = [];     // {gen, v, gap}
let gen = 0, steps = 0, best = 0, baseline = 1, who = '', gapNow = 0, dirtyHud = true;
let genBase = 0, stepsBase = 0;

// best fetch brain we have for this map: saved one for the map, else the most-trained saved one, else the pre-trained starter
function bestFetchBrain(idx) {
  const own = readSlot('solo', idx);
  if (own) return own.a;
  let pick = null;
  for (let i = 0; i < MAPS.length; i++) { const sl = readSlot('solo', i); if (sl && (!pick || sl.gen > pick.gen)) pick = sl; }
  return pick ? pick.a : STARTER;
}

function startTraining(keep, fresh) {
  stopSwarm();
  if (mode !== 'online') leaveOnline();
  hist.length = 0; best = 0; genBase = 0; stepsBase = 0; lastSavedGen = -1; resumeNote = '';
  runId++;
  if (worker) { worker.terminate(); worker = null; }
  clearTimeout(localTimer); localTr = null;
  if (mode === 'extreme') {   // no learning here: hundreds of flies play with a ready-made brain
    thetaA = null; thetaB = null; gen = 0; steps = 0; who = ''; dirtyHud = true;
    buildSim(); startSwarm();
    setStatus('Extreme tag uses a pre-trained brain (no learning in this mode)');
    return;
  }
  const sm = slotMode();
  const opts = { mode: sm, map: mapIdx, seed: (Math.random() * 1e9) | 0 };
  const slot = fresh ? null : readSlot(sm, mapIdx);
  if (slot) {
    opts.theta0 = slot.a; opts.thetaA0 = slot.a; if (sm === 'tag') opts.thetaB0 = slot.b; opts.level0 = 9;
    genBase = slot.gen; stepsBase = slot.steps; best = slot.best; hist.push(...slot.hist); lastSavedGen = slot.gen;
    thetaA = slot.a; thetaB = slot.b;
    resumeNote = `Resumed fly from gen ${slot.gen} (${ago(slot.t)}) · `;
    setStatus(resumeNote.replace(/ · $/, ''));
  } else if (keep && thetaA) {
    opts.theta0 = thetaA; opts.thetaA0 = thetaA; if (sm === 'tag' && thetaB) opts.thetaB0 = thetaB;
    setStatus('Carried over the brain you were using (nothing saved for this map yet)');
  } else if (MAPS[mapIdx].local && sm === 'solo') {   // big maps are too hard from scratch: start from a pre-trained fly
    thetaA = STARTER; thetaB = null; opts.theta0 = STARTER; opts.level0 = 9;
    setStatus('Started from a pre-trained fly. It keeps learning here and auto-saves');
  } else {
    thetaA = null; thetaB = null;
    setStatus(store.ok ? 'New fly · auto-saves as it learns' : 'New fly');
  }
  gen = genBase; steps = stepsBase; who = ''; dirtyHud = true;
  buildSim();   // show the new map right away; flies start moving once the first brain arrives
  try {
    const src = 'const GTAG_LIB = ' + GTAG_LIB.toString() + ';\n(' + workerMain.toString() + ')();';
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const my = runId;
    const w = new Worker(url);
    w.onmessage = (e) => { if (my === runId) onMsg(e.data); };
    w.onerror = () => { if (my === runId && worker === w) { worker = null; startLocal(opts); } };
    worker = w;
    w.postMessage({ cmd: 'start', opts });
    w.postMessage({ cmd: 'delay', ms: delayMs });
    if (paused) w.postMessage({ cmd: 'pause' });
  } catch (err) { worker = null; startLocal(opts); }
}

function onMsg(m) {
  if (m.type === 'init') {
    thetaA = m.theta; thetaB = m.thetaB; baseline = m.baseline; who = ''; dirtyHud = true;
    resetEpisode();
  } else if (m.type === 'gen') {
    thetaA = m.theta; if (m.thetaB) thetaB = m.thetaB;
    gen = genBase + m.gen; steps = stepsBase + m.steps; who = m.who || '';
    hist.push({ gen, v: m.orbsFull, gap: m.gap || 0 });
    if (hist.length > 1500) hist.splice(0, hist.length - 1500);
    gapNow = m.gap || 0;
    dirtyHud = true;
    if (gen - lastSavedGen >= 5) saveSlot();
    if (typeof xrOnBrain === 'function') xrOnBrain();
  }
}

// ---- showcase simulation (the flies you watch)
const PAL = {
  solo:   { body: ['#f2f5ff', '#6b7699'], eye: '#ff4f6d', leg: '#ff6b6b', hand: '#ffb3b3', legT: '#6ee7b7', handT: '#d6fff0', glow: '110,231,183', trail: '110,231,183', wing: 'rgba(160,225,255,0.45)', wingS: 'rgba(200,240,255,0.75)' },
  you:    { body: ['#e7fff4', '#2f9a73'], eye: '#10253a', leg: '#4ee6a8', hand: '#c8ffe8', legT: '#fff1a8', handT: '#ffffff', glow: '255,241,168', trail: '78,230,168', wing: 'rgba(170,255,220,0.45)', wingS: 'rgba(210,255,235,0.8)', label: 'YOU', lc: '#9bffd3' },
  tagger: { angry: true, body: ['#ffe0d4', '#d4472f'], eye: '#ffffff', leg: '#ff9a3c', hand: '#ffd9a8', legT: '#fff1a8', handT: '#ffffff', glow: '255,225,110', trail: '255,140,80', wing: 'rgba(255,190,130,0.45)', wingS: 'rgba(255,225,190,0.75)', label: 'TAGGER', lc: '#ffae85' },
  runner: { body: ['#d8f6ff', '#2b7aa8'], eye: '#10253a', leg: '#4db8ff', hand: '#bfe6ff', legT: '#b8ffd9', handT: '#ffffff', glow: '120,255,200', trail: '90,200,255', wing: 'rgba(140,215,255,0.45)', wingS: 'rgba(210,240,255,0.75)', label: 'RUNNER', lc: '#8fd8ff' },
};
let env = null, tenv = null, flies = [], boxChunks = [];
const act = new Float64Array(lib.ACT), actB = new Float64Array(lib.ACT);
let episodeSeed = 777, lastScore = null, flash = 0;
const parts = [];
function makeFly(e, pal) { return { e, pal, pp: [e.p[0], e.p[1], e.p[2]], ph: Float64Array.from(e.h), trail: [] }; }
function chunkBoxes(M) {
  const out = [];
  for (const b of M.boxes) {
    const lx = b[1] - b[0], ly = b[3] - b[2], along = lx >= ly ? 0 : 2, len = along === 0 ? lx : ly;
    const n = Math.max(1, Math.round(len / 1.4));
    for (let i = 0; i < n; i++) {
      const c = b.slice();
      c[along] = b[along] + (len * i) / n; c[along + 1] = b[along] + (len * (i + 1)) / n;
      out.push(c);
    }
  }
  return out;
}
function buildSim() {
  const M = MAPS[mapIdx];
  env = null; tenv = null; flies = [];
  if (mode === 'tag') {
    tenv = new lib.TagEnv(mapIdx); tenv.spawnMax = 99;
    flies = [makeFly(tenv.A, PAL.tagger), makeFly(tenv.B, PAL.runner)];
  } else if (mode === 'online') {
    env = new lib.Env(mapIdx); env.tag = true; env.spawnMax = 99;   // goals come from the server / taps, not from the env itself
    flies = [makeFly(env, PAL.you)];
  } else if (mode === 'solo') {
    env = new lib.Env(mapIdx); env.spawnMax = 99;
    flies = [makeFly(env, PAL.solo)];
  }
  boxChunks = chunkBoxes(M);
  lastScore = null; parts.length = 0; tapMark = null; MP.tap = null;
  cam.ty = 0;
  if (mode === 'extreme') { cam.baseAz = 0.9; cam.az = 0.9; cam.el = 0.8; cam.dist = Math.max(M.Lx, M.Ly) * 1.9; cam.tx = 0; cam.tz = 0; }
  else if (M.long) { cam.baseAz = -1.2; cam.az = -1.2; cam.el = 0.4; cam.dist = M.Ly > 3 ? 14 : 12.5; cam.tz = 1.2; }
  else if (M.local) { cam.baseAz = 0.85; cam.az = 0.85; cam.el = 0.5; cam.dist = 20; cam.tz = 1.2; cam.tx = 0; }
  else { cam.baseAz = 0.85; cam.az = 0.85; cam.el = 0.42; cam.dist = 14.5; cam.tz = 1.4; cam.tx = 0; }
  resetEpisode();
  updateTexts();
  updateRows();
}
function resetEpisode() {
  episodeSeed = (episodeSeed * 1103515245 + 12345) & 0x7fffffff;
  if (tenv) tenv.reset(episodeSeed); else if (env) env.reset(episodeSeed);
  for (const f of flies) { f.pp = [f.e.p[0], f.e.p[1], f.e.p[2]]; f.ph.set(f.e.h); f.trail.length = 0; }
  if (env && mode === 'online') MP.sT = -1;
}
function burst(o, col) {
  for (let i = 0; i < 24; i++) {
    const a = Math.random() * 6.283, b = Math.random() * 3.1416 - 1.57, s = 1.5 + Math.random() * 3;
    parts.push({ x: o[0], y: o[1], z: o[2], vx: Math.cos(a) * Math.cos(b) * s, vy: Math.sin(a) * Math.cos(b) * s, vz: Math.sin(b) * s + 1, life: 1, col });
  }
}
function simStep() {
  for (const f of flies) { f.pp = [f.e.p[0], f.e.p[1], f.e.p[2]]; f.ph.set(f.e.h); }
  let tNow2 = 0;
  if (mode === 'online') {
    onlineStep();
  } else if (tenv) {
    net.forward(thetaA || zeroTheta, tenv.A.obs, act);
    net.forward(thetaB || zeroTheta, tenv.B.obs, actB);
    tenv.step(act, actB);
    if (tenv.tagged) { burst(tenv.lastTag, '255,110,90'); flash = 0.7; }
    tNow2 = tenv.t;
  } else {
    net.forward(thetaA || zeroTheta, env.obs, act);
    env.step(act);
    if (env.grabbed) burst(env.lastOrb, '255,224,100');
    tNow2 = env.t;
  }
  for (const f of flies) {
    const last = f.trail[f.trail.length - 1];
    if (!last || Math.hypot(last[0] - f.e.p[0], last[1] - f.e.p[1], last[2] - f.e.p[2]) > 0.12) {
      f.trail.push([f.e.p[0], f.e.p[1], f.e.p[2]]);
      if (f.trail.length > 70) f.trail.shift();
    }
  }
  if (mode !== 'online' && tNow2 >= CFG.maxSteps) { lastScore = tenv ? tenv.tags : env.orbs; resetEpisode(); }
  if (mode === 'solo' && env.grabbed && tapMark) tapMark = null;
}
const score = () => (tenv ? tenv.tags : env && mode !== 'online' ? env.orbs : 0);
const timeSteps = () => (tenv ? tenv.t : env ? env.t : 0);

// ---- camera + projection
const cv = $('scene'), ctx = cv.getContext('2d');
{ const el = ctx.ellipse.bind(ctx); ctx.ellipse = (x, y, a, b, ...r) => { if (a > 0 && b > 0 && isFinite(x + y + a + b)) el(x, y, a, b, ...r); }; }   // things behind the camera project to negative radii
let W = 0, Hh = 0;
const cam = { az: -1.2, baseAz: -1.2, el: 0.4, dist: 12.5, tx: 0, ty: 0, tz: 1.2, auto: true };
let C = null;
function resize() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  W = window.innerWidth; Hh = window.innerHeight;
  cv.width = W * dpr; cv.height = Hh * dpr;
  cv.style.width = W + 'px'; cv.style.height = Hh + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const ch = $('chart'); const r = ch.getBoundingClientRect();
  ch.width = Math.round(r.width * dpr); ch.height = Math.round(r.height * dpr);
  dirtyHud = true;
}
function setupCam() {
  const ce = Math.cos(cam.el), se = Math.sin(cam.el);
  const cx = cam.tx + cam.dist * ce * Math.cos(cam.az), cy = cam.ty + cam.dist * ce * Math.sin(cam.az), cz = cam.tz + cam.dist * se;
  let fx = cam.tx - cx, fy = cam.ty - cy, fz = cam.tz - cz;
  let n = Math.hypot(fx, fy, fz); fx /= n; fy /= n; fz /= n;
  let rx = fy, ry = -fx, rz = 0; n = Math.hypot(rx, ry, rz); rx /= n; ry /= n;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  const mobile = W < 720;
  C = { cx, cy, cz, fx, fy, fz, rx, ry, rz, ux, uy, uz, f: Math.min(W * (mobile ? 1.5 : 0.95), Hh * 1.25) * (mobile ? 0.9 : 1), ox: W * 0.5, oy: Hh * (mobile ? 0.55 : 0.52) };
}
function proj(x, y, z) {
  const vx = x - C.cx, vy = y - C.cy, vz = z - C.cz;
  const d = vx * C.fx + vy * C.fy + vz * C.fz;
  const s = C.f / d;
  return [C.ox + (vx * C.rx + vy * C.ry + vz * C.rz) * s, C.oy - (vx * C.ux + vy * C.uy + vz * C.uz) * s, d, s];
}
function line3(a, b, style, w) {
  const p = proj(a[0], a[1], a[2]), q = proj(b[0], b[1], b[2]);
  if (p[2] < 0.5 || q[2] < 0.5) return;
  ctx.strokeStyle = style; ctx.lineWidth = w || 1;
  ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke();
}
function poly3(pts, fill, stroke) {
  const qs = pts.map((p) => proj(p[0], p[1], p[2]));
  if (qs.some((q) => q[2] < 0.6)) return;
  ctx.fillStyle = fill; ctx.beginPath();
  qs.forEach((q, i) => { i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); });
  ctx.closePath(); ctx.fill();
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.stroke(); }
}

// ---- drawing the world
function drawArena(M) {
  const Lx = M.Lx, Ly = M.Ly, H = M.H;
  poly3([[-Lx, -Ly, 0], [Lx, -Ly, 0], [Lx, Ly, 0], [-Lx, Ly, 0]], 'rgba(60,80,150,0.20)');
  for (let i = -Lx; i <= Lx; i++) line3([i, -Ly, 0], [i, Ly, 0], `rgba(150,175,255,${i % 5 === 0 ? 0.28 : 0.13})`, 1);
  for (let j = -Ly; j <= Ly; j++) line3([-Lx, j, 0], [Lx, j, 0], `rgba(150,175,255,${j % 5 === 0 ? 0.28 : 0.13})`, 1);
  const walls = [
    { c: [Lx, 0, H / 2], n: [-1, 0, 0], a: [Lx, -Ly], b: [Lx, Ly] },
    { c: [-Lx, 0, H / 2], n: [1, 0, 0], a: [-Lx, -Ly], b: [-Lx, Ly] },
    { c: [0, Ly, H / 2], n: [0, -1, 0], a: [-Lx, Ly], b: [Lx, Ly] },
    { c: [0, -Ly, H / 2], n: [0, 1, 0], a: [-Lx, -Ly], b: [Lx, -Ly] },
  ];
  for (const w of walls) {
    const far = ((C.cx - w.c[0]) * w.n[0] + (C.cy - w.c[1]) * w.n[1]) > 0;
    const p0 = w.a, p1 = w.b;
    if (far) {
      poly3([[p0[0], p0[1], 0], [p1[0], p1[1], 0], [p1[0], p1[1], H], [p0[0], p0[1], H]], 'rgba(90,120,220,0.07)');
      const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), n = Math.round(len / (len > 12 ? 2 : 1));
      for (let k = 0; k <= n; k++) {
        const t = k / n, x = p0[0] + (p1[0] - p0[0]) * t, y = p0[1] + (p1[1] - p0[1]) * t;
        line3([x, y, 0], [x, y, H], 'rgba(150,175,255,0.10)', 1);
      }
      for (let z = 1; z < H; z++) line3([p0[0], p0[1], z], [p1[0], p1[1], z], 'rgba(150,175,255,0.10)', 1);
    }
    line3([p0[0], p0[1], 0], [p0[0], p0[1], H], far ? 'rgba(170,190,255,0.35)' : 'rgba(170,190,255,0.18)', 1.2);
    line3([p0[0], p0[1], H], [p1[0], p1[1], H], far ? 'rgba(170,190,255,0.35)' : 'rgba(170,190,255,0.18)', 1.2);
  }
}
function drawBox(b, alpha) {
  const [x0, x1, y0, y1, z0, z1] = b;
  ctx.globalAlpha = alpha;
  const faces = [
    { n: [0, 0, 1], v: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], col: 'rgba(130,148,222,0.96)' },
    { n: [-1, 0, 0], v: [[x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1]], col: 'rgba(78,92,160,0.96)' },
    { n: [1, 0, 0], v: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]], col: 'rgba(78,92,160,0.96)' },
    { n: [0, -1, 0], v: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], col: 'rgba(98,114,186,0.96)' },
    { n: [0, 1, 0], v: [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], col: 'rgba(98,114,186,0.96)' },
  ];
  for (const f of faces) {
    const cx = (f.v[0][0] + f.v[2][0]) / 2, cy = (f.v[0][1] + f.v[2][1]) / 2, cz = (f.v[0][2] + f.v[2][2]) / 2;
    if ((C.cx - cx) * f.n[0] + (C.cy - cy) * f.n[1] + (C.cz - cz) * f.n[2] <= 0) continue;
    poly3(f.v, f.col, 'rgba(215,228,255,0.45)');
  }
  ctx.globalAlpha = 1;
}
function shadow(x, y, z, r, alpha) {
  const p = proj(x, y, 0); if (p[2] < 0.5) return;
  const rr = r * p[3] / (1 + z * 0.25);
  ctx.fillStyle = `rgba(0,0,0,${alpha / (1 + z * 0.4)})`;
  ctx.beginPath(); ctx.ellipse(p[0], p[1], rr, rr * Math.max(0.22, Math.sin(cam.el)), 0, 0, 6.2832); ctx.fill();
}
function dropLine(x, y, z, col) {
  const a = proj(x, y, z), b = proj(x, y, 0);
  ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
  ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); ctx.setLineDash([]);
}

let tNow = 0;
function flyItems(f, alpha, items, labels) {
  const e = f.e, pal = f.pal;
  const px = f.pp[0] + (e.p[0] - f.pp[0]) * alpha, py = f.pp[1] + (e.p[1] - f.pp[1]) * alpha, pz = f.pp[2] + (e.p[2] - f.pp[2]) * alpha;
  shadow(px, py, pz, 0.32, 0.38);
  dropLine(px, py, pz, 'rgba(255,255,255,0.10)');
  for (let i = 1; i < f.trail.length; i++) {
    const a = i / f.trail.length;
    line3(f.trail[i - 1], f.trail[i], `rgba(${pal.trail},${a * 0.5})`, 1 + a * 2);
  }
  const bp = proj(px, py, pz);
  for (let k = 0; k < 2; k++) {
    const hx = f.ph[k * 3] + (e.h[k * 3] - f.ph[k * 3]) * alpha, hy = f.ph[k * 3 + 1] + (e.h[k * 3 + 1] - f.ph[k * 3 + 1]) * alpha, hz = f.ph[k * 3 + 2] + (e.h[k * 3 + 2] - f.ph[k * 3 + 2]) * alpha;
    const hp = proj(px + hx, py + hy, pz + hz);
    // knee: bend the leg sideways/upwards so it reads as a leg, not a stick
    const L = Math.hypot(hx, hy, hz) + 1e-6;
    let kx = hy * 1 - hz * 0, ky = hz * 0 - hx * 1, kz = 0;            // leg x up
    let kn = Math.hypot(kx, ky, kz); if (kn < 1e-4) { kx = 1; ky = 0; kn = 1; }
    kx /= kn; ky /= kn;
    // perpendicular to the leg inside the vertical plane containing it
    let qx = ky * hz - 0 * hy, qy = 0 * hx - kx * hz, qz = kx * hy - ky * hx;
    const qn = Math.hypot(qx, qy, qz) + 1e-6; qx /= qn; qy /= qn; qz /= qn;
    const sgn = qz >= 0 ? 1 : -1, bend = 0.14 + 0.1 * (L / CFG.reach);
    const kp = proj(px + hx / 2 + qx * sgn * bend, py + hy / 2 + qy * sgn * bend, pz + hz / 2 + qz * sgn * bend);
    const touching = e.c[k];
    items.push({ d: (hp[2] + bp[2]) / 2, f: () => {
      ctx.strokeStyle = touching ? pal.legT : pal.leg; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(2, 0.07 * bp[3]);
      ctx.beginPath(); ctx.moveTo(bp[0], bp[1]); ctx.lineTo(kp[0], kp[1]); ctx.stroke();
      ctx.lineWidth = Math.max(1.6, 0.05 * bp[3]);
      ctx.beginPath(); ctx.moveTo(kp[0], kp[1]); ctx.lineTo(hp[0], hp[1]); ctx.stroke();
      ctx.lineCap = 'butt';
      ctx.fillStyle = touching ? pal.legT : pal.leg; ctx.beginPath(); ctx.arc(kp[0], kp[1], Math.max(1.8, 0.035 * bp[3]), 0, 6.2832); ctx.fill();
      const hr = Math.max(3.5, 0.09 * hp[3]);
      if (touching) {
        const gl = ctx.createRadialGradient(hp[0], hp[1], 0, hp[0], hp[1], hr * 3);
        gl.addColorStop(0, `rgba(${pal.glow},0.7)`); gl.addColorStop(1, `rgba(${pal.glow},0)`);
        ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(hp[0], hp[1], hr * 3, 0, 6.2832); ctx.fill();
      }
      ctx.fillStyle = touching ? pal.handT : pal.hand;
      ctx.beginPath(); ctx.arc(hp[0], hp[1], hr, 0, 6.2832); ctx.fill();
    } });
  }
  items.push({ d: bp[2], f: () => {
    const r = 0.17 * bp[3];
    // wings flutter for show only: they give no lift, the creature cannot fly
    const airborne = !(e.c[0] || e.c[1]);
    const flap = Math.sin(tNow * (airborne ? 70 : 22)) * (airborne ? 0.5 : 0.25);
    ctx.fillStyle = pal.wing; ctx.strokeStyle = pal.wingS; ctx.lineWidth = 1;
    for (const sgn of [-1, 1]) {
      ctx.save(); ctx.translate(bp[0] + sgn * r * 0.9, bp[1] - r * 1.0);
      ctx.rotate(sgn * (0.6 + flap));
      ctx.beginPath(); ctx.ellipse(0, 0, r * 1.7, r * 0.7, 0, 0, 6.2832); ctx.fill(); ctx.stroke(); ctx.restore();
    }
    const bg = ctx.createRadialGradient(bp[0] - r * 0.3, bp[1] - r * 0.4, 0, bp[0], bp[1], r * 1.2);
    bg.addColorStop(0, pal.body[0]); bg.addColorStop(1, pal.body[1]);
    ctx.fillStyle = bg; ctx.beginPath(); ctx.ellipse(bp[0], bp[1], r * 1.0, r * 1.15, 0, 0, 6.2832); ctx.fill();
    ctx.strokeStyle = '#1b2240'; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.fillStyle = pal.eye;
    ctx.beginPath(); ctx.arc(bp[0] - r * 0.38, bp[1] - r * 0.3, r * 0.26, 0, 6.2832); ctx.arc(bp[0] + r * 0.38, bp[1] - r * 0.3, r * 0.26, 0, 6.2832); ctx.fill();
    if (pal.angry) {   // angry brows
      ctx.strokeStyle = '#3a0d08'; ctx.lineWidth = Math.max(1.5, r * 0.14);
      ctx.beginPath(); ctx.moveTo(bp[0] - r * 0.7, bp[1] - r * 0.78); ctx.lineTo(bp[0] - r * 0.1, bp[1] - r * 0.5); ctx.moveTo(bp[0] + r * 0.7, bp[1] - r * 0.78); ctx.lineTo(bp[0] + r * 0.1, bp[1] - r * 0.5); ctx.stroke();
    }
  } });
  if (pal.label) labels.push({ x: bp[0], y: bp[1] - 0.17 * bp[3] * 2.3, t: pal.label, c: pal.lc });
}
function addOrb(items, ox, oy, oz) {
  shadow(ox, oy, oz, 0.5, 0.25); dropLine(ox, oy, oz, 'rgba(255,210,63,0.20)');
  const op = proj(ox, oy, oz);
  items.push({ d: op[2], f: () => {
    const pulse = 1 + 0.08 * Math.sin(tNow * 5), R = 0.95 * op[3] * pulse;
    const gr = ctx.createRadialGradient(op[0], op[1], 0, op[0], op[1], R * 1.7);
    gr.addColorStop(0, 'rgba(255,225,90,0.55)'); gr.addColorStop(1, 'rgba(255,200,40,0)');
    ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(op[0], op[1], R * 1.7, 0, 6.2832); ctx.fill();
    ctx.strokeStyle = 'rgba(255,215,80,0.30)'; ctx.setLineDash([4, 5]); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(op[0], op[1], CFG.orbR * op[3], 0, 6.2832); ctx.stroke(); ctx.setLineDash([]);
    const core = 0.34 * op[3] * pulse;
    const cg = ctx.createRadialGradient(op[0] - core * 0.3, op[1] - core * 0.3, 0, op[0], op[1], core);
    cg.addColorStop(0, '#fff6b8'); cg.addColorStop(0.5, '#ffd23f'); cg.addColorStop(1, '#e89a10');
    ctx.fillStyle = cg; ctx.beginPath(); ctx.arc(op[0], op[1], core, 0, 6.2832); ctx.fill();
  } });
}
function addTapMarker(items) {
  const t = MP.tap, p0 = proj(t.x, t.y, 0), p1 = proj(t.x, t.y, 2.4);
  if (p0[2] < 0.6) return;
  items.push({ d: p0[2], f: () => {
    const k = (tNow * 1.4) % 1, rr = (0.5 + k * 0.7) * p0[3];
    ctx.strokeStyle = `rgba(110,231,183,${1 - k})`; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.ellipse(p0[0], p0[1], rr, rr * Math.max(0.25, Math.sin(cam.el)), 0, 0, 6.2832); ctx.stroke();
    ctx.strokeStyle = '#6ee7b7'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.ellipse(p0[0], p0[1], 0.35 * p0[3], 0.35 * p0[3] * Math.max(0.25, Math.sin(cam.el)), 0, 0, 6.2832); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.stroke();
    ctx.fillStyle = '#6ee7b7'; ctx.beginPath(); ctx.moveTo(p1[0], p1[1]); ctx.lineTo(p1[0] + 0.5 * p0[3], p1[1] + 0.18 * p0[3]); ctx.lineTo(p1[0], p1[1] + 0.36 * p0[3]); ctx.closePath(); ctx.fill();
  } });
}
function drawSwarm() {
  if (!swCurr) return;
  const n = swInfo.n, HD = 8, WD = 10;
  const u = swPrev && swPrev.length === swCurr.length ? Math.max(0, Math.min(1, (performance.now() - swT1) / swPeriod)) : 1;
  const pos = swPos.length === n * 3 ? swPos : (swPos = new Float32Array(n * 3));
  for (let i = 0; i < n; i++) {
    const o = HD + i * WD;
    let x = swCurr[o], y = swCurr[o + 1], z = swCurr[o + 2];
    if (u < 1) { const px = swPrev[o], py = swPrev[o + 1], pz = swPrev[o + 2]; if (Math.abs(x - px) < 8 && Math.abs(y - py) < 8) { x = px + (x - px) * u; y = py + (y - py) * u; z = pz + (z - pz) * u; } }
    pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
  }
  const sc = proj(0, 0, 0)[3], near = sc > 30;
  // shadows in one batch
  ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.beginPath();
  for (let i = 0; i < n; i++) { const q = proj(pos[i * 3], pos[i * 3 + 1], 0); if (q[2] < 0.6) continue; const r = Math.max(1.2, 0.2 * q[3]); ctx.moveTo(q[0] + r, q[1]); ctx.ellipse(q[0], q[1], r, r * 0.45, 0, 0, 6.2832); }
  ctx.fill();
  const groups = [['#4db8ff', 0], ['#ff6a3c', 1]];
  for (const [col, isIt] of groups) {
    ctx.fillStyle = col; ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const fl = swCurr[HD + i * WD + 9]; if (((fl & 4) !== 0 ? 1 : 0) !== isIt) continue;
      const q = proj(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]); if (q[2] < 0.6) continue;
      const r = Math.max(1.7, 0.2 * q[3]); ctx.moveTo(q[0] + r, q[1]); ctx.arc(q[0], q[1], r, 0, 6.2832);
    }
    ctx.fill();
  }
  if (near) {   // zoomed in: draw the legs too
    ctx.lineWidth = Math.max(1, 0.03 * sc); ctx.lineCap = 'round';
    for (const [col, isIt] of groups) {
      ctx.strokeStyle = isIt ? '#ffb27a' : '#a9dcff'; ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const o = HD + i * WD, fl = swCurr[o + 9]; if (((fl & 4) !== 0 ? 1 : 0) !== isIt) continue;
        const bp = proj(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]); if (bp[2] < 0.6) continue;
        for (let k = 0; k < 2; k++) { const hp = proj(pos[i * 3] + swCurr[o + 3 + k * 3], pos[i * 3 + 1] + swCurr[o + 4 + k * 3], pos[i * 3 + 2] + swCurr[o + 5 + k * 3]); ctx.moveTo(bp[0], bp[1]); ctx.lineTo(hp[0], hp[1]); }
      }
      ctx.stroke();
    }
    ctx.lineCap = 'butt';
  }
  // fresh tags glow
  for (let i = 0; i < n; i++) {
    const fl = swCurr[HD + i * WD + 9]; if (!(fl & 16)) continue;
    const q = proj(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]); if (q[2] < 0.6) continue;
    ctx.strokeStyle = 'rgba(255,240,160,0.9)'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(q[0], q[1], Math.max(6, 0.9 * q[3]), 0, 6.2832); ctx.stroke();
  }
  if (swCurr[7]) {   // a human (VR) is in the swarm
    const o = HD + n * WD, q = proj(swCurr[o], swCurr[o + 1], swCurr[o + 2]);
    if (q[2] > 0.6) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(q[0], q[1], 9, 0, 6.2832); ctx.stroke(); ctx.fillStyle = '#fff'; ctx.font = '700 11px system-ui,sans-serif'; ctx.textAlign = 'center'; ctx.fillText('VR PLAYER', q[0], q[1] - 14); }
  }
}
function drawScene(alpha) {
  const M = MAPS[mapIdx];
  setupCam();
  const g = ctx.createLinearGradient(0, 0, 0, Hh);
  g.addColorStop(0, '#0a0f1f'); g.addColorStop(1, '#18224a');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, Hh);
  drawArena(M);
  for (const b of M.boxes) poly3([[b[0] - 0.12, b[2] - 0.12, 0], [b[1] + 0.12, b[2] - 0.12, 0], [b[1] + 0.12, b[3] + 0.12, 0], [b[0] - 0.12, b[3] + 0.12, 0]], 'rgba(0,0,0,0.28)');

  const items = [], labels = [];
  const targets = flies.map((f) => proj(f.e.p[0], f.e.p[1], f.e.p[2]));
  if (env && mode !== 'online') targets.push(proj(env.orb[0], env.orb[1], env.orb[2]));
  for (const b of boxChunks) {
    const cp = proj((b[0] + b[1]) / 2, (b[2] + b[3]) / 2, (b[4] + b[5]) / 2);
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (let i = 0; i < 8; i++) {
      const q = proj(b[i & 1], b[2 + ((i >> 1) & 1)], b[4 + ((i >> 2) & 1)]);
      x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]);
    }
    const hides = targets.some((t) => t[2] > cp[2] - 0.4 && t[0] > x0 - 45 && t[0] < x1 + 45 && t[1] > y0 - 55 && t[1] < y1 + 45);
    const want = hides ? 0.18 : 1;
    b._a = (b._a === undefined ? 1 : b._a) + (want - (b._a === undefined ? 1 : b._a)) * 0.2;
    items.push({ d: cp[2], f: () => drawBox(b, b._a) });
  }
  if (env && mode !== 'online') addOrb(items, env.orb[0], env.orb[1], env.orb[2]);
  if (mode === 'online') {
    for (const o of MP.orbs) addOrb(items, o[1], o[2], o[3]);
    if (MP.tap) addTapMarker(items);
  }
  for (const f of flies) flyItems(f, alpha, items, labels);
  if (mode === 'online') for (const p of MP.players.values()) flyItems(p.fly, 1, items, labels);
  items.sort((a, b) => b.d - a.d).forEach((it) => it.f());
  if (mode === 'extreme') drawSwarm();

  for (const p of parts) {
    const q = proj(p.x, p.y, p.z);
    ctx.fillStyle = `rgba(${p.col},${Math.max(0, p.life)})`;
    ctx.beginPath(); ctx.arc(q[0], q[1], Math.max(1.5, 0.07 * q[3] * p.life), 0, 6.2832); ctx.fill();
  }
  ctx.font = '700 11px system-ui,sans-serif'; ctx.textAlign = 'center';
  for (const l of labels) { ctx.fillStyle = 'rgba(8,12,28,0.65)'; ctx.fillText(l.t, l.x + 1, l.y + 1); ctx.fillStyle = l.c; ctx.fillText(l.t, l.x, l.y); }
  if (flash > 0) {
    ctx.globalAlpha = Math.min(1, flash * 1.6); ctx.font = '800 44px system-ui,sans-serif'; ctx.fillStyle = '#ff7a5c'; ctx.fillText('TAG!', W / 2, Hh * 0.2); ctx.globalAlpha = 1;
  }
}

// ---- learning curve chart
function drawChart() {
  const c = $('chart'), g = c.getContext('2d'), w = c.width, h = c.height, d = w / c.getBoundingClientRect().width;
  g.clearRect(0, 0, w, h);
  const padL = 26 * d, padR = 6 * d, padT = 6 * d, padB = 16 * d;
  const iw = w - padL - padR, ih = h - padT - padB;
  const n = hist.length;
  let ymax = 4;
  for (const p of hist) ymax = Math.max(ymax, p.v * 1.15);
  if (mode !== 'extreme') ymax = Math.max(ymax, baseline * 1.3);
  const xmax = mode === 'extreme' ? Math.max(60, n) : Math.max(40, n);
  const X = (i) => padL + (i / xmax) * iw, Y = (v) => padT + ih - (v / ymax) * ih;
  g.font = `${10 * d}px system-ui,sans-serif`; g.fillStyle = '#8d97b5'; g.strokeStyle = 'rgba(255,255,255,0.08)'; g.lineWidth = 1 * d; g.textAlign = 'left';
  const step = ymax > 120 ? 100 : ymax > 60 ? 50 : ymax > 24 ? 10 : ymax > 12 ? 4 : ymax > 6 ? 2 : 1;
  for (let v = 0; v <= ymax; v += step) { g.beginPath(); g.moveTo(padL, Y(v)); g.lineTo(w - padR, Y(v)); g.stroke(); g.fillText(String(v), 4 * d, Y(v) + 3 * d); }
  g.fillText(mode === 'extreme' ? 'seconds →' : 'generations →', padL, h - 3 * d);
  if (mode !== 'extreme') {
    g.setLineDash([4 * d, 4 * d]); g.strokeStyle = 'rgba(255,107,107,0.7)'; g.beginPath(); g.moveTo(padL, Y(baseline)); g.lineTo(w - padR, Y(baseline)); g.stroke(); g.setLineDash([]);
    g.fillStyle = 'rgba(255,140,140,0.9)'; g.fillText(`random flailing ≈ ${baseline.toFixed(1)}`, padL + 4 * d, Y(baseline) - 3 * d);
  }
  if (!n) return;
  const col = mode === 'tag' ? '255,150,90' : mode === 'extreme' ? '255,106,60' : '110,231,183';
  g.fillStyle = `rgba(${col},0.35)`;
  hist.forEach((p, i) => { g.beginPath(); g.arc(X(i), Y(p.v), 1.8 * d, 0, 6.2832); g.fill(); });
  g.strokeStyle = `rgb(${col})`; g.lineWidth = 2.2 * d; g.beginPath();
  hist.forEach((p, i) => {
    let s = 0, k = 0; for (let j = Math.max(0, i - 9); j <= i; j++) { s += hist[j].v; k++; }
    const x = X(i), y = Y(s / k); i ? g.lineTo(x, y) : g.moveTo(x, y);
  });
  g.stroke();
}

// ---- HUD
function updateTexts() {
  const tag = mode === 'tag', ext = mode === 'extreme', onl = mode === 'online';
  $('kGen').textContent = ext ? 'Round' : 'Generation';
  $('kSteps').textContent = ext ? 'Round time' : 'Sim steps';
  $('kSkill').textContent = tag ? 'Tagger skill' : ext ? ($('selXType').value === 'infection' ? 'Infected' : '"It" flies') : 'Skill';
  $('uSkill').textContent = tag ? 'tags / 20s' : ext ? '/ ' + swInfo.n : 'orbs / 20s';
  $('kBest').textContent = tag ? 'Gap (avg)' : ext ? 'Tags' : onl ? 'Score' : 'Best ever';
  $('uBest').textContent = tag ? 'm' : ext ? 'total' : onl ? 'pts' : 'orbs';
  $('cTitle').textContent = ext ? 'Infected / "it" over time' : tag ? 'Tags per 20 s game' : 'Orbs per 20 s game';
  if (onl) { renderBoard(); return; }
  const legend = (a) => '<div class="legend">' + a.map((x) => `<span><i style="background:${x[0]}"></i>${x[1]}</span>`).join('') + '</div>';
  $('note').innerHTML = ext
    ? ($('selXType').value === 'infection'
      ? '<b>Extreme infection:</b> one to three flies start infected. An infected fly never gets cured: it chases the nearest healthy fly and each touch infects it, so the infection spreads like a wave. Healthy flies run away from the nearest infected one. Rounds restart on their own.' + legend([['#ff6a3c', 'infected'], ['#4db8ff', 'healthy']])
      : '<b>Extreme tag:</b> a few flies are "it". Touch a runner and you swap: they become "it", you become a runner and cannot be tagged for 3 seconds. The flies use a pre-trained brain, so this mode does not learn.' + legend([['#ff6a3c', '"it"'], ['#4db8ff', 'runner']]))
    : tag
      ? '<b>Tag mode:</b> two separate brains. The <b style="color:#ffae85">tagger</b> must touch the <b style="color:#8fd8ff">runner</b>; the runner is rewarded for staying away. They take turns improving against each other, so the curve can go up and down as one side finds a better trick. Each tag respawns the runner.' + legend([['#ff9a3c', 'tagger'], ['#4db8ff', 'runner'], ['#fff1a8', 'leg gripping']])
      : '<b>How it learns:</b> a small neural net steers the creature\'s two front legs. Every generation, 64 slightly different brains play full 20-second games in a background thread and the net is nudged toward whatever scored more (an evolution strategy). Legs that grip a surface glow; grip, push and let go is the only way to move.' + legend([['#ffd23f', 'orb (touch it)'], ['#6ee7b7', 'leg gripping'], ['#ff6b6b', 'free leg']]);
}
function updateRows() {
  const M = MAPS[mapIdx];
  $('xopts').hidden = mode !== 'extreme';
  $('tapRow').hidden = !(M.local && (mode === 'solo' || mode === 'online'));
  $('lblLearn').hidden = mode === 'extreme';
  $('bPause').textContent = paused ? 'Resume ' + (mode === 'extreme' ? 'game' : 'learning') : 'Pause ' + (mode === 'extreme' ? 'game' : 'learning');
  document.querySelectorAll('#seg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  if (typeof updateVrUi === 'function') updateVrUi();
}
function updateHud() {
  if (mode === 'extreme') {
    const n = swInfo.n, b = swCurr;
    $('sGen').textContent = b ? b[5] : 0;
    $('sSkill').textContent = b ? b[3] : 0;
    $('sSteps').textContent = b ? b[1].toFixed(0) + 's' : '0s';
    $('sBest').textContent = b ? b[2] : 0;
    $('cLabel').textContent = b ? `${b[3]} of ${n}` : 'starting…';
    drawChart();
    return;
  }
  $('sGen').textContent = gen;
  $('sSteps').textContent = steps >= 1e6 ? (steps / 1e6).toFixed(1) + 'M' : (steps / 1e3).toFixed(0) + 'k';
  let s = 0, k = 0; for (let j = Math.max(0, hist.length - 10); j < hist.length; j++) { s += hist[j].v; k++; }
  const skill = k ? s / k : 0;
  for (const p of hist) best = Math.max(best, p.v);
  $('sSkill').textContent = skill.toFixed(1);
  if (mode === 'tag') {
    let gs = 0, gk = 0; for (let j = Math.max(0, hist.length - 10); j < hist.length; j++) { gs += hist[j].gap; gk++; }
    $('sBest').textContent = (gk ? gs / gk : 0).toFixed(1);
  } else if (mode === 'online') $('sBest').textContent = String(myScore());
  else $('sBest').textContent = best.toFixed(1);
  $('cLabel').textContent = hist.length ? (mode === 'tag' ? `gen ${gen}: ${who} learning` : `gen ${gen}: ${skill.toFixed(1)} avg`) : 'waiting for first generation…';
  drawChart();
}
function toast(msg, ms) { if (typeof vrToast === 'function') vrToast(msg); $('toast').textContent = msg; $('toast').hidden = false; MP.toastT = performance.now() + (ms || 3500); }

// ======================================================================= extreme tag (swarm) streaming
let swWorker = null, swLocal = null, swLocalTimer = null, swRun = 0, swPrev = null, swCurr = null, swT0 = 0, swT1 = 0, swPeriod = 50;
let swInfo = { n: 0, mode: 'infection' }, swPos = new Float32Array(0), swRound = -1, swLastSample = -1, swStatusSeen = 0, swCount = 0;
function swSend(m) { if (swWorker) swWorker.postMessage(m); }
function stopSwarm() {
  swRun++;
  if (swWorker) { try { swWorker.postMessage({ cmd: 'stop' }); } catch (e) { /* ignore */ } swWorker.terminate(); swWorker = null; }
  clearInterval(swLocalTimer); swLocal = null; swPrev = swCurr = null; swInfo = { n: 0, mode: swInfo.mode };
}
function startSwarm() {
  stopSwarm();
  const brain = bestFetchBrain(mapIdx);
  const opts = { map: mapIdx, n: +$('selXCount').value, mode: $('selXType').value, thetaT: brain, thetaR: brain, seed: (Math.random() * 1e9) | 0 };
  swInfo = { n: opts.n, mode: opts.mode };
  hist.length = 0; swRound = -1; swLastSample = -1; swStatusSeen = 0;
  const my = swRun;
  try {
    const src = 'const GTAG_LIB = ' + GTAG_LIB.toString() + ';\n(' + swarmWorkerMain.toString() + ')();';
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    w.onmessage = (e) => { if (my === swRun && e.data.type === 'snap') onSwarmSnap(e.data.buf); };
    w.onerror = () => { if (my === swRun && swWorker === w) { swWorker = null; startSwarmLocal(opts); } };
    swWorker = w;
    w.postMessage({ cmd: 'start', opts });
    w.postMessage({ cmd: 'speed', v: playSpeed });
    if (paused) w.postMessage({ cmd: 'pause', v: true });
  } catch (e) { swWorker = null; startSwarmLocal(opts); }
  updateTexts();
}
function startSwarmLocal(opts) {
  swLocal = new lib.Swarm(opts);
  let acc = 0;
  swLocalTimer = setInterval(() => { if (!paused) { acc += playSpeed; while (acc >= 1) { swLocal.step(); acc--; } } onSwarmSnap(swLocal.snapshot()); }, 50);
}
function burstSmall(o, col) {
  for (let i = 0; i < 6; i++) {
    const a = Math.random() * 6.283, s = 1 + Math.random() * 2;
    parts.push({ x: o[0], y: o[1], z: o[2], vx: Math.cos(a) * s, vy: Math.sin(a) * s, vz: 2 + Math.random() * 2, life: 0.8, col });
  }
}
function onSwarmSnap(buf) {
  const now = performance.now();
  swPrev = swCurr; swCurr = buf; swT0 = swT1; swT1 = now;
  if (swT0) swPeriod = Math.max(25, Math.min(250, swT1 - swT0));
  if (buf[5] !== swRound) { swRound = buf[5]; hist.length = 0; swLastSample = -1; swStatusSeen = 0; if (swRound > 1) toast('New round', 2000); }
  if (buf[1] - swLastSample >= 1) { swLastSample = buf[1]; hist.push({ gen: Math.round(buf[1]), v: buf[3], gap: 0 }); }
  if (buf[4] !== swStatusSeen) {
    swStatusSeen = buf[4];
    if (buf[4] === 1) toast(`All ${swInfo.n} flies infected after ${buf[1].toFixed(0)} s!`, 6000);
    else if (buf[4] === 2) toast(swInfo.mode === 'infection' ? `Time is up: ${swInfo.n - buf[3]} flies survived` : `Round over: ${buf[2]} tags`, 6000);
  }
  if (swPrev && swPrev.length === buf.length) {
    let cnt = 0;
    for (let i = 0; i < swInfo.n && cnt < 16; i++) { const o = 8 + i * 10; if ((buf[o + 9] & 16) && !(swPrev[o + 9] & 16)) { cnt++; burstSmall([buf[o], buf[o + 1], buf[o + 2]], '255,200,90'); } }
  }
  if (++swCount % 4 === 0) dirtyHud = true;
}

// ======================================================================= online multiplayer
const MP = { ws: null, on: false, id: null, name: '', room: '', gameMode: '', it: null, players: new Map(), orbs: [], board: [], tap: null, lastSend: 0, toastT: 0, sp: [0, 0, 0], sT: -1, kick: 0, w: null, wt: 0, goal: [0, 0, 0] };
let tapMark = null, myName = '';
try { myName = localStorage.getItem('flysim.name') || ''; } catch (e) { /* ignore */ }
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function serverUrl() {
  const q = new URLSearchParams(location.hash.slice(1));
  let base = q.get('server') || '__FLYSIM_SERVER__';
  if (!base || base.startsWith('__FLYSIM')) base = /^https?:$/.test(location.protocol) ? location.origin : '';
  return base ? base.replace(/^http/, 'ws').replace(/\/$/, '') : '';
}
function connectOnline(name, gm) {
  return new Promise((resolve, reject) => {
    const url = serverUrl();
    if (!url) { reject(new Error('No multiplayer server address. Open this page from your Fly Sim server (the Render link).')); return; }
    let ws; try { ws = new WebSocket(url); } catch (e) { reject(new Error('Could not connect to the server.')); return; }
    let done = false;
    const fail = (msg) => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch (e) { /* ignore */ } reject(new Error(msg)); };
    const timer = setTimeout(() => fail('The server did not answer. If it was asleep, wait a minute and try again.'), 60000);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'join', name, mode: gm }));
    ws.onerror = () => fail('Could not reach the multiplayer server.');
    ws.onclose = () => { if (!done) fail('The connection closed before joining.'); else if (MP.ws === ws) onlineClosed(); };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!done) {
        if (m.t === 'error') fail(m.msg || 'Could not join.');
        else if (m.t === 'welcome') { done = true; clearTimeout(timer); MP.ws = ws; setupOnline(m); resolve(); }
        return;
      }
      onlineMsg(m);
    };
  });
}
function setupOnline(m) {
  MP.on = true; MP.id = m.id; MP.name = m.name; MP.room = m.room; MP.gameMode = m.mode; MP.it = m.it; MP.orbs = m.orbs || []; MP.board = m.board || [];
  MP.players = new Map(); MP.tap = null; MP.sT = -1; MP.kick = 0; MP.w = null;
  for (const [id, name] of m.players) if (id !== m.id) addRemote(id, name);
}
function leaveOnline() {
  if (MP.ws) { const w = MP.ws; MP.ws = null; w.onclose = null; try { w.close(); } catch (e) { /* ignore */ } }
  MP.on = false; MP.players = new Map(); MP.tap = null; MP.it = null; MP.orbs = [];
}
function onlineClosed() {
  MP.ws = null; MP.on = false;
  if (mode === 'online') { mode = 'solo'; startTraining(true); toast('Disconnected from the server. You are practising offline now.', 6000); }
}
function palFor(p) {
  const h = (p.id * 47) % 360;
  return { body: [`hsl(${h},80%,88%)`, `hsl(${h},55%,40%)`], eye: '#10253a', leg: `hsl(${h},85%,62%)`, hand: `hsl(${h},90%,85%)`, legT: '#d6fff0', handT: '#ffffff', glow: '160,255,210', trail: '120,200,255', wing: `hsla(${h},90%,80%,0.45)`, wingS: `hsla(${h},90%,90%,0.8)`, label: p.name, lc: `hsl(${h},90%,78%)` };
}
function addRemote(id, name) {
  const e = { p: new Float64Array([0, 0, 0]), h: new Float64Array([0.25, 0.2, -0.2, -0.25, 0.2, -0.2]), c: [false, false] };
  const p = { id, name, e, snaps: [], itNow: false, base: null, fly: null };
  p.base = palFor(p);
  p.fly = makeFly(e, p.base);
  MP.players.set(id, p);
  return p;
}
const nameOf = (id) => (id === MP.id ? 'You' : (MP.players.get(id) || {}).name || 'Someone');
function onlineMsg(m) {
  if (m.t === 'st') {
    const now = performance.now();
    for (const d of m.d) {
      const id = d[0]; if (id === MP.id) continue;
      const p = MP.players.get(id) || addRemote(id, '?');
      p.snaps.push({ t: now, p: [d[1], d[2], d[3]], h: d.slice(4, 10), c: d[10] | 0 });
      if (p.snaps.length > 8) p.snaps.shift();
    }
  } else if (m.t === 'join') { if (m.id !== MP.id) { addRemote(m.id, m.name); toast(`${m.name} joined`, 2200); } }
  else if (m.t === 'leave') { const p = MP.players.get(m.id); if (p) toast(`${p.name} left`, 2200); MP.players.delete(m.id); }
  else if (m.t === 'it') { MP.it = m.id; dirtyHud = true; if (m.id === MP.id) toast('You are IT! Tag someone.', 3000); else if (m.id !== null && MP.gameMode === 'tag') toast(`${nameOf(m.id)} is IT`, 2200); }
  else if (m.t === 'tag') { burst(m.at, '255,110,90'); flash = 0.7; toast(`${nameOf(m.from)} tagged ${nameOf(m.to)}`, 2500); }
  else if (m.t === 'orbs') MP.orbs = m.o;
  else if (m.t === 'got') burst(m.at, '255,224,100');
  else if (m.t === 'board') { MP.board = m.b; MP.it = m.it; dirtyHud = true; renderBoard(); }
}
function updateRemotes(now) {
  const t = now - 120;
  for (const p of MP.players.values()) {
    const S = p.snaps; if (!S.length) continue;
    let a = S[0], b = S[S.length - 1];
    for (let i = S.length - 1; i >= 0; i--) if (S[i].t <= t) { a = S[i]; b = S[i + 1] || S[i]; break; }
    const u = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 1, e = p.e;
    const jump = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1]) > 6;
    for (let k = 0; k < 3; k++) e.p[k] = jump ? b.p[k] : a.p[k] + (b.p[k] - a.p[k]) * u;
    for (let k = 0; k < 6; k++) e.h[k] = a.h[k] + (b.h[k] - a.h[k]) * u;
    e.c[0] = !!(b.c & 1); e.c[1] = !!(b.c & 2);
    const f = p.fly; f.pp = [e.p[0], e.p[1], e.p[2]]; f.ph.set(e.h);
    const last = f.trail[f.trail.length - 1];
    if (!last || Math.hypot(last[0] - e.p[0], last[1] - e.p[1], last[2] - e.p[2]) > 0.12) { f.trail.push([e.p[0], e.p[1], e.p[2]]); if (f.trail.length > 40) f.trail.shift(); }
    const it = MP.gameMode === 'tag' && MP.it === p.id;
    if (it !== p.itNow) { p.itNow = it; f.pal = it ? Object.assign({}, PAL.tagger, { label: p.name + ' (IT)' }) : p.base; }
  }
  if (flies[0] && mode === 'online') {
    const me = MP.gameMode === 'tag' && MP.it === MP.id;
    const want = me ? 'it' : 'you';
    if (flies[0].palKind !== want) { flies[0].palKind = want; flies[0].pal = me ? Object.assign({}, PAL.tagger, { label: 'YOU (IT)' }) : PAL.you; }
  }
}
// where the player's own fly is heading: your tap, else the game's objective
function onlineGoal(out) {
  const p = env.p;
  if (MP.tap) { out[0] = MP.tap.x; out[1] = MP.tap.y; out[2] = MP.tap.z; return; }
  if (MP.gameMode === 'notag') {
    let best = null, bd = 1e18;
    for (const o of MP.orbs) { const d = (o[1] - p[0]) ** 2 + (o[2] - p[1]) ** 2 + (o[3] - p[2]) ** 2; if (d < bd) { bd = d; best = o; } }
    if (best) { out[0] = best[1]; out[1] = best[2]; out[2] = best[3]; return; }
  } else if (MP.it !== null) {
    if (MP.it === MP.id) {
      let best = null, bd = 1e18;
      for (const q of MP.players.values()) { if (!q.snaps.length) continue; const d = (q.e.p[0] - p[0]) ** 2 + (q.e.p[1] - p[1]) ** 2 + (q.e.p[2] - p[2]) ** 2; if (d < bd) { bd = d; best = q; } }
      if (best) { out[0] = best.e.p[0]; out[1] = best.e.p[1]; out[2] = best.e.p[2]; return; }
    } else {
      const it = MP.players.get(MP.it);
      if (it && it.snaps.length && Math.hypot(it.e.p[0] - p[0], it.e.p[1] - p[1], it.e.p[2] - p[2]) < 20) { lib.fleePoint(env, p[0], p[1], p[2], it.e.p[0], it.e.p[1], it.e.p[2], out); return; }
    }
  }
  const now = performance.now();   // nothing to do: wander
  if (!MP.w || MP.wt < now || Math.hypot(MP.w[0] - p[0], MP.w[1] - p[1]) < 1.2) {
    for (let k = 0; k < 10; k++) {
      const a = Math.random() * 6.283, d = 4 + Math.random() * 6;
      const x = Math.max(-env.Lx + 2, Math.min(env.Lx - 2, p[0] + Math.cos(a) * d)), y = Math.max(-env.Ly + 2, Math.min(env.Ly - 2, p[1] + Math.sin(a) * d)), z = 0.8 + Math.random() * 2;
      if (env.free(x, y, z, 0.8)) { MP.w = [x, y, z]; break; }
    }
    MP.wt = now + 5000 + Math.random() * 5000;
  }
  if (MP.w) { out[0] = MP.w[0]; out[1] = MP.w[1]; out[2] = MP.w[2]; } else { out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; }
}
function onlineStep() {
  const g = MP.goal;
  onlineGoal(g);
  env.orb[0] = g[0]; env.orb[1] = g[1]; env.orb[2] = g[2]; env.opv.fill(0);
  const t = env.t * CFG.dt;
  if (MP.sT < 0) { MP.sp = [env.p[0], env.p[1], env.p[2]]; MP.sT = t; }
  else if (t - MP.sT >= 2.5) {   // stuck against a wall although the goal is far: shake it loose
    if (Math.hypot(env.p[0] - MP.sp[0], env.p[1] - MP.sp[1], env.p[2] - MP.sp[2]) < 0.7 && Math.hypot(g[0] - env.p[0], g[1] - env.p[1], g[2] - env.p[2]) > 2) MP.kick = t + 1;
    MP.sp = [env.p[0], env.p[1], env.p[2]]; MP.sT = t;
  }
  env.writeObs();
  net.forward(thetaA || zeroTheta, env.obs, act);
  if (MP.kick > t) for (let k = 0; k < lib.ACT; k++) act[k] = 0.4 * act[k] + 0.6 * (Math.random() * 2 - 1);
  env.step(act);
  if (MP.tap && Math.hypot(env.p[0] - MP.tap.x, env.p[1] - MP.tap.y, env.p[2] - MP.tap.z) < 1.3) { MP.tap = null; toast('Reached the spot!', 1800); }
}
const r3 = (v) => Math.round(v * 1000) / 1000;
function sendOnlineState(now) {
  if (!MP.ws || MP.ws.readyState !== 1 || now - MP.lastSend < 100) return;
  MP.lastSend = now;
  const vr = typeof xrOnlineState === 'function' ? xrOnlineState() : null;
  const p = vr ? vr.p : env.p, h = vr ? vr.h : env.h, c = vr ? vr.c : (env.c[0] ? 1 : 0) | (env.c[1] ? 2 : 0);
  MP.ws.send(JSON.stringify({ t: 's', p: [r3(p[0]), r3(p[1]), r3(p[2])], h: Array.from(h, r3), c }));
}
function myScore() { const r = MP.board.find((x) => x[0] === MP.id); return r ? r[2] : 0; }
function renderBoard() {
  if (mode !== 'online') return;
  const rows = MP.board.map((r, i) => {
    const me = r[0] === MP.id, it = MP.gameMode === 'tag' && MP.it === r[0];
    return `<div class="brow${me ? ' me' : ''}"><span class="rk">${i + 1}</span><span class="nm">${esc(r[1])}${me ? ' (you)' : ''}${it ? ' <b class="itb">IT</b>' : ''}</span><span class="sc">${r[2]}</span></div>`;
  }).join('');
  $('note').innerHTML = `<b>${MP.gameMode === 'tag' ? 'Tag' : 'No tag'} room</b> <span class="dim">${esc(MP.room)} · ${MP.players.size + 1} online</span><div class="board">${rows || '<i>waiting for scores…</i>'}</div><div class="hint">${MP.gameMode === 'tag' ? 'Whoever is "it" chases. Touch someone to pass it on (+1 for the tagger).' : 'Touch orbs to score (+1 each).'} Tap the floor to send your fly somewhere. It keeps learning while it plays.</div>`;
}

// ======================================================================= tap to go
function tapEnabled() { return $('cTap').checked && MAPS[mapIdx].local && (mode === 'online' || mode === 'solo'); }
function screenToFloor(sx, sy) {
  setupCam();
  const a = (sx - C.ox) / C.f, b = -(sy - C.oy) / C.f;
  const dx = C.fx + a * C.rx + b * C.ux, dy = C.fy + a * C.ry + b * C.uy, dz = C.fz + a * C.rz + b * C.uz;
  if (dz >= -1e-4) return null;
  const t = -C.cz / dz; if (t <= 0) return null;
  return [C.cx + dx * t, C.cy + dy * t, 0];
}
function tapAt(sx, sy) {
  if (!tapEnabled() || !env) return;
  const hit = screenToFloor(sx, sy);
  if (!hit) { toast('Tap the floor of the arena', 1800); return; }
  const M = MAPS[mapIdx];
  const x = Math.max(-M.Lx + 1, Math.min(M.Lx - 1, hit[0])), y = Math.max(-M.Ly + 1, Math.min(M.Ly - 1, hit[1])), z = 1.0;
  if (!env.free(x, y, z, 0.6)) { toast('That spot is inside an obstacle. Tap open floor.', 2000); return; }
  if (mode === 'online') MP.tap = { x, y, z };
  else { env.orb[0] = x; env.orb[1] = y; env.orb[2] = z; env.prevD = env.dist(); tapMark = { x, y, z }; }
  toast('Your fly is heading there. It learns as it goes.', 2200);
}

// ======================================================================= join dialog
function showJoin(msg) { $('join').hidden = false; $('inName').value = myName; $('joinMsg').textContent = msg || ''; setTimeout(() => { try { $('inName').focus(); } catch (e) { /* ignore */ } }, 60); }
function hideJoin() { $('join').hidden = true; }
async function doJoin(gm) {
  const name = $('inName').value.replace(/[^A-Za-z0-9 _\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  if (name.length < 2) { $('joinMsg').textContent = 'Pick a username with 2 to 16 letters or numbers.'; return; }
  myName = name; try { localStorage.setItem('flysim.name', name); } catch (e) { /* ignore */ }
  $('joinMsg').textContent = 'Connecting… (a sleeping free server can take up to a minute to wake up)';
  $('jTag').disabled = $('jNoTag').disabled = true;
  try {
    await connectOnline(name, gm);
    hideJoin(); mode = 'online';
    startTraining(true);
    toast(`Joined ${MP.room} as ${MP.name}`, 3000);
  } catch (e) { $('joinMsg').textContent = e.message; }
  $('jTag').disabled = $('jNoTag').disabled = false;
}

// ---- main loop
let last = performance.now(), acc = 0, playSpeed = 1;
function updateEp() {
  const SD = CFG.dt;
  let html;
  if (mode === 'extreme') {
    const b = swCurr;
    html = b ? `${swInfo.mode === 'infection' ? 'Infected' : '"It" flies'}: <b>${b[3]}</b> / ${swInfo.n} &nbsp;·&nbsp; round ${b[5]} &nbsp;·&nbsp; ${b[1].toFixed(0)}s &nbsp;·&nbsp; tags ${b[2]}${b[4] === 1 ? ' &nbsp;·&nbsp; <b>ALL INFECTED</b>' : b[4] === 2 ? ' &nbsp;·&nbsp; <b>ROUND OVER</b>' : ''}` : 'Starting the swarm…';
  } else if (mode === 'online') {
    const it = MP.gameMode === 'tag' ? ` &nbsp;·&nbsp; IT: <b>${esc(nameOf(MP.it))}</b>` : '';
    html = `Room <b>${esc(MP.room)}</b> &nbsp;·&nbsp; ${MP.players.size + 1} online${it} &nbsp;·&nbsp; your score <b>${myScore()}</b> &nbsp;·&nbsp; ${MP.tap ? 'heading to your tap' : 'auto'}`;
  } else if (mode === 'tag') {
    html = `Tags this game: <b>${score()}</b> &nbsp;·&nbsp; time ${(timeSteps() * SD).toFixed(1)}s &nbsp;·&nbsp; gap ${tenv ? tenv.gap().toFixed(1) : 0} m &nbsp;·&nbsp; last game: ${lastScore === null ? '-' : lastScore + ' tags'}`;
  } else {
    html = `Orbs this run: <b>${score()}</b> &nbsp;·&nbsp; time ${(timeSteps() * SD).toFixed(1)}s &nbsp;·&nbsp; last run: ${lastScore === null ? '-' : lastScore + ' orbs'}`;
  }
  if (html !== updateEp.prev) { updateEp.prev = html; $('ep').innerHTML = html; }
}
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000); last = now; tNow = now / 1000;
  if (typeof xrActive === 'function' && xrActive()) { requestAnimationFrame(frame); return; }   // VR has taken over the screen
  const SD = CFG.dt;
  if (mode !== 'extreme') {
    acc += dt * (mode === 'online' ? 1 : playSpeed);
    let guard = 0;
    if (thetaA && env !== undefined && (env || tenv)) { while (acc >= SD && guard++ < 12) { acc -= SD; simStep(); } if (guard >= 12) acc = 0; } else acc = 0;
  }
  for (const p of parts) { p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt; p.vz -= 6 * dt; p.life -= dt * 1.4; }
  for (let i = parts.length - 1; i >= 0; i--) if (parts[i].life <= 0) parts.splice(i, 1);
  flash = Math.max(0, flash - dt);
  if (!$('toast').hidden && now > MP.toastT) $('toast').hidden = true;
  const M = MAPS[mapIdx];
  if (mode === 'online') { updateRemotes(now); sendOnlineState(now); }
  if (cam.auto && !dragging) { if (M.long) cam.az = cam.baseAz + 0.28 * Math.sin(tNow * 0.12); else if (mode === 'extreme') cam.az += dt * 0.04; else cam.az += dt * 0.08; }
  if (mode !== 'extreme' && M.long) {   // follow the action along the long map
    let fx = 0; for (const f of flies) fx += f.e.p[0]; fx /= flies.length;
    const tgt = Math.max(-M.Lx + 5.5, Math.min(M.Lx - 5.5, fx));
    cam.tx += (tgt - cam.tx) * Math.min(1, dt * 3);
  } else if (mode !== 'extreme' && M.local && flies.length) {   // big maps: follow our fly
    const f = flies[0], k = Math.min(1, dt * 2.5);
    cam.tx += (f.e.p[0] - cam.tx) * k; cam.ty += (f.e.p[1] - cam.ty) * k;
  }
  updateEp();
  drawScene(acc / SD);
  if (dirtyHud) { dirtyHud = false; updateHud(); }
  requestAnimationFrame(frame);
}

// ---- input
let dragging = false, lx = 0, ly = 0, downX = 0, downY = 0, downT = 0, moved = 0;
cv.addEventListener('pointerdown', (e) => { dragging = true; lx = downX = e.clientX; ly = downY = e.clientY; downT = performance.now(); moved = 0; cv.classList.add('drag'); cv.setPointerCapture(e.pointerId); });
cv.addEventListener('pointerup', (e) => {
  const was = dragging; dragging = false; cv.classList.remove('drag');
  if (was && moved < 7 && performance.now() - downT < 450) tapAt(e.clientX, e.clientY);   // a tap (not a camera drag) sends the fly there
});
cv.addEventListener('pointercancel', () => { dragging = false; cv.classList.remove('drag'); });
cv.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  moved = Math.max(moved, Math.hypot(e.clientX - downX, e.clientY - downY));
  cam.az -= (e.clientX - lx) * 0.006; cam.baseAz = cam.az; cam.el = Math.max(0.08, Math.min(1.45, cam.el + (e.clientY - ly) * 0.005));
  lx = e.clientX; ly = e.clientY;
});
cv.addEventListener('wheel', (e) => { e.preventDefault(); const M = MAPS[mapIdx]; const mx = mode === 'extreme' || M.local ? 150 : 30; cam.dist = Math.max(6, Math.min(mx, cam.dist * Math.exp(e.deltaY * 0.001))); }, { passive: false });
$('cAuto').addEventListener('change', (e) => { cam.auto = e.target.checked; });
$('bPause').addEventListener('click', () => {
  paused = !paused; if (paused) saveSlot();
  if (mode === 'extreme') swSend({ cmd: 'pause', v: paused });
  else if (worker) worker.postMessage({ cmd: paused ? 'pause' : 'resume' }); else if (!paused) localLoop();
  $('bPause').classList.toggle('primary', !paused); updateRows();
});
$('bReset').addEventListener('click', () => {
  if (mode !== 'extreme') {
    if (store.get(slotKey(slotMode(), mapIdx)) && !confirm('Erase the saved fly for this mode and map and start from scratch?')) return;
    store.del(slotKey(slotMode(), mapIdx));
  }
  startTraining(false, true);
});
$('bSave').addEventListener('click', () => { if (!saveSlot(true)) setStatus('Nothing to save yet: wait for the first generation.'); });
addEventListener('pagehide', () => saveSlot());
addEventListener('beforeunload', () => saveSlot());
document.addEventListener('visibilitychange', () => { if (document.hidden) saveSlot(); });
function ensureBigMap() { const M = MAPS[mapIdx]; if (M.Lx * M.Ly < 700) { mapIdx = MAPS.findIndex((m) => m.id === 'mega'); $('selMap').value = String(mapIdx); } }
document.querySelectorAll('#seg button').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.mode === mode) return;
  saveSlot(); mode = b.dataset.mode;
  if (mode === 'extreme') ensureBigMap();
  startTraining($('cKeep').checked);
}));
$('selMap').addEventListener('change', (e) => {
  saveSlot(); mapIdx = +e.target.value;
  if (mode === 'online') mode = 'solo';
  startTraining($('cKeep').checked);
  if (MAPS[mapIdx].online) showJoin();
});
$('selXType').addEventListener('change', () => startTraining(false));
$('selXCount').addEventListener('change', () => startTraining(false));
$('selLearn').addEventListener('change', (e) => { delayMs = +e.target.value; if (worker) worker.postMessage({ cmd: 'delay', ms: delayMs }); });
$('selPlay').addEventListener('change', (e) => { playSpeed = +e.target.value; if (mode === 'extreme') swSend({ cmd: 'speed', v: playSpeed }); });
$('jTag').addEventListener('click', () => doJoin('tag'));
$('jNoTag').addEventListener('click', () => doJoin('notag'));
$('jCancel').addEventListener('click', hideJoin);
$('inName').addEventListener('keydown', (e) => { if (e.key === 'Escape') hideJoin(); });
window.addEventListener('resize', resize);
