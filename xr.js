
// ======================================================================= WebXR (Meta Quest 3): be the fly
// Gorilla-Tag style movement: your head is the fly's body. When a hand touches a surface it stays fixed in the world, so
// moving the hand moves you the opposite way. Let go and you keep your momentum (gravity pulls you down).
// Sim coordinates are z-up; three.js is y-up, so the whole world sits in a group rotated by -90 degrees about x: (x,y,z) -> (x,z,-y).
const X = { supported: false, on: false, session: null, T: null, kind: 'free', renderer: null, scene: null, camera: null, rig: null, world: null, mapGroup: null,
  henv: null, vs: null, crowd: null, mapBuilt: -1, dio: false, place: null, msg: '', msgT: 0, hudT: 0, simAcc: 0, last: 0, score: 0, vel: [0, 0, 0], hist: [], prevHead: null,
  hands: { left: null, right: null }, ctl: [], latch: { turn: 0, a: false, b: false, x: false }, sentHuman: 0, lastEv: '', evKey: '', freeOrb: [0, 0, 0] };
const xrActive = () => X.on;
const SNAP = Math.PI / 4, HAND_R = 0.09, VMAX = 10;

function vrToast(msg) { X.msg = msg; X.msgT = performance.now() + 3500; }
function updateVrUi() {
  const row = $('vrRow'); if (!row) return;
  row.hidden = !X.supported;
  $('vrHelp').hidden = X.supported;
  $('vrHelp').textContent = 'Want VR? Open this page in the Meta Quest Browser (it must be the https link) and an Enter VR button appears here.';
}
function xrOnBrain() {
  if (X.on && X.kind === 'watch' && X.crowd && thetaA) X.crowd.setBrain(thetaA);
}
function xrOnlineState() {
  if (!X.on || X.kind !== 'online' || !X.henv) return null;
  const hp = headSim(), h = [];
  for (const side of ['left', 'right']) {
    const H = X.hands[side];
    if (H && H.sim) { let dx = H.sim[0] - hp[0], dy = H.sim[1] - hp[1], dz = H.sim[2] - hp[2]; const n = Math.hypot(dx, dy, dz); if (n > 0.8) { dx *= 0.8 / n; dy *= 0.8 / n; dz *= 0.8 / n; } h.push(dx, dy, dz); }
    else h.push(side === 'left' ? 0.25 : -0.25, 0.2, -0.2);
  }
  // order matches the sim: leg 0 then leg 1
  return { p: hp, h, c: (X.hands.left && X.hands.left.touch ? 1 : 0) | (X.hands.right && X.hands.right.touch ? 2 : 0) };
}
(async function detect() {
  try { X.supported = !!(navigator.xr && await navigator.xr.isSessionSupported('immersive-vr')); } catch (e) { X.supported = false; }
  updateVrUi();
})();

// ---------------------------------------------------------------- three.js setup (loaded lazily)
function loadThree() {
  if (X.T) return X.T;
  (0, eval)($('three-src').textContent);
  X.T = window.THREE;
  return X.T;
}
let _tmp = null;
function setupThree() {
  const T = loadThree();
  if (X.renderer) return;
  const r = new T.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  r.xr.enabled = true; r.setPixelRatio(1); r.setSize(2, 2);
  r.domElement.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(r.domElement);
  X.renderer = r;
  const scene = new T.Scene(); scene.background = new T.Color(0x0a0f1f); scene.fog = new T.Fog(0x0a0f1f, 40, 140);
  scene.add(new T.HemisphereLight(0xdfe8ff, 0x28324f, 1.05));
  const sun = new T.DirectionalLight(0xffffff, 0.8); sun.position.set(0.4, 1, 0.3); scene.add(sun);
  X.scene = scene;
  const cam = new T.PerspectiveCamera(70, 1, 0.03, 400); X.camera = cam;
  const rig = new T.Group(); rig.add(cam); scene.add(rig); X.rig = rig;
  X.world = new T.Group(); X.world.rotation.x = -Math.PI / 2; scene.add(X.world);
  X.mapGroup = new T.Group(); X.world.add(X.mapGroup);
  _tmp = { p: new T.Vector3(), q: new T.Quaternion(), s: new T.Vector3(), m: new T.Matrix4(), c: new T.Color(), a: new T.Vector3(), b: new T.Vector3(), up: new T.Vector3(0, 1, 0), v: new T.Vector3(), q2: new T.Quaternion() };
  // fly field (instanced bodies / legs / hands / wings for up to 600 flies)
  X.field = new FlyField(T, 620); X.world.add(X.field.group);
  X.orbs = new OrbSet(T, 40); X.world.add(X.orbs.group);
  // dio marker (you, when looking at the miniature)
  X.marker = new T.Mesh(new T.SphereGeometry(0.5, 12, 8), new T.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 })); X.marker.visible = false; X.world.add(X.marker);
  // own legs (lines from your head to your hands)
  X.legs = [0, 1].map(() => { const m = new T.Mesh(new T.CylinderGeometry(0.012, 0.012, 1, 6), new T.MeshBasicMaterial({ color: 0x6ee7b7 })); m.geometry.translate(0, 0.5, 0); m.visible = false; scene.add(m); return m; });
  // head-locked HUD
  const cv = document.createElement('canvas'); cv.width = 768; cv.height = 192; X.hudCv = cv; X.hudCtx = cv.getContext('2d');
  X.hudTex = new T.CanvasTexture(cv);
  const hud = new T.Mesh(new T.PlaneGeometry(0.62, 0.155), new T.MeshBasicMaterial({ map: X.hudTex, transparent: true, depthTest: false }));
  hud.position.set(0, -0.3, -0.85); hud.renderOrder = 999; cam.add(hud); X.hud = hud;
  // controllers
  for (let i = 0; i < 2; i++) {
    const c = r.xr.getController(i); rig.add(c);
    const ball = new T.Mesh(new T.SphereGeometry(0.045, 10, 8), new T.MeshBasicMaterial({ color: 0xdfe8ff })); c.add(ball); c.userData.ball = ball;
    c.addEventListener('connected', (e) => { c.userData.src = e.data; const hd = e.data.handedness; if (hd === 'left' || hd === 'right') X.hands[hd] = Object.assign(X.hands[hd] || {}, { ctl: c, prev: new T.Vector3(), prevOk: false, touch: false, sim: null }); });
    c.addEventListener('disconnected', () => { for (const k of ['left', 'right']) if (X.hands[k] && X.hands[k].ctl === c) X.hands[k] = null; });
    X.ctl.push(c);
  }
}

class FlyField {
  constructor(T, max) {
    this.T = T; this.max = max; this.group = new T.Group();
    const mk = (geo, mat, n, col) => { const m = new T.InstancedMesh(geo, mat, n); m.instanceMatrix.setUsage(T.DynamicDrawUsage); m.frustumCulled = false; m.count = 0; if (col) { m.setColorAt(0, new T.Color(1, 1, 1)); m.instanceColor.setUsage(T.DynamicDrawUsage); } this.group.add(m); return m; };
    const leg = new T.CylinderGeometry(0.022, 0.022, 1, 5); leg.translate(0, 0.5, 0);
    const lam = () => new T.MeshLambertMaterial({ color: 0xffffff });
    this.body = mk(new T.SphereGeometry(0.2, 9, 7), lam(), max, true);
    this.legs = mk(leg, lam(), max * 2, true);
    this.hands = mk(new T.SphereGeometry(0.055, 6, 4), lam(), max * 2, true);
    this.wings = mk(new T.SphereGeometry(1, 6, 4), new T.MeshBasicMaterial({ color: 0xcfe8ff, transparent: true, opacity: 0.45 }), max * 2, false);
    this.nb = this.nl = this.nh = this.nw = 0;
  }
  begin() { this.nb = this.nl = this.nh = this.nw = 0; }
  // h: array-like of 6 leg-tip offsets starting at index ho; full=false draws only the body (far away flies)
  add(x, y, z, h, ho, col, phase, full) {
    const t = _tmp;
    if (this.nb >= this.max) return;
    t.c.setHex(col);
    t.p.set(x, y, z); t.q.identity(); t.s.set(1, 1, 1); t.m.compose(t.p, t.q, t.s);
    this.body.setMatrixAt(this.nb, t.m); this.body.setColorAt(this.nb, t.c); this.nb++;
    if (!full) return;
    for (let k = 0; k < 2; k++) {
      const dx = h[ho + k * 3], dy = h[ho + k * 3 + 1], dz = h[ho + k * 3 + 2], len = Math.hypot(dx, dy, dz) + 1e-6;
      t.a.set(dx / len, dy / len, dz / len);
      t.p.set(x, y, z); t.q.setFromUnitVectors(t.up, t.a); t.s.set(1, len, 1); t.m.compose(t.p, t.q, t.s);
      this.legs.setMatrixAt(this.nl, t.m); this.legs.setColorAt(this.nl, t.c); this.nl++;
      t.p.set(x + dx, y + dy, z + dz); t.q.identity(); t.s.set(1, 1, 1); t.m.compose(t.p, t.q, t.s);
      this.hands.setMatrixAt(this.nh, t.m); this.hands.setColorAt(this.nh, t.c); this.nh++;
      const fl = 0.012 + 0.06 * Math.abs(Math.sin(phase * 38 + k * 1.3));   // wings flutter for show only
      t.p.set(x + (k ? 0.16 : -0.16), y, z + 0.14); t.s.set(0.15, 0.07, fl); t.m.compose(t.p, t.q.identity(), t.s);
      this.wings.setMatrixAt(this.nw, t.m); this.nw++;
    }
  }
  end() {
    for (const m of [this.body, this.legs, this.hands, this.wings]) { m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true; }
    this.body.count = this.nb; this.legs.count = this.nl; this.hands.count = this.nh; this.wings.count = this.nw;
  }
}
class OrbSet {
  constructor(T, n) {
    this.T = T; this.group = new T.Group(); this.items = [];
    const sg = new T.SphereGeometry(1, 14, 10), bg = new T.CylinderGeometry(0.05, 0.05, 1, 6); bg.translate(0, 0.5, 0); bg.rotateX(Math.PI / 2);   // beam along sim z
    for (let i = 0; i < n; i++) {
      const orb = new T.Mesh(sg, new T.MeshBasicMaterial({ color: 0xffd23f }));
      const beam = new T.Mesh(bg, new T.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.28 }));
      orb.visible = beam.visible = false; this.group.add(orb, beam); this.items.push([orb, beam]);
    }
  }
  set(list, r, H) {
    for (let i = 0; i < this.items.length; i++) {
      const [orb, beam] = this.items[i], o = list[i];
      if (!o) { orb.visible = beam.visible = false; continue; }
      orb.visible = beam.visible = true; orb.position.set(o[0], o[1], o[2]); orb.scale.setScalar(r * (1 + 0.08 * Math.sin(performance.now() / 160 + i)));
      beam.position.set(o[0], o[1], 0); beam.scale.set(1, 1, H);
    }
  }
}

// ---------------------------------------------------------------- the map
function gridTexture(T) {
  const c = document.createElement('canvas'); c.width = c.height = 128; const g = c.getContext('2d');
  g.fillStyle = '#16203f'; g.fillRect(0, 0, 128, 128); g.strokeStyle = '#4a5f9a'; g.lineWidth = 3; g.strokeRect(0, 0, 128, 128);
  const t = new T.CanvasTexture(c); t.wrapS = t.wrapT = T.RepeatWrapping; t.anisotropy = 4; return t;
}
function buildMap(idx) {
  if (X.mapBuilt === idx) return;
  const T = X.T, g = X.mapGroup, M = MAPS[idx];
  while (g.children.length) { const ch = g.children.pop(); if (ch.geometry) ch.geometry.dispose(); }
  const tex = gridTexture(T); tex.repeat.set(M.Lx, M.Ly);
  const floor = new T.Mesh(new T.PlaneGeometry(2 * M.Lx, 2 * M.Ly), new T.MeshLambertMaterial({ map: tex })); g.add(floor);
  const wm = new T.MeshBasicMaterial({ color: 0x6a86ff, transparent: true, opacity: 0.07, side: T.DoubleSide, depthWrite: false });
  for (const [x, y, sx, sy] of [[M.Lx, 0, 0.06, 2 * M.Ly], [-M.Lx, 0, 0.06, 2 * M.Ly], [0, M.Ly, 2 * M.Lx, 0.06], [0, -M.Ly, 2 * M.Lx, 0.06]]) { const w = new T.Mesh(new T.BoxGeometry(sx, sy, M.H), wm); w.position.set(x, y, M.H / 2); g.add(w); }
  const ceil = new T.Mesh(new T.BoxGeometry(2 * M.Lx, 2 * M.Ly, 0.05), new T.MeshBasicMaterial({ color: 0x6a86ff, transparent: true, opacity: 0.05, depthWrite: false })); ceil.position.z = M.H; g.add(ceil);
  const edges = []; const boxEdges = (x0, x1, y0, y1, z0, z1) => {
    const P = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
    for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) edges.push(...P[a], ...P[b]);
  };
  boxEdges(-M.Lx, M.Lx, -M.Ly, M.Ly, 0, M.H);
  if (M.boxes.length) {
    const inst = new T.InstancedMesh(new T.BoxGeometry(1, 1, 1), new T.MeshLambertMaterial({ color: 0x8a8dff, transparent: true, opacity: 0.88 }), M.boxes.length);
    const m = new T.Matrix4(), p = new T.Vector3(), q = new T.Quaternion(), s = new T.Vector3();
    M.boxes.forEach((b, i) => { p.set((b[0] + b[1]) / 2, (b[2] + b[3]) / 2, (b[4] + b[5]) / 2); s.set(b[1] - b[0], b[3] - b[2], b[5] - b[4]); m.compose(p, q, s); inst.setMatrixAt(i, m); boxEdges(b[0], b[1], b[2], b[3], b[4], b[5]); });
    g.add(inst);
  }
  const lg = new T.BufferGeometry(); lg.setAttribute('position', new T.Float32BufferAttribute(edges, 3));
  g.add(new T.LineSegments(lg, new T.LineBasicMaterial({ color: 0xc4ccff, transparent: true, opacity: 0.55 })));
  X.mapBuilt = idx; X.scene.fog.far = Math.max(60, Math.max(M.Lx, M.Ly) * 2.4);
}

// ---------------------------------------------------------------- head / hands in sim coordinates
const sim3 = (v) => [v.x, -v.z, v.y];        // three -> sim
function headSim() { const v = _tmp.v.copy(X.camera.position).applyQuaternion(X.rig.quaternion).add(X.rig.position); return sim3(v); }
function haptic(side, str, ms) {
  try { const H = X.hands[side], src = H && H.ctl.userData.src, gp = src && src.gamepad; if (!gp) return;
    if (gp.hapticActuators && gp.hapticActuators[0]) gp.hapticActuators[0].pulse(str, ms); else if (gp.vibrationActuator) gp.vibrationActuator.playEffect('dual-rumble', { duration: ms, strongMagnitude: str, weakMagnitude: str }); } catch (e) { /* ignore */ }
}
function startPos(M) {
  const e = X.henv;
  let p = [M.long ? -M.Lx + 2 : 0, 0, 1.3];
  if (!e.free(p[0], p[1], p[2], 0.6)) for (let k = 0; k < 200; k++) { const x = (Math.random() * 2 - 1) * (M.Lx - 2), y = (Math.random() * 2 - 1) * (M.Ly - 2); if (e.free(x, y, 1.3, 0.8)) { p = [x, y, 1.3]; break; } }
  return p;
}

// ---------------------------------------------------------------- activities
function setupActivity() {
  const kind = X.kind, M = MAPS[mapIdx];
  buildMap(mapIdx);
  X.henv = new lib.Env(mapIdx); X.henv.tag = true;
  const p = startPos(M); X.place = p; X.vel = [0, 0, 0]; X.hist = []; X.score = 0; X.dio = false; X.simAcc = 0;
  X.rig.rotation.y = M.long ? -Math.PI / 2 : 0; X.world.scale.setScalar(1); X.world.position.set(0, 0, 0); X.marker.visible = false;
  X.vs = X.crowd = null; X.evKey = '';
  if (kind === 'race' || kind === 'tag') { X.vs = new lib.VsEnv({ map: mapIdx, mode: kind, seed: (Math.random() * 1e6) | 0 }); X.vs.setHuman(p, [0, 0, 0]); X.vs.reset((Math.random() * 1e6) | 0); X.brain = bestFetchBrain(mapIdx); }
  else if (kind === 'free') { const q = X.henv.pickSpot(p, 99, 4, false); X.freeOrb = q; }
  else if (kind === 'watch') { X.crowd = new lib.Crowd({ n: 24, map: mapIdx, theta: thetaA || bestFetchBrain(mapIdx), sigma: 0.1, seed: (Math.random() * 1e6) | 0 }); }
  vrToast({ free: 'Swing your arms against surfaces to push off. Grab the yellow orb!', race: 'Race the AI fly to the orb!', tag: 'The AI fly is IT. Run away, then tag it back!', watch: 'These flies are learning live. Press A for a miniature view.', swarm: 'You are in the swarm! Press A for a miniature view.', online: 'Playing online. Press A for a miniature view.' }[kind]);
}
function toggleDio() {
  if (X.kind === 'race' || X.kind === 'tag' || X.kind === 'free') { vrToast('Miniature view is for watching or online play'); return; }
  const M = MAPS[mapIdx];
  X.dio = !X.dio;
  if (X.dio) {
    const S = Math.min(1.5 / (2 * M.Lx), 1.0 / (2 * M.Ly), 0.12);
    X.dioHead = headSim(); X.dioRig = [X.rig.position.clone(), X.rig.rotation.y];
    X.rig.position.set(0, 0, 0); X.rig.rotation.y = 0;
    X.world.scale.setScalar(S); X.world.position.set(0, 0.95, -0.85); X.marker.visible = true; X.marker.scale.setScalar(1);
  } else {
    X.world.scale.setScalar(1); X.world.position.set(0, 0, 0); X.marker.visible = false;
    X.rig.rotation.y = X.dioRig[1]; X.rig.position.copy(X.dioRig[0]); X.rig.updateMatrixWorld(true);
  }
  vrToast(X.dio ? 'Miniature view. Press A to jump back in' : 'Back in the arena');
}
function pulseEvents() {
  const vs = X.vs; if (!vs) return;
  const key = vs.lastEvent + ':' + vs.aiScore + ':' + vs.humanScore;
  if (key !== X.evKey) {
    X.evKey = key;
    if (vs.lastEvent === 'you') { vrToast('You got the orb!'); haptic('left', 0.8, 120); haptic('right', 0.8, 120); }
    else if (vs.lastEvent === 'ai') vrToast('The AI got it');
    else if (vs.lastEvent === 'youtag') { vrToast('You tagged the AI! Now run!'); haptic('left', 0.8, 150); haptic('right', 0.8, 150); }
    else if (vs.lastEvent === 'aitag') { vrToast('The AI tagged you! Chase it!'); haptic('left', 1, 250); haptic('right', 1, 250); }
  }
}

// ---------------------------------------------------------------- per-frame
function readInput(dt) {
  const L = X.latch;
  const pad = (side) => { const H = X.hands[side], src = H && H.ctl.userData.src; return src && src.gamepad; };
  const R = pad('right'), Lp = pad('left');
  if (R) {
    const ax = R.axes[2] || 0;
    if (Math.abs(ax) < 0.4) L.turn = 0;
    else if (!L.turn && !X.dio) {
      L.turn = Math.sign(ax);
      const hp = new X.T.Vector3().copy(X.camera.position), rig = X.rig;
      const hw = hp.clone().applyQuaternion(rig.quaternion).add(rig.position);
      rig.rotation.y -= L.turn * SNAP; rig.updateMatrixWorld(true);
      rig.position.copy(hw.sub(hp.applyQuaternion(rig.quaternion)));
    }
    const a = !!(R.buttons[4] && R.buttons[4].pressed), b = !!(R.buttons[5] && R.buttons[5].pressed);
    if (a && !L.a) onA();
    if (b && !L.b && X.session) X.session.end();
    L.a = a; L.b = b;
  }
  if (Lp) { const x = !!(Lp.buttons[4] && Lp.buttons[4].pressed); if (x && !L.x) toggleDio(); L.x = x; }
}
function onA() {
  if (X.kind === 'free') { X.freeOrb = X.henv.pickSpot(headSim(), 99, 4, false); }
  else if (X.kind === 'race' || X.kind === 'tag') { const p = headSim(); X.vs.setHuman(p, [0, 0, 0]); X.vs.reset((Math.random() * 1e6) | 0); vrToast('New round'); }
  else toggleDio();
}
function locomote(dt) {
  const T = X.T, rig = X.rig, e = X.henv, G = CFG.g;
  const sumMove = _tmp.a.set(0, 0, 0); let nc = 0;
  for (const side of ['left', 'right']) {
    const H = X.hands[side]; if (!H) continue;
    const hl = H.ctl.position;
    const w = _tmp.b.copy(hl).applyQuaternion(rig.quaternion).add(rig.position);
    H.sim = sim3(w);
    const was = H.touch;
    H.touch = e.touchingR(H.sim[0], H.sim[1], H.sim[2], HAND_R);
    if (H.touch) { nc++; if (H.prevOk) { const d = _tmp.v.copy(hl).sub(H.prev).applyQuaternion(rig.quaternion); sumMove.sub(d); } if (!was) haptic(side, 0.35, 25); }
    H.prev.copy(hl); H.prevOk = true;
    H.ctl.userData.ball.material.color.setHex(H.touch ? 0xffd23f : 0xdfe8ff);
  }
  let v = X.vel;
  if (nc > 0) {
    sumMove.multiplyScalar(1 / nc);
    const maxStep = 12 * dt; const l = sumMove.length(); if (l > maxStep) sumMove.multiplyScalar(maxStep / l);
    rig.position.add(sumMove);
    X.hist.push([sumMove.x / dt, -sumMove.z / dt, sumMove.y / dt, dt]); if (X.hist.length > 8) X.hist.shift();
    let sx = 0, sy = 0, sz = 0, st = 0;   // release velocity = average of the last ~0.1 s of pushing
    for (let i = X.hist.length - 1; i >= 0 && st < 0.1; i--) { const h = X.hist[i]; sx += h[0] * h[3]; sy += h[1] * h[3]; sz += h[2] * h[3]; st += h[3]; }
    v[0] = sx / (st || 1); v[1] = sy / (st || 1); v[2] = sz / (st || 1);
  } else {
    X.hist.length = 0;
    v[2] -= G * dt; v[0] *= 0.995; v[1] *= 0.995; v[2] *= 0.995;
    rig.position.x += v[0] * dt; rig.position.z -= v[1] * dt; rig.position.y += v[2] * dt;
  }
  const sp = Math.hypot(v[0], v[1], v[2]); if (sp > VMAX) { v[0] *= VMAX / sp; v[1] *= VMAX / sp; v[2] *= VMAX / sp; }
  // body collision: the head is a small sphere; push the whole play space out of obstacles and keep inside the room
  rig.updateMatrixWorld(true);
  const hp = headSim(); e.p[0] = hp[0]; e.p[1] = hp[1]; e.p[2] = hp[2]; e.v[0] = v[0]; e.v[1] = v[1]; e.v[2] = v[2];
  e.collideBody();
  const lx = e.Lx - 0.1, ly = e.Ly - 0.1;
  if (e.p[2] < 0.1) { e.p[2] = 0.1; if (e.v[2] < 0) e.v[2] = 0; }
  if (e.p[2] > e.H - 0.1) { e.p[2] = e.H - 0.1; if (e.v[2] > 0) e.v[2] = 0; }
  if (Math.abs(e.p[0]) > lx) { e.p[0] = Math.sign(e.p[0]) * lx; e.v[0] = 0; }
  if (Math.abs(e.p[1]) > ly) { e.p[1] = Math.sign(e.p[1]) * ly; e.v[1] = 0; }
  rig.position.x += e.p[0] - hp[0]; rig.position.z -= e.p[1] - hp[1]; rig.position.y += e.p[2] - hp[2];
  v[0] = e.v[0]; v[1] = e.v[1]; v[2] = e.v[2];
  // legs
  const head3 = _tmp.p.copy(X.camera.position).applyQuaternion(rig.quaternion).add(rig.position); head3.y -= 0.12;
  ['left', 'right'].forEach((side, i) => {
    const H = X.hands[side], m = X.legs[i];
    if (!H || X.dio) { m.visible = false; return; }
    const tip = _tmp.b.copy(H.ctl.position).applyQuaternion(rig.quaternion).add(rig.position), d = _tmp.v.copy(tip).sub(head3), len = d.length();
    m.visible = true; m.position.copy(head3); m.quaternion.setFromUnitVectors(_tmp.up, d.multiplyScalar(1 / (len || 1))); m.scale.set(1, len, 1);
  });
}
function stepSims(dt) {
  const hp = X.dio ? null : headSim(), vel = X.vel;
  X.simAcc = Math.min(0.2, X.simAcc + dt);
  const SD = CFG.dt;
  while (X.simAcc >= SD) {
    X.simAcc -= SD;
    if (X.vs) { X.vs.setHuman(hp || X.dioHead, vel); X.vs.step(X.brain); pulseEvents(); }
    else if (X.crowd) X.crowd.step();
    else if (X.kind === 'free' && hp && Math.hypot(hp[0] - X.freeOrb[0], hp[1] - X.freeOrb[1], hp[2] - X.freeOrb[2]) < CFG.orbR) { X.score++; X.freeOrb = X.henv.pickSpot(hp, 99, 4, false); vrToast('Orb! ' + X.score); haptic('left', 0.7, 100); haptic('right', 0.7, 100); }
  }
  if (X.kind === 'swarm') {   // the human is one of the entities of the swarm that runs in the worker
    const now = performance.now();
    if (now - X.sentHuman > 50) {
      X.sentHuman = now; const p = hp || X.dioHead || [0, 0, 1];
      const m = { cmd: 'human', p: [p[0], p[1], p[2]], v: [vel[0], vel[1], vel[2]], on: !X.dio };
      if (swWorker) swWorker.postMessage(m); else if (swLocal) swLocal.setHuman(m.p, m.v, m.on);
    }
  }
}
const COL = { healthy: 0x6ec1ff, it: 0xff6a4a, immune: 0x7affd6, flash: 0xffe27a, gold: 0xffd23f, ai: 0xff9d4a, green: 0x6effb0 };
function drawField(now) {
  const f = X.field, cp = _tmp.p.copy(X.camera.position).applyQuaternion(X.rig.quaternion).add(X.rig.position);
  const cs = sim3(cp), ph = now / 1000;
  f.begin();
  const near = (x, y, z, r2) => (x - cs[0]) ** 2 + (y - cs[1]) ** 2 + (z - cs[2]) ** 2 < r2;
  const orbs = [];
  let H = MAPS[mapIdx].H;
  if (X.kind === 'swarm' && swCurr) {
    const a = swCurr, b = swPrev && swPrev.length === a.length ? swPrev : a, u = Math.max(0, Math.min(1, (now - swT1) / swPeriod)), n = swInfo.n, far = X.dio ? 1e9 : 900;
    for (let i = 0; i < n; i++) {
      const o = 8 + i * 10, x = b[o] + (a[o] - b[o]) * u, y = b[o + 1] + (a[o + 1] - b[o + 1]) * u, z = b[o + 2] + (a[o + 2] - b[o + 2]) * u, fl = a[o + 9];
      const col = fl & 16 ? COL.flash : fl & 4 ? COL.it : fl & 8 ? COL.immune : COL.healthy;
      f.add(x, y, z, a, o + 3, col, ph + i * 0.37, near(x, y, z, far));
    }
    if (a[7] && X.dio) { const o = 8 + n * 10; X.marker.position.set(a[o], a[o + 1], a[o + 2]); X.marker.scale.setScalar(0.6); }
  } else if (X.crowd) {
    const c = X.crowd;
    c.envs.forEach((e, i) => { f.add(e.p[0], e.p[1], e.p[2], e.h, 0, i === 0 ? COL.gold : COL.healthy, ph + i, true); orbs.push(e.orb); });
  } else if (X.vs) {
    const vs = X.vs, a = vs.ai;
    f.add(a.p[0], a.p[1], a.p[2], a.h, 0, vs.mode === 'tag' ? (vs.aiIt ? COL.it : COL.green) : COL.ai, ph, true);
    if (vs.mode === 'race') orbs.push(vs.orb);
  } else if (X.kind === 'online' && MP.on) {
    for (const p of MP.players.values()) {
      if (!p.snaps.length) continue;
      const it = MP.gameMode === 'tag' && MP.it === p.id;
      _tmp.c.setHSL(((p.id * 47) % 360) / 360, 0.8, 0.62);
      f.add(p.e.p[0], p.e.p[1], p.e.p[2], p.e.h, 0, it ? COL.it : _tmp.c.getHex(), ph + p.id, true);
    }
    for (const o of MP.orbs) orbs.push([o[1], o[2], o[3]]);
  } else if (X.kind === 'free') orbs.push(X.freeOrb);
  if (X.kind === 'online' && X.dio) { const hp = X.dioHead; X.marker.position.set(hp[0], hp[1], hp[2]); X.marker.scale.setScalar(0.5); }
  f.end(); X.orbs.set(orbs, X.crowd ? 0.22 : 0.4, H);
}
function drawHud() {
  const g = X.hudCtx, W = 768, Hh = 192;
  let l1 = '', l2 = '';
  if (X.kind === 'free') l1 = `Orbs collected: ${X.score}`;
  else if (X.vs) {
    const v = X.vs;
    l1 = v.mode === 'race' ? `You ${v.humanScore}  -  AI ${v.aiScore}` : (v.aiIt ? 'The AI is IT: run away!' : 'YOU are IT: tag the AI!') + `   you ${v.humanScore} - AI ${v.aiScore}`;
  } else if (X.kind === 'watch') l1 = `Learning live: generation ${$('sGen').textContent}, skill ${$('sSkill').textContent}`;
  else if (X.kind === 'swarm' && swCurr) {
    const b = swCurr, me = b[7] ? (swCurr[8 + swInfo.n * 10 + 9] & 4) : 0;
    l1 = `${swInfo.mode === 'infection' ? 'Infected' : '"It"'} ${b[3]}/${swInfo.n + 1}  -  round ${b[5]}  -  ${b[1].toFixed(0)}s`;
    l2 = me ? (swInfo.mode === 'infection' ? 'You are INFECTED: spread it!' : 'You are IT: tag someone!') : 'You are healthy: stay away from red flies!';
  } else if (X.kind === 'online') l1 = `${MP.room}  -  ${MP.players.size + 1} online  -  your score ${myScore()}` + (MP.gameMode === 'tag' ? `  -  IT: ${nameOf(MP.it)}` : '');
  if (performance.now() < X.msgT) l2 = X.msg;
  if (!l2) l2 = 'Swing arms off surfaces. Right stick: turn. A: ' + (X.kind === 'free' ? 'new orb' : X.kind === 'race' || X.kind === 'tag' ? 'restart' : 'miniature') + '. B: exit';
  g.clearRect(0, 0, W, Hh); g.fillStyle = 'rgba(14,20,42,0.82)'; g.beginPath(); g.roundRect(4, 4, W - 8, Hh - 8, 26); g.fill();
  g.textAlign = 'center'; g.fillStyle = '#ffd23f'; g.font = '600 40px system-ui,sans-serif'; g.fillText(l1.slice(0, 48), W / 2, 76, W - 40);
  g.fillStyle = '#d6dcf2'; g.font = '30px system-ui,sans-serif'; g.fillText(l2.slice(0, 64), W / 2, 140, W - 40);
  X.hudTex.needsUpdate = true;
}
function xrFrame(time) {
  if (!X.on) return;
  const dt = Math.max(0.004, Math.min(0.05, (time - (X.last || time)) / 1000)); X.last = time;
  const now = performance.now();
  if (X.place) {   // first frame: put the head at the start spot
    const p = X.place; X.place = null; X.rig.updateMatrixWorld(true);
    const hl = _tmp.v.copy(X.camera.position).applyQuaternion(X.rig.quaternion);
    X.rig.position.set(p[0] - hl.x, p[2] - hl.y, -p[1] - hl.z);
  }
  readInput(dt);
  if (!X.dio) locomote(dt); else for (const side of ['left', 'right']) { const H = X.hands[side]; if (H) { H.sim = null; H.touch = false; H.prevOk = false; } }
  if (X.kind === 'online') { updateRemotes(now); sendOnlineState(now); }
  if (X.dio) { X.legs[0].visible = X.legs[1].visible = false; }
  stepSims(dt);
  drawField(now);
  if (now - X.hudT > 200) { X.hudT = now; drawHud(); }
  X.renderer.render(X.scene, X.camera);
}

// ---------------------------------------------------------------- enter / exit
async function enterVr() {
  if (!navigator.xr || X.on) return;
  const kind = $('selVr').value;
  try {
    setupThree();
    X.kind = kind;
    if (kind === 'swarm') { saveSlot(); mode = 'extreme'; ensureBigMap(); startTraining(true); }
    else if (kind === 'online') {
      if (!MP.on) { showJoin(); toast('Join a room first (pick a username), then press Enter VR.', 6000); return; }
      mapIdx = MAPS.findIndex((m) => m.online); $('selMap').value = String(mapIdx);
    } else if (kind === 'watch') { if (mode !== 'solo') { saveSlot(); mode = 'solo'; startTraining(true); } }
    updateRows();
    setupActivity();
    const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor'] });
    X.renderer.xr.setReferenceSpaceType('local-floor');
    await X.renderer.xr.setSession(session);
    X.session = session; X.on = true; X.last = 0; X.hudT = 0; X.hands.left = X.hands.right = X.hands.left;
    session.addEventListener('end', () => {
      X.on = false; X.session = null; X.renderer.setAnimationLoop(null); X.dio = false;
      X.world.scale.setScalar(1); X.world.position.set(0, 0, 0);
      for (const k of ['left', 'right']) if (X.hands[k]) { X.hands[k].prevOk = false; X.hands[k].touch = false; }
      if (X.kind === 'swarm') { const m = { cmd: 'human', p: [0, 0, 1], v: [0, 0, 0], on: false }; if (swWorker) swWorker.postMessage(m); else if (swLocal) swLocal.setHuman(m.p, m.v, false); }
      last = performance.now(); updateRows(); toast('Left VR', 2000);
    });
    X.renderer.setAnimationLoop(xrFrame);
  } catch (e) {
    X.on = false; toast('Could not start VR: ' + (e && e.message ? e.message : e), 6000);
    console.error(e);
  }
}
$('bVr').addEventListener('click', enterVr);
