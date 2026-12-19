// Shared simulation + learning code. Runs in the browser main thread, in a Web Worker, and in node (for testing).
function GTAG_LIB() {
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function randn(r) {
    let u = 0;
    while (u === 0) u = r();
    const v = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  const CFG = { dt: 0.05, g: 7.5, reach: 0.8, handSpeed: 8, orbR: 0.9, gain: 1.0, maxSteps: 400, period: 12, bodyR: 0.2, tagR: 0.9 };
  const OBS = 36, ACT = 6, RAY = 4;

  // ---------------------------------------------------------------- maps
  // boxes are [x0, x1, y0, y1, z0, z1]
  const bx = (cx, cy, w, d, h, z0) => [cx - w / 2, cx + w / 2, cy - d / 2, cy + d / 2, z0 || 0, (z0 || 0) + h];

  // big procedural map for extreme tag (seeded, so it is identical on every device)
  function megaBoxes() {
    const r = rng(31337), out = [];
    const clear = (x0, x1, y0, y1) => !out.some((b) => x1 + 2 > b[0] && x0 - 2 < b[1] && y1 + 2 > b[2] && y0 - 2 < b[3]);
    const place = (w, d, h) => {
      for (let k = 0; k < 40; k++) {
        const x = (r() * 2 - 1) * 46, y = (r() * 2 - 1) * 31;
        if (Math.abs(x) < 3 && Math.abs(y) < 3) continue;
        if (clear(x - w / 2, x + w / 2, y - d / 2, y + d / 2)) { out.push(bx(x, y, w, d, h)); return; }
      }
    };
    for (let i = 0; i < 40; i++) place(0.9, 0.9, 8);                         // pillars to the ceiling
    for (let i = 0; i < 28; i++) place(1.5 + r() * 1.5, 1.5 + r() * 1.5, 0.6 + r() * 1.2);   // crates
    for (let i = 0; i < 7; i++) { const l = 8 + r() * 6; if (r() < 0.5) place(l, 0.6, 1.4 + r() * 0.8); else place(0.6, l, 1.4 + r() * 0.8); }   // low walls
    return out;
  }
  const MAPS = [
    { id: 'arena', name: 'Basic Box (open arena)', Lx: 5, Ly: 5, H: 4, long: false, boxes: [] },
    { id: 'corridor', name: 'Long Corridor (crates)', Lx: 14, Ly: 2, H: 3.5, long: true, boxes: [
      bx(-7, 0.9, 1.2, 1.0, 0.6), bx(-3, -0.9, 1.0, 1.2, 0.8), bx(1, 0.8, 1.4, 1.0, 0.7), bx(5, -0.8, 1.0, 1.0, 1.0), bx(9, 0.9, 1.2, 1.2, 0.7), bx(12, -0.7, 1.0, 1.0, 0.6),
    ] },
    { id: 'pillars', name: 'Pillar Run', Lx: 14, Ly: 3.5, H: 4, long: true, boxes: [
      bx(-6, 1.6, 0.8, 0.8, 4), bx(-2.5, -1.2, 0.8, 0.8, 4), bx(1, 1.8, 0.8, 0.8, 4),
      bx(4.5, -1.8, 0.8, 0.8, 4), bx(8, 0.8, 0.8, 0.8, 4), bx(11, -1.2, 0.8, 0.8, 4),
    ] },
    { id: 'hurdles', name: 'Hurdle Run', Lx: 14, Ly: 2.5, H: 4, long: true, boxes: [
      bx(-8, 0, 0.5, 5, 1.0), bx(-3, 0, 0.5, 5, 1.4), bx(2, 0, 0.5, 5, 1.2), bx(7, 0, 0.5, 5, 1.7), bx(11.5, 0, 0.5, 5, 1.3),
    ] },
    { id: 'multiplayer', name: 'Multiplayer (online, big map)', Lx: 30, Ly: 20, H: 6, long: false, local: true, online: true, boxes: [
      bx(-18, -10, 0.9, 0.9, 6), bx(-12, 8, 0.9, 0.9, 6), bx(-6, -4, 0.9, 0.9, 6), bx(0, 12, 0.9, 0.9, 6), bx(8, -12, 0.9, 0.9, 6),
      bx(14, 6, 0.9, 0.9, 6), bx(20, -8, 0.9, 0.9, 6), bx(24, 14, 0.9, 0.9, 6), bx(-24, 10, 0.9, 0.9, 6),
      bx(-20, 2, 2, 2, 1), bx(-8, -14, 2.5, 1.5, 1.2), bx(5, 2, 2, 2, 1.5), bx(12, -3, 3, 1.2, 0.8), bx(18, 10, 2, 2, 1), bx(-3, -9, 1.5, 1.5, 0.7),
      bx(-14, -2, 0.6, 7, 1.6), bx(10, 8, 6, 0.6, 1.8), bx(22, -14, 0.6, 8, 1.4),
      bx(-2, 4, 5, 5, 0.8),
    ] },
  ];
  MAPS.push({ id: 'mega', name: 'Mega Arena (extreme tag)', Lx: 50, Ly: 35, H: 8, long: false, local: true, online: false, boxes: megaBoxes() });

  // ---------------------------------------------------------------- environment
  // A legged creature with two front legs. No thrust: a leg touching floor / wall / obstacle stays fixed
  // in the world, so moving it relative to the body moves the body the other way.
  class Env {
    constructor(mapIdx) {
      this.p = new Float64Array(3);
      this.v = new Float64Array(3);
      this.h = new Float64Array(6);   // leg-tip offsets relative to body
      this.nh = new Float64Array(6);
      this.dl = new Float64Array(6);
      this.orb = new Float64Array(3);
      this.c = [false, false];
      this.obs = new Float64Array(OBS);
      this.grabbed = false;
      this.tag = false;               // tag mode: another fly is the target, TagEnv drives targets/obs
      this.opv = new Float64Array(3); // opponent velocity (tag mode)
      this.spawnMax = 99;
      this.setMap(mapIdx || 0);
      this.reset(1);
    }
    setMap(i) {
      this.mapIdx = i;
      const M = MAPS[i];
      this.map = M; this.Lx = M.Lx; this.Ly = M.Ly; this.H = M.H; this.boxes = M.boxes;
    }
    free(x, y, z, m) {
      for (const b of this.boxes) {
        if (x > b[0] - m && x < b[1] + m && y > b[2] - m && y < b[3] + m && z > b[4] - m && z < b[5] + m) return false;
      }
      return true;
    }
    // pick a free spot relative to point p; cap limits the distance (curriculum), minD enforces a minimum distance
    pickSpot(p, cap, minD, zfloor) {
      const r = this.r, m = 0.8, Lx = this.Lx, Ly = this.Ly, H = this.H;
      let x = 0, y = 0, z = 1;
      for (let tries = 0; tries < 60; tries++) {
        if (this.map.local) {
          const ang = r() * 6.2832, dd = 3 + r() * 5;
          x = Math.max(-Lx + m, Math.min(Lx - m, p[0] + Math.cos(ang) * dd)); y = Math.max(-Ly + m, Math.min(Ly - m, p[1] + Math.sin(ang) * dd)); z = 0.6 + r() * (Math.min(H, 4) - 1.1);
        } else if (!this.map.long) {
          x = -Lx + m + r() * (2 * Lx - 2 * m); y = -Ly + m + r() * (2 * Ly - 2 * m); z = 0.6 + r() * (H - 1.1);
        } else {
          const dir = p[0] + 7 > Lx - 1 ? -1 : (p[0] - 7 < -Lx + 1 ? 1 : (r() < 0.5 ? -1 : 1));
          x = Math.max(-Lx + 1, Math.min(Lx - 1, p[0] + dir * (3 + r() * 4)));
          y = -Ly + m + r() * (2 * Ly - 2 * m); z = 0.6 + r() * (H - 1.2);
        }
        if (zfloor) z = 0.3;
        if (cap < 20) {
          const dx = x - p[0], dy = y - p[1], dz = z - p[2];
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d > cap) { const s = cap / d; x = p[0] + dx * s; y = p[1] + dy * s; z = zfloor ? 0.3 : Math.max(0.6, Math.min(H - 0.5, p[2] + dz * s)); }
        }
        const dd = Math.hypot(x - p[0], y - p[1], z - p[2]);
        if (this.free(x, y, z, 0.7) && dd >= (minD || 0)) break;
      }
      return [x, y, z];
    }
    spawnOrb() {
      const q = this.pickSpot(this.p, this.spawnMax, 0, false);
      this.orb[0] = q[0]; this.orb[1] = q[1]; this.orb[2] = q[2];
    }
    reset(seed) {
      this.r = rng(seed);
      const r = this.r;
      if (this.map.long) { this.p[0] = -this.Lx + 1.5 + r() * 1.5; this.p[1] = (r() * 2 - 1) * (this.Ly - 1); }
      else if (this.map.local) {
        for (let k = 0; k < 60; k++) {
          this.p[0] = (r() * 2 - 1) * (this.Lx - 2); this.p[1] = (r() * 2 - 1) * (this.Ly - 2);
          if (this.free(this.p[0], this.p[1], 0.3, 0.7)) break;
        }
      }
      else { this.p[0] = -2 + r() * 4; this.p[1] = -2 + r() * 4; }
      this.p[2] = 0.25;
      this.v.fill(0);
      this.h.set([0.25, 0.2, -0.2, -0.25, 0.2, -0.2]);
      if (!this.tag) this.spawnOrb();
      this.t = 0; this.orbs = 0; this.grabbed = false;
      this.prevD = this.dist();
      this.updateContacts();
      this.writeObs();
      return this.obs;
    }
    dist() {
      const dx = this.orb[0] - this.p[0], dy = this.orb[1] - this.p[1], dz = this.orb[2] - this.p[2];
      return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    touching(x, y, z) {
      if (z <= 0 || z >= this.H || Math.abs(x) >= this.Lx || Math.abs(y) >= this.Ly) return true;
      const B = this.boxes;
      for (let i = 0; i < B.length; i++) {
        const b = B[i];
        if (x >= b[0] && x <= b[1] && y >= b[2] && y <= b[3] && z >= b[4] && z <= b[5]) return true;
      }
      return false;
    }
    // is a sphere of radius r around (x,y,z) touching floor / ceiling / wall / obstacle? (VR hands)
    touchingR(x, y, z, r) {
      if (z <= r || z >= this.H - r || Math.abs(x) >= this.Lx - r || Math.abs(y) >= this.Ly - r) return true;
      const B = this.boxes;
      for (let i = 0; i < B.length; i++) {
        const b = B[i];
        if (x >= b[0] - r && x <= b[1] + r && y >= b[2] - r && y <= b[3] + r && z >= b[4] - r && z <= b[5] + r) return true;
      }
      return false;
    }
    updateContacts() {
      for (let k = 0; k < 2; k++) {
        this.c[k] = this.touching(this.p[0] + this.h[k * 3], this.p[1] + this.h[k * 3 + 1], this.p[2] + this.h[k * 3 + 2]);
      }
    }
    // distance from the body to the nearest wall / floor / obstacle along a direction (capped at RAY metres)
    ray(dx, dy, dz) {
      const o = this.p;
      let best = RAY;
      // enclosure (we are inside it)
      const lim = [[-this.Lx, this.Lx], [-this.Ly, this.Ly], [0, this.H]], d = [dx, dy, dz];
      for (let a = 0; a < 3; a++) {
        if (d[a] > 1e-9) best = Math.min(best, (lim[a][1] - o[a]) / d[a]);
        else if (d[a] < -1e-9) best = Math.min(best, (lim[a][0] - o[a]) / d[a]);
      }
      const B = this.boxes;
      for (let i = 0; i < B.length; i++) {
        const b = B[i];
        let tmin = 0, tmax = best, ok = true;
        for (let a = 0; a < 3 && ok; a++) {
          const lo = b[a * 2], hi = b[a * 2 + 1];
          if (Math.abs(d[a]) < 1e-9) { if (o[a] < lo || o[a] > hi) ok = false; }
          else {
            let t1 = (lo - o[a]) / d[a], t2 = (hi - o[a]) / d[a];
            if (t1 > t2) { const s = t1; t1 = t2; t2 = s; }
            if (t1 > tmin) tmin = t1;
            if (t2 < tmax) tmax = t2;
            if (tmin > tmax) ok = false;
          }
        }
        if (ok && tmin < best) best = tmin;
      }
      return Math.max(0, best) / RAY;
    }
    writeObs() {
      const o = this.obs, p = this.p, h = this.h;
      o[0] = this.v[0] / 5; o[1] = this.v[1] / 5; o[2] = this.v[2] / 5;
      const tx = this.orb[0] - p[0], ty = this.orb[1] - p[1], tz = this.orb[2] - p[2];
      o[3] = tx / 5; o[4] = ty / 5; o[5] = tz / 5;
      o[6] = this.dist() / 5;
      for (let i = 0; i < 6; i++) o[7 + i] = h[i] / CFG.reach;
      o[13] = this.c[0] ? 1 : 0; o[14] = this.c[1] ? 1 : 0;
      o[15] = p[2] / this.H; o[16] = p[0] / this.Lx; o[17] = p[1] / this.Ly;
      const ph = (2 * Math.PI * this.t) / CFG.period;   // gentle internal "clock" so a rhythmic stroke is easy to discover
      const sn = Math.sin(ph), cs = Math.cos(ph);
      o[18] = sn; o[19] = cs;
      // aim direction: horizontal bearing to the orb plus a lift, times the internal clock
      let ux = tx, uy = ty;
      const hn = Math.sqrt(ux * ux + uy * uy) + 1e-9;
      ux /= hn; uy /= hn;
      let uz = Math.max(tz / hn * 0.2, 0) + 0.6;
      const un = Math.sqrt(ux * ux + uy * uy + uz * uz);
      ux /= un; uy /= un; uz /= un;
      o[20] = ux * cs; o[21] = uy * cs; o[22] = uz * cs;
      o[23] = ux * sn; o[24] = uy * sn; o[25] = uz * sn;
      // simple "whiskers": distance to the nearest obstacle in 6 axis directions and toward the orb
      o[26] = this.ray(1, 0, 0); o[27] = this.ray(-1, 0, 0);
      o[28] = this.ray(0, 1, 0); o[29] = this.ray(0, -1, 0);
      o[30] = this.ray(0, 0, 1); o[31] = this.ray(0, 0, -1);
      const bh = Math.sqrt(tx * tx + ty * ty) + 1e-9;
      o[32] = this.ray(tx / bh, ty / bh, 0);
      o[33] = this.opv[0] / 5; o[34] = this.opv[1] / 5; o[35] = this.opv[2] / 5;
    }
    collideBody() {
      const p = this.p, v = this.v, R = CFG.bodyR, B = this.boxes;
      for (let i = 0; i < B.length; i++) {
        const b = B[i];
        const cx = Math.max(b[0], Math.min(b[1], p[0])), cy = Math.max(b[2], Math.min(b[3], p[1])), cz = Math.max(b[4], Math.min(b[5], p[2]));
        let nx = p[0] - cx, ny = p[1] - cy, nz = p[2] - cz;
        const d2 = nx * nx + ny * ny + nz * nz;
        if (d2 >= R * R) continue;
        if (d2 > 1e-12) {
          const d = Math.sqrt(d2); nx /= d; ny /= d; nz /= d;
          const push = R - d;
          p[0] += nx * push; p[1] += ny * push; p[2] += nz * push;
        } else {
          // centre inside the box: leave through the nearest face
          const opts = [[p[0] - b[0], -1, 0, 0], [b[1] - p[0], 1, 0, 0], [p[1] - b[2], 0, -1, 0], [b[3] - p[1], 0, 1, 0], [p[2] - b[4], 0, 0, -1], [b[5] - p[2], 0, 0, 1]];
          let m = opts[0];
          for (const q of opts) if (q[0] < m[0]) m = q;
          nx = m[1]; ny = m[2]; nz = m[3];
          const push = m[0] + R;
          p[0] += nx * push; p[1] += ny * push; p[2] += nz * push;
        }
        const vn = v[0] * nx + v[1] * ny + v[2] * nz;
        if (vn < 0) { v[0] -= vn * nx; v[1] -= vn * ny; v[2] -= vn * nz; }
      }
    }
    step(a) {
      const { dt, reach, handSpeed } = CFG;
      const p = this.p, v = this.v, h = this.h, nh = this.nh, dl = this.dl, H = this.H;
      this.grabbed = false;
      for (let k = 0; k < 2; k++) {
        let x = h[k * 3] + Math.max(-1, Math.min(1, a[k * 3])) * handSpeed * dt;
        let y = h[k * 3 + 1] + Math.max(-1, Math.min(1, a[k * 3 + 1])) * handSpeed * dt;
        let z = h[k * 3 + 2] + Math.max(-1, Math.min(1, a[k * 3 + 2])) * handSpeed * dt;
        const n = Math.sqrt(x * x + y * y + z * z);
        if (n > reach) { const s = reach / n; x *= s; y *= s; z *= s; }
        nh[k * 3] = x; nh[k * 3 + 1] = y; nh[k * 3 + 2] = z;
        dl[k * 3] = x - h[k * 3]; dl[k * 3 + 1] = y - h[k * 3 + 1]; dl[k * 3 + 2] = z - h[k * 3 + 2];
      }
      let nc = 0, dx = 0, dy = 0, dz = 0;
      for (let k = 0; k < 2; k++) {
        if (this.touching(p[0] + nh[k * 3], p[1] + nh[k * 3 + 1], p[2] + nh[k * 3 + 2])) {
          nc++; dx -= dl[k * 3]; dy -= dl[k * 3 + 1]; dz -= dl[k * 3 + 2];
        }
      }
      if (nc > 0) {
        const G = CFG.gain / nc;
        dx *= G; dy *= G; dz *= G;
        v[0] = Math.max(-9, Math.min(9, dx / dt));
        v[1] = Math.max(-9, Math.min(9, dy / dt));
        v[2] = Math.max(-9, Math.min(9, dz / dt));
      } else {
        v[0] *= 0.995; v[1] *= 0.995; v[2] *= 0.995;
        v[2] -= CFG.g * dt;
        dx = v[0] * dt; dy = v[1] * dt; dz = v[2] * dt;
      }
      for (let i = 0; i < 6; i++) h[i] = nh[i];
      p[0] += dx; p[1] += dy; p[2] += dz;
      this.collideBody();
      if (p[2] < 0.1) { p[2] = 0.1; if (v[2] < 0) v[2] = 0; }
      if (p[2] > H - 0.1) { p[2] = H - 0.1; if (v[2] > 0) v[2] = 0; }
      const limx = this.Lx - 0.1, limy = this.Ly - 0.1;
      if (Math.abs(p[0]) > limx) { p[0] = Math.sign(p[0]) * limx; v[0] = 0; }
      if (Math.abs(p[1]) > limy) { p[1] = Math.sign(p[1]) * limy; v[1] = 0; }
      let d = this.dist();
      let reward = 2 * (this.prevD - d) - 0.005;
      if (!this.tag && d < CFG.orbR) {
        reward += 10; this.orbs++; this.grabbed = true;
        this.lastOrb = [this.orb[0], this.orb[1], this.orb[2]];
        this.spawnOrb();
        d = this.dist();
      }
      this.prevD = d;
      this.t++;
      this.updateContacts();
      if (!this.tag) this.writeObs();
      return reward;
    }
  }

  // ---------------------------------------------------------------- policy (tiny MLP)
  class Net {
    constructor(sizes) {
      this.sizes = sizes;
      let n = 0;
      for (let i = 0; i < sizes.length - 1; i++) n += sizes[i] * sizes[i + 1] + sizes[i + 1];
      this.n = n;
      this.bufs = sizes.map((s) => new Float64Array(s));
    }
    init(r) {
      const th = new Float64Array(this.n);
      let o = 0;
      for (let l = 0; l < this.sizes.length - 1; l++) {
        const fi = this.sizes[l], fo = this.sizes[l + 1], s = 1 / Math.sqrt(fi);
        for (let i = 0; i < fi * fo; i++) th[o + i] = randn(r) * s;
        o += fi * fo + fo;
      }
      return th;
    }
    forward(th, x, out) {
      let cur = x, o = 0;
      for (let l = 0; l < this.sizes.length - 1; l++) {
        const fi = this.sizes[l], fo = this.sizes[l + 1];
        const dst = l === this.sizes.length - 2 ? out : this.bufs[l + 1];
        for (let j = 0; j < fo; j++) {
          let s = th[o + fi * fo + j];
          const base = o + j * fi;
          for (let i = 0; i < fi; i++) s += th[base + i] * cur[i];
          dst[j] = Math.tanh(s);
        }
        o += fi * fo + fo;
        cur = dst;
      }
      return out;
    }
  }

  function rollout(env, net, th, seed) {
    env.reset(seed);
    const act = new Float64Array(ACT);
    let tot = 0;
    for (let t = 0; t < CFG.maxSteps; t++) {
      net.forward(th, env.obs, act);
      tot += env.step(act);
    }
    return { fit: tot, orbs: env.orbs };
  }

  // ---------------------------------------------------------------- learner: evolution strategy (OpenAI-ES + Adam)
  class Trainer {
    constructor(opts) {
      opts = opts || {};
      this.pop = opts.pop || 64;          // must be even (antithetic pairs)
      this.sigma = opts.sigma || 0.1;
      this.lr = opts.lr || 0.03;
      this.episodes = opts.episodes || 3;
      this.net = new Net([OBS, 16, ACT]);
      this.env = new Env(opts.map || 0);
      this.r = rng(opts.seed || 12345);
      this.theta = this.net.init(this.r);
      if (opts.theta0 && opts.theta0.length === this.net.n) this.theta = Float64Array.from(opts.theta0);
      this.m = new Float64Array(this.net.n);
      this.v = new Float64Array(this.net.n);
      this.gen = 0;
      this.steps = 0;
      this.level = opts.level0 || 2.5;       // curriculum: how far away orbs may spawn (metres)
      this.levelUp = opts.levelUp || 1.5;    // orbs/episode needed before the orbs spawn farther away
      this.full = 99;
    }
    // what a completely random flailing fly scores on this map (for the chart's reference line)
    randomBaseline(n) {
      n = n || 24;
      const r = rng(4242), a = new Float64Array(ACT), env = this.env;
      env.spawnMax = this.full;
      let tot = 0;
      for (let s = 0; s < n; s++) {
        env.reset(500000 + s);
        for (let t = 0; t < CFG.maxSteps; t++) { for (let i = 0; i < ACT; i++) a[i] = r() * 2 - 1; env.step(a); }
        tot += env.orbs;
      }
      return tot / n;
    }
    evalPolicy(th, seeds, cap) {
      this.env.spawnMax = cap === undefined ? this.level : cap;
      let f = 0, o = 0;
      for (const s of seeds) { const r = rollout(this.env, this.net, th, s); f += r.fit; o += r.orbs; }
      this.steps += seeds.length * CFG.maxSteps;
      return { fit: f / seeds.length, orbs: o / seeds.length };
    }
    step() {
      const n = this.net.n, half = this.pop / 2;
      this.gen++;
      const seeds = [];
      for (let i = 0; i < this.episodes; i++) seeds.push(this.gen * 101 + i * 7 + 1);
      const eps = [], fp = new Float64Array(half), fm = new Float64Array(half);
      const cand = new Float64Array(n);
      for (let i = 0; i < half; i++) {
        const e = new Float64Array(n);
        for (let j = 0; j < n; j++) e[j] = randn(this.r);
        eps.push(e);
        for (let j = 0; j < n; j++) cand[j] = this.theta[j] + this.sigma * e[j];
        fp[i] = this.evalPolicy(cand, seeds).fit;
        for (let j = 0; j < n; j++) cand[j] = this.theta[j] - this.sigma * e[j];
        fm[i] = this.evalPolicy(cand, seeds).fit;
      }
      // centered rank transform over all returns
      const all = [];
      for (let i = 0; i < half; i++) { all.push([fp[i], i, 1]); all.push([fm[i], i, -1]); }
      all.sort((a, b) => a[0] - b[0]);
      const wp = new Float64Array(half), wm = new Float64Array(half);
      all.forEach((x, rank) => {
        const val = rank / (all.length - 1) - 0.5;
        if (x[2] === 1) wp[x[1]] = val; else wm[x[1]] = val;
      });
      const g = new Float64Array(n);
      for (let i = 0; i < half; i++) {
        const c = wp[i] - wm[i], e = eps[i];
        for (let j = 0; j < n; j++) g[j] += c * e[j];
      }
      const b1 = 0.9, b2 = 0.999, t = this.gen;
      for (let j = 0; j < n; j++) {
        const gj = g[j] / (this.pop * this.sigma) - 0.002 * this.theta[j];
        this.m[j] = b1 * this.m[j] + (1 - b1) * gj;
        this.v[j] = b2 * this.v[j] + (1 - b2) * gj * gj;
        const mh = this.m[j] / (1 - Math.pow(b1, t)), vh = this.v[j] / (1 - Math.pow(b2, t));
        this.theta[j] += this.lr * mh / (Math.sqrt(vh) + 1e-8);
      }
      const hs = [900001, 900002, 900003, 900004, 900005, 900006];
      const ev = this.evalPolicy(this.theta, hs);
      const evFull = this.level >= 9 ? ev : this.evalPolicy(this.theta, hs, this.full);
      if (ev.orbs >= this.levelUp && this.level < 9) this.level = Math.min(9, this.level + 0.5);
      let best = -Infinity;
      for (let i = 0; i < half; i++) best = Math.max(best, fp[i], fm[i]);
      return { gen: this.gen, steps: this.steps, fit: ev.fit, orbs: ev.orbs, orbsFull: evFull.orbs, level: this.level, best, theta: Float32Array.from(this.theta) };
    }
  }

  // ---------------------------------------------------------------- tag mode: two flies, A = tagger, B = runner
  class TagEnv {
    constructor(mapIdx) {
      this.A = new Env(mapIdx); this.B = new Env(mapIdx);
      this.A.tag = true; this.B.tag = true;
      this.spawnMax = 99;
      this.reset(1);
    }
    setMap(i) { this.A.setMap(i); this.B.setMap(i); }
    get map() { return this.A.map; }
    gap() { const a = this.A.p, b = this.B.p; return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
    link() {
      this.A.orb.set(this.B.p); this.B.orb.set(this.A.p);
      this.A.opv.set(this.B.v); this.B.opv.set(this.A.v);
      this.A.writeObs(); this.B.writeObs();
    }
    resetRunnerBody(q) {
      const B = this.B;
      B.p[0] = q[0]; B.p[1] = q[1]; B.p[2] = q[2];
      B.v.fill(0); B.h.set([0.25, 0.2, -0.2, -0.25, 0.2, -0.2]);
    }
    reset(seed) {
      const A = this.A, B = this.B;
      A.spawnMax = B.spawnMax = this.spawnMax;
      A.reset(seed); B.reset(seed + 13);
      const r = A.r;
      if (A.map.long) { B.p[0] = A.Lx - 1.5 - r() * 1.5; B.p[1] = (r() * 2 - 1) * (A.Ly - 1); }
      else { B.p[0] = A.p[0] > 0 ? -3.5 - r() : 3.5 + r(); B.p[1] = (r() * 2 - 1) * 3; }
      if (this.spawnMax < 20) {
        const q = A.pickSpot(A.p, this.spawnMax, 2, true); this.resetRunnerBody(q);
      }
      this.t = 0; this.tags = 0; this.gapSum = 0; this.tagged = false;
      this.link();
      this.prevGap = this.gap();
    }
    step(aA, aB) {
      const A = this.A, B = this.B;
      A.step(aA); B.step(aB);
      let g = this.gap();
      let rA = 2 * (this.prevGap - g) - 0.005;
      this.tagged = false;
      if (g < CFG.tagR) {
        rA += 10; this.tags++; this.tagged = true;
        this.lastTag = [B.p[0], B.p[1], B.p[2]];
        A.spawnMax = this.spawnMax;
        this.resetRunnerBody(A.pickSpot(A.p, this.spawnMax, 3, true));
        g = this.gap();
      }
      this.prevGap = g; this.gapSum += g; this.t++;
      this.link();
      return rA;   // runner's reward is -rA (zero-sum)
    }
  }

  class ES {
    constructor(n, opts, theta0, r) {
      this.n = n; this.pop = opts.pop || 48; this.sigma = opts.sigma || 0.1; this.lr = opts.lr || 0.03; this.r = r;
      this.theta = Float64Array.from(theta0);
      this.m = new Float64Array(n); this.v = new Float64Array(n); this.t = 0;
    }
    step(fitFn) {
      const n = this.n, half = this.pop / 2;
      this.t++;
      const eps = [], fp = new Float64Array(half), fm = new Float64Array(half), cand = new Float64Array(n);
      for (let i = 0; i < half; i++) {
        const e = new Float64Array(n);
        for (let j = 0; j < n; j++) e[j] = randn(this.r);
        eps.push(e);
        for (let j = 0; j < n; j++) cand[j] = this.theta[j] + this.sigma * e[j];
        fp[i] = fitFn(cand);
        for (let j = 0; j < n; j++) cand[j] = this.theta[j] - this.sigma * e[j];
        fm[i] = fitFn(cand);
      }
      const all = [];
      for (let i = 0; i < half; i++) { all.push([fp[i], i, 1]); all.push([fm[i], i, -1]); }
      all.sort((a, b) => a[0] - b[0]);
      const wp = new Float64Array(half), wm = new Float64Array(half);
      all.forEach((x, rank) => { const val = rank / (all.length - 1) - 0.5; if (x[2] === 1) wp[x[1]] = val; else wm[x[1]] = val; });
      const g = new Float64Array(n);
      for (let i = 0; i < half; i++) { const c = wp[i] - wm[i], e = eps[i]; for (let j = 0; j < n; j++) g[j] += c * e[j]; }
      const b1 = 0.9, b2 = 0.999, t = this.t;
      for (let j = 0; j < n; j++) {
        const gj = g[j] / (this.pop * this.sigma) - 0.002 * this.theta[j];
        this.m[j] = b1 * this.m[j] + (1 - b1) * gj;
        this.v[j] = b2 * this.v[j] + (1 - b2) * gj * gj;
        this.theta[j] += this.lr * (this.m[j] / (1 - Math.pow(b1, t))) / (Math.sqrt(this.v[j] / (1 - Math.pow(b2, t))) + 1e-8);
      }
    }
  }

  // Co-evolution: the tagger and the runner are two separate brains that take turns improving against each other.
  class TagTrainer {
    constructor(opts) {
      opts = opts || {};
      this.net = new Net([OBS, 16, ACT]);
      this.env = new TagEnv(opts.map || 0);
      this.r = rng(opts.seed || 999);
      const n = this.net.n;
      const a0 = opts.thetaA0 && opts.thetaA0.length === n ? opts.thetaA0 : this.net.init(this.r);
      const b0 = opts.thetaB0 && opts.thetaB0.length === n ? opts.thetaB0 : this.net.init(this.r);
      this.esA = new ES(n, { pop: opts.pop || 48 }, a0, this.r);
      this.esB = new ES(n, { pop: opts.pop || 48 }, b0, this.r);
      this.episodes = opts.episodes || 2;
      this.gen = 0; this.steps = 0;
      this.level = opts.level0 || 2.5; this.levelUp = opts.levelUp || 1.5;
      this.aA = new Float64Array(ACT); this.aB = new Float64Array(ACT);
    }
    get theta() { return this.esA.theta; }
    get thetaB() { return this.esB.theta; }
    play(thA, thB, seed) {
      const env = this.env; env.reset(seed);
      let tot = 0;
      for (let t = 0; t < CFG.maxSteps; t++) {
        this.net.forward(thA, env.A.obs, this.aA);
        this.net.forward(thB, env.B.obs, this.aB);
        tot += env.step(this.aA, this.aB);
      }
      this.steps += CFG.maxSteps;
      return { fit: tot, tags: env.tags, gap: env.gapSum / CFG.maxSteps };
    }
    avg(thA, thB, seeds, cap) {
      this.env.spawnMax = cap;
      let f = 0, k = 0, g = 0;
      for (const s of seeds) { const r = this.play(thA, thB, s); f += r.fit; k += r.tags; g += r.gap; }
      return { fit: f / seeds.length, tags: k / seeds.length, gap: g / seeds.length };
    }
    randomBaseline(n) {
      n = n || 12;
      const r = rng(77), env = this.env, a = new Float64Array(ACT), b = new Float64Array(ACT);
      env.spawnMax = 99;
      let k = 0;
      for (let s = 0; s < n; s++) {
        env.reset(600000 + s);
        for (let t = 0; t < CFG.maxSteps; t++) { for (let i = 0; i < ACT; i++) { a[i] = r() * 2 - 1; b[i] = r() * 2 - 1; } env.step(a, b); }
        k += env.tags;
      }
      return k / n;
    }
    step() {
      this.gen++;
      const seeds = [];
      for (let i = 0; i < this.episodes; i++) seeds.push(this.gen * 53 + i * 11 + 3);
      const warm = this.level < 9;
      const trainA = warm || this.gen % 2 === 1;
      const lvl = this.level;
      if (trainA) this.esA.step((c) => this.avg(c, this.esB.theta, seeds, lvl).fit);
      else this.esB.step((c) => -this.avg(this.esA.theta, c, seeds, lvl).fit);
      const hs = [800001, 800002, 800003, 800004, 800005, 800006];
      const ev = this.avg(this.esA.theta, this.esB.theta, hs, lvl);
      const evFull = lvl >= 9 ? ev : this.avg(this.esA.theta, this.esB.theta, hs, 99);
      if (ev.tags >= this.levelUp && this.level < 9) this.level = Math.min(9, this.level + 0.5);
      return { gen: this.gen, steps: this.steps, orbsFull: evFull.tags, tags: evFull.tags, gap: evFull.gap, level: this.level, who: trainA ? 'tagger' : 'runner',
        theta: Float32Array.from(this.esA.theta), thetaB: Float32Array.from(this.esB.theta) };
    }
  }


  // Where should a runner head to get away from a threat? Picks the best of five candidate points 8 m away.
  function fleePoint(env, px, py, pz, tx, ty, tz, out) {
    let ax = px - tx, ay = py - ty;
    const an = Math.hypot(ax, ay) + 1e-6;
    ax /= an; ay /= an;
    const base = Math.atan2(ay, ax);
    let best = -1e9;
    const z = Math.max(0.8, Math.min(env.H - 0.8, pz));
    for (let k = -2; k <= 2; k++) {
      const a = base + k * 0.785;
      const x = px + Math.cos(a) * 8, y = py + Math.sin(a) * 8;
      const cx = Math.max(-env.Lx + 1.5, Math.min(env.Lx - 1.5, x)), cy = Math.max(-env.Ly + 1.5, Math.min(env.Ly - 1.5, y));
      let pen = Math.hypot(cx - x, cy - y);
      if (!env.free(cx, cy, z, 0.8)) pen += 4;
      const sc = Math.hypot(cx - tx, cy - ty, z - tz) - pen * 3 - Math.abs(k) * 0.8;
      if (sc > best) { best = sc; out[0] = cx; out[1] = cy; out[2] = z; }
    }
  }

  // ---------------------------------------------------------------- extreme tag: hundreds of AI flies
  // mode 'infection': infected flies stay infected and spread it. mode 'tag': touching swaps who is "it".
  // Taggers aim at the nearest runner; runners aim at a point away from the nearest tagger (or wander when it is far).
  // One extra "entity" (index n) is a human player (VR) whose position is fed in from outside.
  const SW_HDR = 8, SW_W = 10;
  class Swarm {
    constructor(o) {
      o = o || {};
      this.net = new Net([OBS, 16, ACT]);
      this.mapIdx = o.map === undefined ? MAPS.findIndex((m) => m.id === 'mega') : o.map;
      this.n = o.n || 500;
      this.mode = o.mode === 'tag' ? 'tag' : 'infection';
      this.nIt = o.nIt || (this.mode === 'tag' ? Math.max(3, Math.round(this.n * 0.03)) : 3);
      this.thetaT = Float64Array.from(o.thetaT);
      this.thetaR = Float64Array.from(o.thetaR || o.thetaT);
      this.seed = o.seed || 1;
      this.r = rng(this.seed);
      this.envs = [];
      for (let i = 0; i < this.n; i++) { const e = new Env(this.mapIdx); e.tag = true; this.envs.push(e); }
      const N = this.n + 1;
      this.it = new Uint8Array(N); this.grace = new Float64Array(N); this.immune = new Float64Array(N); this.flash = new Float64Array(N);
      this.px = new Float64Array(N); this.py = new Float64Array(N); this.pz = new Float64Array(N);
      this.vx = new Float64Array(N); this.vy = new Float64Array(N); this.vz = new Float64Array(N);
      this.wx = new Float64Array(N); this.wy = new Float64Array(N); this.wz = new Float64Array(N); this.wt = new Float64Array(N);
      this.sx = new Float64Array(N); this.sy = new Float64Array(N); this.sz = new Float64Array(N); this.sT = new Float64Array(N); this.kick = new Float64Array(N);
      this.human = { on: false };
      this.act = new Float64Array(ACT); this.tmp = [0, 0, 0];
      this.helper = this.envs[0];
      this.round = 0; this.tags = 0; this.t = 0; this.status = 0; this.statusT = 0;
      this.maxRound = this.mode === 'infection' ? 180 : 120;
      this.newRound();
    }
    setHuman(p, v, on) {
      const n = this.n;
      this.human.on = !!on;
      this.px[n] = p[0]; this.py[n] = p[1]; this.pz[n] = p[2];
      this.vx[n] = v[0]; this.vy[n] = v[1]; this.vz[n] = v[2];
    }
    newRound() {
      this.round++; this.roundT = 0; this.status = 0; this.tagsRound = 0;
      const n = this.n, base = this.seed * 7919 + this.round * 104729;
      for (let i = 0; i < n; i++) { this.envs[i].reset(base + i * 31 + 1); }
      this.it.fill(0); this.grace.fill(0); this.immune.fill(0); this.flash.fill(0); this.wt.fill(0); this.sT.fill(this.t); this.kick.fill(0);
      let k = 0;
      while (k < Math.min(this.nIt, n)) { const i = Math.floor(this.r() * n); if (!this.it[i]) { this.it[i] = 1; this.grace[i] = this.t + 2; k++; } }
      this.syncPos();
    }
    syncPos() {
      for (let i = 0; i < this.n; i++) {
        const e = this.envs[i];
        this.px[i] = e.p[0]; this.py[i] = e.p[1]; this.pz[i] = e.p[2];
        this.vx[i] = e.v[0]; this.vy[i] = e.v[1]; this.vz[i] = e.v[2];
      }
    }
    wander(i, e) {
      const r = this.r;
      for (let k = 0; k < 8; k++) {
        const a = r() * 6.2832, d = 4 + r() * 6;
        const x = Math.max(-e.Lx + 2, Math.min(e.Lx - 2, e.p[0] + Math.cos(a) * d)), y = Math.max(-e.Ly + 2, Math.min(e.Ly - 2, e.p[1] + Math.sin(a) * d)), z = 0.8 + r() * 2;
        if (this.helper.free(x, y, z, 0.8)) { this.wx[i] = x; this.wy[i] = y; this.wz[i] = z; break; }
      }
      this.wt[i] = this.t + 5 + r() * 6;
    }
    step() {
      const n = this.n, N = n + 1, dt = CFG.dt, T = CFG.tagR;
      this.t += dt; this.roundT += dt;
      const paused = this.status !== 0;
      if (paused) { this.statusT -= dt; if (this.statusT <= 0) { this.newRound(); return; } }
      const its = [], runs = [];
      for (let i = 0; i < N; i++) { if (i === n && !this.human.on) continue; (this.it[i] ? its : runs).push(i); }
      const px = this.px, py = this.py, pz = this.pz, net = this.net, act = this.act, tmp = this.tmp;
      for (let i = 0; i < n; i++) {
        const e = this.envs[i], mine = this.it[i] === 1, opp = mine ? runs : its;
        let best = -1, bd = 1e18;
        const x = px[i], y = py[i], z = pz[i];
        for (let q = 0; q < opp.length; q++) {
          const j = opp[q], dx = px[j] - x, dy = py[j] - y, dz = pz[j] - z, d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bd) { bd = d2; best = j; }
        }
        let tx, ty, tz, tvx = 0, tvy = 0, tvz = 0;
        if (best >= 0 && mine) { tx = px[best]; ty = py[best]; tz = pz[best]; tvx = this.vx[best]; tvy = this.vy[best]; tvz = this.vz[best]; }
        else if (best >= 0 && bd < 400) { fleePoint(e, x, y, z, px[best], py[best], pz[best], tmp); tx = tmp[0]; ty = tmp[1]; tz = tmp[2]; }
        else {
          if (this.wt[i] <= this.t || Math.hypot(this.wx[i] - x, this.wy[i] - y) < 1.2) this.wander(i, e);
          tx = this.wx[i]; ty = this.wy[i]; tz = this.wz[i];
        }
        e.orb[0] = tx; e.orb[1] = ty; e.orb[2] = tz; e.opv[0] = tvx; e.opv[1] = tvy; e.opv[2] = tvz;
        if (this.t - this.sT[i] >= 2.5) {   // hasn't gone anywhere although the target is far: shake it loose
          if (Math.hypot(x - this.sx[i], y - this.sy[i], z - this.sz[i]) < 0.7 && Math.hypot(tx - x, ty - y, tz - z) > 2) this.kick[i] = this.t + 1;
          this.sx[i] = x; this.sy[i] = y; this.sz[i] = z; this.sT[i] = this.t;
        }
        e.writeObs();
        net.forward(mine ? this.thetaT : this.thetaR, e.obs, act);
        if (this.kick[i] > this.t) for (let k = 0; k < ACT; k++) act[k] = 0.4 * act[k] + 0.6 * (this.r() * 2 - 1);
        e.step(act);
      }
      this.syncPos();
      if (!paused) {
        const conv = [], taken = new Uint8Array(N);
        for (let q = 0; q < its.length; q++) {
          const i = its[q];
          if (this.grace[i] > this.t) continue;
          let bj = -1, bd = T * T;
          for (let w = 0; w < runs.length; w++) {
            const j = runs[w];
            if (taken[j] || this.immune[j] > this.t) continue;
            const dx = px[j] - px[i], dy = py[j] - py[i], dz = pz[j] - pz[i], d2 = dx * dx + dy * dy + dz * dz;
            if (d2 < bd) { bd = d2; bj = j; }
          }
          if (bj >= 0) { taken[bj] = 1; conv.push(i, bj); }
        }
        for (let c = 0; c < conv.length; c += 2) {
          const i = conv[c], j = conv[c + 1];
          this.it[j] = 1; this.grace[j] = this.t + 1.5; this.flash[j] = this.t + 0.5; this.tags++; this.tagsRound++;
          if (this.mode === 'tag') { this.it[i] = 0; this.immune[i] = this.t + 3; this.grace[j] = this.t + 2.5; }
        }
        let itc = 0; for (let i = 0; i < N; i++) if (this.it[i] && (i < n || this.human.on)) itc++;
        const total = this.human.on ? N : n;
        if (this.mode === 'infection' && itc >= total) { this.status = 1; this.statusT = 7; }
        else if (this.roundT >= this.maxRound) { this.status = 2; this.statusT = 7; }
      }
    }
    snapshot(buf) {
      const n = this.n, N = n + 1;
      if (!buf || buf.length !== SW_HDR + N * SW_W) buf = new Float32Array(SW_HDR + N * SW_W);
      let itc = 0; for (let i = 0; i < N; i++) if (this.it[i] && (i < n || this.human.on)) itc++;
      buf[0] = this.t; buf[1] = this.roundT; buf[2] = this.tags; buf[3] = itc; buf[4] = this.status; buf[5] = this.round; buf[6] = this.statusT; buf[7] = this.human.on ? 1 : 0;
      for (let i = 0; i < N; i++) {
        const o = SW_HDR + i * SW_W;
        if (i < n) {
          const e = this.envs[i];
          buf[o] = e.p[0]; buf[o + 1] = e.p[1]; buf[o + 2] = e.p[2];
          for (let k = 0; k < 6; k++) buf[o + 3 + k] = e.h[k];
          buf[o + 9] = (e.c[0] ? 1 : 0) | (e.c[1] ? 2 : 0);
        } else {
          buf[o] = this.px[n]; buf[o + 1] = this.py[n]; buf[o + 2] = this.pz[n];
          buf[o + 3] = 0.25; buf[o + 4] = 0.2; buf[o + 5] = -0.2; buf[o + 6] = -0.25; buf[o + 7] = 0.2; buf[o + 8] = -0.2;
          buf[o + 9] = 0;
        }
        buf[o + 9] += (this.it[i] ? 4 : 0) + (this.immune[i] > this.t ? 8 : 0) + (this.flash[i] > this.t ? 16 : 0);
      }
      return buf;
    }
  }

  // ---------------------------------------------------------------- a population of flies playing at once (to watch learning)
  // every fly runs the current brain plus its own small random change, like the candidates of one ES generation
  class Crowd {
    constructor(o) {
      o = o || {};
      this.n = o.n || 24; this.sigma = o.sigma || 0.1;
      this.net = new Net([OBS, 16, ACT]);
      this.mapIdx = o.map || 0;
      this.r = rng(o.seed || 5);
      this.envs = []; this.eps = []; this.th = [];
      this.score = new Float64Array(this.n);
      this.act = new Float64Array(ACT);
      this.seedCtr = 1000;
      for (let i = 0; i < this.n; i++) {
        const e = new Env(this.mapIdx); e.spawnMax = 99; e.reset(this.seedCtr++); e.t = Math.floor(this.r() * CFG.maxSteps * 0.9);
        this.envs.push(e);
        const eps = new Float64Array(this.net.n); for (let j = 0; j < eps.length; j++) eps[j] = randn(this.r);
        this.eps.push(eps); this.th.push(new Float64Array(this.net.n));
      }
      this.setBrain(o.theta || new Float64Array(this.net.n));
    }
    setBrain(theta) {
      for (let i = 0; i < this.n; i++) { const t = this.th[i], e = this.eps[i]; for (let j = 0; j < t.length; j++) t[j] = theta[j] + (i === 0 ? 0 : this.sigma * e[j]); }   // fly 0 is the unperturbed "champion"
    }
    step() {
      for (let i = 0; i < this.n; i++) {
        const e = this.envs[i];
        this.net.forward(this.th[i], e.obs, this.act);
        e.step(this.act);
        if (e.grabbed) this.score[i]++;
        if (e.t >= CFG.maxSteps) e.reset(this.seedCtr++);
      }
    }
  }

  // ---------------------------------------------------------------- a human (VR) against one AI fly
  // mode 'race': both go for the same orb, first to touch it scores.  mode 'tag': one of you is "it"; touching swaps roles.
  class VsEnv {
    constructor(o) {
      o = o || {};
      this.mapIdx = o.map || 0; this.mode = o.mode === 'tag' ? 'tag' : 'race';
      this.ai = new Env(this.mapIdx); this.ai.tag = true;
      this.net = new Net([OBS, 16, ACT]); this.act = new Float64Array(ACT); this.tmp = [0, 0, 0];
      this.hp = new Float64Array(3); this.hv = new Float64Array(3);
      this.orb = new Float64Array(3);
      this.r = rng(99); this.sp = [0, 0, 0]; this.sT = 0; this.kick = 0;
      this.reset(o.seed || 1);
    }
    setHuman(p, v) { this.hp[0] = p[0]; this.hp[1] = p[1]; this.hp[2] = p[2]; this.hv[0] = v[0]; this.hv[1] = v[1]; this.hv[2] = v[2]; }
    spawnOrb() { const q = this.ai.pickSpot(this.hp, 99, 3, false); this.orb[0] = q[0]; this.orb[1] = q[1]; this.orb[2] = q[2]; }
    reset(seed) {
      const a = this.ai; a.spawnMax = 99; a.reset(seed);
      const q = a.pickSpot(this.hp, 99, 6, true); a.p[0] = q[0]; a.p[1] = q[1]; a.p[2] = 0.3; a.v.fill(0);
      this.aiScore = 0; this.humanScore = 0; this.t = 0; this.aiIt = true; this.grace = 2; this.immune = 0; this.runnerTime = 0; this.flash = 0; this.lastEvent = '';
      this.spawnOrb();
    }
    dist(ax, ay, az) { return Math.hypot(ax - this.hp[0], ay - this.hp[1], az - this.hp[2]); }
    // one 0.05 s tick. brainFetch drives the AI for both chasing and fleeing.
    step(brainFetch) {
      const a = this.ai, dt = CFG.dt;
      this.t += dt; this.flash = Math.max(0, this.flash - dt);
      this.lastEvent = this.lastEvent && this.flash > 0 ? this.lastEvent : '';
      if (this.mode === 'race') {
        a.orb.set(this.orb); a.opv.fill(0);
      } else if (this.aiIt) {
        a.orb.set(this.hp); a.opv.set(this.hv);
      } else {
        fleePoint(a, a.p[0], a.p[1], a.p[2], this.hp[0], this.hp[1], this.hp[2], this.tmp);
        a.orb[0] = this.tmp[0]; a.orb[1] = this.tmp[1]; a.orb[2] = this.tmp[2]; a.opv.set(this.hv);
      }
      if (this.t - this.sT >= 2.5) {
        if (Math.hypot(a.p[0] - this.sp[0], a.p[1] - this.sp[1], a.p[2] - this.sp[2]) < 0.7 && Math.hypot(a.orb[0] - a.p[0], a.orb[1] - a.p[1], a.orb[2] - a.p[2]) > 2) this.kick = this.t + 1;
        this.sp = [a.p[0], a.p[1], a.p[2]]; this.sT = this.t;
      }
      a.writeObs();
      this.net.forward(brainFetch, a.obs, this.act);
      if (this.kick > this.t) for (let k = 0; k < ACT; k++) this.act[k] = 0.4 * this.act[k] + 0.6 * (this.r() * 2 - 1);
      a.step(this.act);
      if (this.mode === 'race') {
        if (Math.hypot(a.p[0] - this.orb[0], a.p[1] - this.orb[1], a.p[2] - this.orb[2]) < CFG.orbR) { this.aiScore++; this.flash = 1; this.lastEvent = 'ai'; this.spawnOrb(); }
        else if (this.dist(this.orb[0], this.orb[1], this.orb[2]) < CFG.orbR) { this.humanScore++; this.flash = 1; this.lastEvent = 'you'; this.spawnOrb(); }
      } else {
        this.grace -= dt; this.immune -= dt;
        if (!this.aiIt) this.humanScore += 0;   // human is "it": score counts tags
        if (this.aiIt) this.runnerTime += dt;
        if (this.grace <= 0 && this.dist(a.p[0], a.p[1], a.p[2]) < CFG.tagR + 0.2) {
          if (this.aiIt) { this.aiScore++; this.lastEvent = 'aitag'; } else { this.humanScore++; this.lastEvent = 'youtag'; }
          this.aiIt = !this.aiIt; this.grace = 2.5; this.flash = 1;
        }
      }
    }
  }

  return { CFG, OBS, ACT, MAPS, rng, randn, Env, TagEnv, Net, Trainer, TagTrainer, rollout, Swarm, Crowd, VsEnv, fleePoint };
}
if (typeof module !== 'undefined') module.exports = GTAG_LIB;
