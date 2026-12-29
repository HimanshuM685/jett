// The animal field: flocks of ASCII animals on a canvas. Runs in the browser only.
// Taken as is from the design file, plus exports and `destroy`. Types are in engine.d.ts.
/* ============================== maths ============================== */
const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rand = (a, b) => a + Math.random() * (b - a);
const frac = (x) => x - Math.floor(x);
const lerp = (a, b, t) => a + (b - a) * t;
function smooth(a, b, x) { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
function turnTo(a, b) { let d = (b - a) % TAU; if (d > Math.PI) d -= TAU; if (d < -Math.PI) d += TAU; return d; }
function hash(a, b, c) {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
const segHit = { t: 0 };
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1), 0, 1);
  segHit.t = t;
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}
function inEllipse(x, y, cx, cy, rx, ry) { const a = (x - cx) / rx, b = (y - cy) / ry; return a * a + b * b <= 1; }
function speckle(u, v, cell, r, seed) {
  const a = u / cell, b = v / cell, i = Math.floor(a), j = Math.floor(b);
  const ox = 0.25 + 0.5 * hash(i, j, seed), oy = 0.25 + 0.5 * hash(i, j, seed + 11);
  const rr = (r / cell) * (0.6 + 0.6 * hash(i, j, seed + 23));
  return (a - i - ox) ** 2 + (b - j - oy) ** 2 < rr * rr;
}
function strokeGlyph(angle) {
  let a = angle % Math.PI; if (a < 0) a += Math.PI;
  return a < Math.PI / 8 || a >= (7 * Math.PI) / 8 ? "-" : a < (3 * Math.PI) / 8 ? "\\" : a < (5 * Math.PI) / 8 ? "|" : "/";
}
// polar wing lobe: angle range around a pivot, radius profile with a peak
const lobeHit = { t: 0, r: 0 };
function lobeReach(L, s) {
  if (s <= 0 || s >= 1) return 0;
  const k = s < L.peak ? (s / L.peak) * 0.5 : 0.5 + ((s - L.peak) / (1 - L.peak)) * 0.5;
  const r = L.reach * Math.pow(Math.sin(Math.PI * k), L.round);
  return L.scallop ? r * (1 - L.scallop * (0.5 + 0.5 * Math.cos(s * Math.PI * 14))) : r;
}
function inLobe(L, u, v) {
  const a = Math.atan2(u, v), s = (a - L.from) / (L.to - L.from), reach = lobeReach(L, s), d = Math.hypot(u, v);
  if (d > reach) return false;
  lobeHit.t = s; lobeHit.r = d / reach; return true;
}

/* ============================== cell kinds ============================== */
const PLAIN = 0, DARK = 1, LIGHT = 2, SHINE = 3, SOFT = 4, LINE = 5, FUR = 6, BRIGHT = 7;
function ink(p, r, g, b, kind = PLAIN, glyphs = null) { p.r = r; p.g = g; p.b = b; p.kind = kind; p.glyphs = glyphs; return true; }

/* ============================== shared tuning ============================== */
const BASE = {
  density: 1, corner: false, direction: 49, speed: 1, sway: 0.04, spread: 0.06, size: 1, farthest: 0.45, farBias: 1.6,
  grip: 2, separation: 300, hueShift: 0, shimmer: 0.3, sparkle: 0.12, fog: 0.75, trail: 1, trailFade: 1.3, grid: 1.05, detail: 1.3,
};
export const SHARED = {
  movement: [
    { key: "density", label: "Density", min: 0.1, max: 4, step: 0.05, hint: "How many are on screen." },
    { key: "corner", label: "Corner to corner", toggle: true, hint: "Cross from the bottom-left corner to the top-right, whatever the window's shape. Turn off to set Direction yourself." },
    { key: "direction", label: "Direction (°)", min: 0, max: 360, step: 1, disabledWhen: "corner", hint: "Which way they travel, in degrees: 0 is right, 90 is up. Only used when Corner to corner is off." },
    { key: "speed", label: "Speed", min: 0.1, max: 3, step: 0.05, hint: "How fast they travel." },
    { key: "sway", label: "Sway", min: 0, max: 0.6, step: 0.01, hint: "How much the whole group slowly drifts left and right off course. 0 is a dead-straight line." },
    { key: "spread", label: "Spread", min: 0, max: 0.8, step: 0.01, hint: "How far each one's own path can stray from the group's. 0 means everyone keeps exactly the same line." },
    { key: "size", label: "Size", min: 0.3, max: 2.5, step: 0.05, hint: "How big they are." },
    { key: "farthest", label: "Farthest depth", min: 0.1, max: 1, step: 0.01, hint: "How small and faint the farthest ones get. 1 makes them all equally close." },
    { key: "farBias", label: "Far bias", min: 0.3, max: 3, step: 0.05, hint: "How many sit far away versus close. Higher puts more of them in the distance." },
    { key: "grip", label: "Hold course", min: 0.2, max: 5, step: 0.05, hint: "How hard they steer back onto course after drifting. Higher is stricter." },
    { key: "separation", label: "Separation", min: 0, max: 1000, step: 10, hint: "How strongly neighbours keep their distance from each other." },
  ],
  look: [
    { key: "hueShift", label: "Hue shift (°)", min: -180, max: 180, step: 1, hint: "Turns the animal's colour around the colour wheel, in degrees." },
    { key: "shimmer", label: "Shimmer", min: 0, max: 1, step: 0.01, hint: "How much glossy surfaces roll brighter and darker as the animal turns." },
    { key: "sparkle", label: "Sparkle", min: 0, max: 0.5, step: 0.01, hint: "How often cells flash white, like light catching scales or feathers." },
    { key: "fog", label: "Distance fade", min: 0, max: 1, step: 0.01, hint: "How much far-away ones fade into the background." },
    { key: "trail", label: "Trail", min: 0, max: 4, step: 0.05, hint: "How much they leave behind: dust, ripples, footprints or glow." },
    { key: "trailFade", label: "Trail fade", min: 0.05, max: 6, step: 0.05, hint: "How quickly that trail fades. Lower lingers longer." },
    { key: "grid", label: "Grid", min: 0, max: 4, step: 0.05, hint: "How visible the background grid lines are." },
    { key: "detail", label: "ASCII detail", min: 0.5, max: 2, step: 0.05, hint: "ASCII resolution. Higher means smaller characters and finer animals." },
  ],
};

/* ============================== flock ============================== */
const STARTLE_RADIUS = 240, SIZE_REF = 160;
class Flock {
  constructor(animal, tuning, count) {
    this.animal = animal; this.tuning = tuning; this.count = count;
    this.width = 0; this.height = 0; this.time = 0; this.creatures = []; this.events = []; this.base = 120;
    this.acc = { x: 0, y: 0 }; this.nextId = 1;
  }
  resize(w, h) {
    const first = this.width === 0;
    this.width = w; this.height = h;
    this.base = clamp(Math.min(w, h) * 0.2, 80, 190) * this.animal.scale;
    if (first) this.populate(true);
  }
  get course() { const t = this.tuning; return t.corner ? Math.atan2(-this.height, this.width) : (-t.direction * Math.PI) / 180; }
  get heading() { const t = this.time; return this.course + this.tuning.sway * (Math.sin(t * 0.13) + 0.5 * Math.sin(t * 0.31 + 1.7)); }
  get target() {
    const a = this.animal, k = (this.base / a.scale / SIZE_REF) ** 2;
    return this.count ?? clamp(Math.round(((this.width * this.height) / (a.area * k)) * this.tuning.density), 1, a.max ?? 200);
  }
  depthOf(roll) { const t = this.tuning; return t.farthest + (1 - t.farthest) * Math.pow(roll, t.farBias); }
  cruise(c) { return this.animal.speed * (0.55 + 0.45 * c.depth) * this.tuning.speed; }
  startle(x, y) {
    if (this.animal.tap) { this.animal.tap(x, y, this); return; }
    this.events.push({ x, y, radius: 6, amount: 1.4 });
    for (const c of this.creatures) {
      const dx = c.x - x, dy = c.y - y, d = Math.hypot(dx, dy) || 1;
      if (d > STARTLE_RADIUS) continue;
      const k = 1 - d / STARTLE_RADIUS;
      if (this.animal.startle) this.animal.startle(c, dx / d, dy / d, k, this);
      else { const p = k * 420 * c.depth; c.vx += (dx / d) * p; c.vy += (dy / d) * p; c.startledUntil = this.time + rand(0.6, 1.2); }
    }
  }
  step(dt) {
    this.time += dt; this.populate(false);
    for (const c of this.creatures) { c.depth = this.depthOf(c.roll); c.span = this.base * c.depth * this.tuning.size; }
    if (this.animal.prepare) this.animal.prepare(this, dt);
    for (const c of this.creatures) this.animal.update(c, this, dt);
  }
  populate(scatter) {
    const n = this.target;
    while (this.creatures.length > n) { const [c] = this.creatures.splice(Math.floor(Math.random() * this.creatures.length), 1); c.gone = true; }
    while (this.creatures.length < n) {
      const c = this.spawn();
      if (scatter || Math.random() < 0.5) { c.x = rand(0, this.width); c.y = rand(0, this.height); if (this.animal.enter) this.animal.enter(c, this); }
      this.insert(c);
    }
  }
  insert(c) { const i = this.creatures.findIndex((o) => o.roll > c.roll); this.creatures.splice(i < 0 ? this.creatures.length : i, 0, c); }
  spawn() {
    const c = { id: this.nextId++, roll: Math.random(), depth: 1, span: 0, x: 0, y: 0, vx: 0, vy: 0, heading: 0, bias: 0, startledUntil: 0, gone: false };
    c.depth = this.depthOf(c.roll); c.span = this.base * c.depth * this.tuning.size;
    const made = this.animal.create(c, this);
    this.reenter(made); return made;
  }
  reenter(c) {
    const { width: w, height: h, course } = this, m = c.span * 0.6, cx = Math.cos(course), sy = Math.sin(course);
    const side = h * Math.abs(cx), top = w * Math.abs(sy);
    if (Math.random() * (side + top) < side) { c.x = cx >= 0 ? -m : w + m; c.y = rand(0, h); }
    else { c.x = rand(0, w); c.y = sy <= 0 ? h + m : -m; }
    const sp = this.cruise(c);
    c.heading = course; c.vx = cx * sp; c.vy = sy * sp; c.bias = rand(-1, 1);
    if (this.animal.enter) this.animal.enter(c, this);
  }
  passed(c, m = c.span) {
    const { width: w, height: h, course } = this, cx = Math.cos(course), sy = Math.sin(course);
    const ahead = (cx > 0.05 && c.x > w + m) || (cx < -0.05 && c.x < -m) || (sy < -0.05 && c.y < -m) || (sy > 0.05 && c.y > h + m);
    const lost = c.x < -3 * m || c.x > w + 3 * m || c.y < -3 * m || c.y > h + 3 * m;
    return ahead || lost;
  }
  begin() { this.acc.x = 0; this.acc.y = 0; return this.acc; }
  steer(c, angle, speed, k) { this.acc.x += (Math.cos(angle) * speed - c.vx) * k; this.acc.y += (Math.sin(angle) * speed - c.vy) * k; }
  separate(c, strength = this.tuning.separation, reach = 0.42) {
    if (strength <= 0) return;
    for (const o of this.creatures) {
      if (o === c || Math.abs(o.depth - c.depth) > 0.18) continue;
      const dx = c.x - o.x, dy = c.y - o.y, d = Math.hypot(dx, dy), r = (c.span + o.span) * reach;
      if (d < r && d > 0.001) { const p = (1 - d / r) * strength; this.acc.x += (dx / d) * p; this.acc.y += (dy / d) * p; }
    }
  }
  move(c, dt, max) {
    c.vx += this.acc.x * dt; c.vy += this.acc.y * dt;
    let sp = Math.hypot(c.vx, c.vy);
    const cap = max + (this.time < c.startledUntil ? 300 : 0);
    if (sp > cap) { c.vx *= cap / sp; c.vy *= cap / sp; sp = cap; }
    c.x += c.vx * dt; c.y += c.vy * dt; return sp;
  }
  face(c, dt, rate = 7, to = Math.atan2(c.vy, c.vx)) { const m = rate * dt; c.heading += clamp(turnTo(c.heading, to), -m, m); }
}

/* ============================== renderer ============================== */
const TRAIL_STEPS = 6;
const THEMES = {
  light: { background: [246, 243, 236], grid: [30, 34, 60, 0.07], trailAlpha: 0.7, ink: [42, 42, 59] },
  dark: { background: [6, 7, 12], grid: [255, 255, 255, 0.055], trailAlpha: 0.85, ink: [150, 160, 200] },
};
const RAMP = ".:;+=*%#", DARK_GLYPHS = "#%@", LIGHT_GLYPHS = "o*", FUR_GLYPHS = "8#@", LINE_GLYPHS = ".:+*", EDGE_FULL = ":;", EDGE_THIN = ".',`";
const SPARKS = [[255, 255, 255], [228, 246, 255], [200, 244, 255]];
const EMPTY = 0, SOLID = 1, STROKE = 2;
const SUBSAMPLES = [0.25, 0.3, 0.75, 0.3, 0.25, 0.72, 0.75, 0.72];
function hueMatrix(deg) {
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180);
  return [0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
          0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283,
          0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072];
}
function drawGrid(ctx, w, h, cw, ch, dpr, style) {
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.strokeStyle = style; ctx.lineWidth = 1; ctx.beginPath();
  for (let i = 0; i <= Math.ceil(w / cw); i++) { const x = Math.round(i * cw * dpr) + 0.5; ctx.moveTo(x, 0); ctx.lineTo(x, h * dpr); }
  for (let i = 0; i <= Math.ceil(h / ch); i++) { const y = Math.round(i * ch * dpr) + 0.5; ctx.moveTo(0, y); ctx.lineTo(w * dpr, y); }
  ctx.stroke();
}
const rgb = (r, g, b) => `rgb(${clamp(Math.round(r), 0, 255)},${clamp(Math.round(g), 0, 255)},${clamp(Math.round(b), 0, 255)})`;
const pack = (r, g, b) => (clamp(Math.round(r), 0, 255) << 16) | (clamp(Math.round(g), 0, 255) << 8) | clamp(Math.round(b), 0, 255);

class Pen {
  constructor(r) { this.ink = { r: 0, g: 0, b: 0, kind: 0, glyphs: null, au: 0, av: 0 }; this.t = 0; this.theme = "light"; this.a = { x: 0, y: 0 }; this.b = { x: 0, y: 0 }; this.r = r; }
  get cw() { return this.r.cw; } get ch() { return this.r.ch; }
  get contrast() { return this.r.palette.ink; }
  toWorld(f, u, v, out) { const c = Math.cos(f.heading), s = Math.sin(f.heading); out.x = f.x + (u * c - v * s) * f.span; out.y = f.y + (u * s + v * c) * f.span; return out; }
  fogFor(depth) { return (1 - depth) * this.r.tuning.fog; }
  shape(f, extent, fn, opts = {}) { this.r.shape(f, extent, fn, opts); }
  line(x1, y1, x2, y2, col, depth, end, fog = this.fogFor(depth)) { this.r.line(x1, y1, x2, y2, col, fog, end); }
  lineBody(f, u1, v1, u2, v2, col, end) { const a = this.toWorld(f, u1, v1, this.a), b = this.toWorld(f, u2, v2, this.b); this.r.line(a.x, a.y, b.x, b.y, col, this.fogFor(f.depth), end); }
  dot(x, y, glyph, col, depth, fog = this.fogFor(depth)) { this.r.dot(x, y, glyph, col, fog); }
  spot(x, y, glyph, col, fill, depth) { this.r.spot(x, y, glyph, col, fill, this.fogFor(depth)); }
  shed(x, y, amount) { this.r.shed(x, y, amount); }
}

class Renderer {
  constructor(canvas, tuning) {
    this.cw = 12; this.ch = 18; this.cols = 0; this.rows = 0; this.palette = THEMES.light; this.pen = new Pen(this);
    this.dpr = 1; this.width = 0; this.height = 0; this.fontFamily = "ui-monospace, Menlo, monospace"; this.theme = "light"; this.animal = null;
    this.energy = new Float32Array(0); this.energyTmp = new Float32Array(0); this.trailStyles = []; this.hue = hueMatrix(0); this.hueOn = false;
    this.cellFlag = new Uint8Array(0); this.cellFill = new Uint32Array(0); this.cellColor = new Uint32Array(0); this.cellGlyph = new Uint16Array(0);
    this.canvas = canvas; this.tuning = tuning;
    const ctx = canvas.getContext("2d", { alpha: false }); if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx; this.bg = document.createElement("canvas"); this.setTheme("light");
  }
  setFontFamily(f) { if (f) this.fontFamily = f; }
  setTheme(t) { this.theme = t; this.pen.theme = t; this.palette = THEMES[t]; this.restyle(); }
  setAnimal(a, tuning) { this.animal = a; this.tuning = tuning; this.energy.fill(0); this.restyle(); }
  restyle() {
    const p = this.palette, col = (this.animal && this.animal.trail[this.theme]) || p.ink;
    this.hue = hueMatrix(this.tuning.hueShift); this.hueOn = this.tuning.hueShift % 360 !== 0;
    const [r, g, b] = this.turn(col[0], col[1], col[2]);
    this.trailStyles = [];
    for (let i = 0; i < TRAIL_STEPS; i++) this.trailStyles.push(`rgba(${r},${g},${b},${((p.trailAlpha * (i + 1)) / TRAIL_STEPS).toFixed(3)})`);
    this.paintBackground();
  }
  turn(r, g, b) {
    if (!this.hueOn) return [r, g, b];
    const m = this.hue;
    return [m[0] * r + m[1] * g + m[2] * b, m[3] * r + m[4] * g + m[5] * b, m[6] * r + m[7] * g + m[8] * b];
  }
  fade(r, g, b, k) { const [br, bg, bb] = this.palette.background; return pack(r + (br - r) * k, g + (bg - g) * k, b + (bb - b) * k); }
  resize(w, h, dpr) {
    const oc = this.cols, or = this.rows;
    this.width = w; this.height = h; this.dpr = dpr;
    this.cw = clamp(Math.round(w / 124 / this.tuning.detail), 5, 24); this.ch = Math.round(this.cw * 1.45);
    this.cols = Math.ceil(w / this.cw); this.rows = Math.ceil(h / this.ch);
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
    this.bg.width = this.canvas.width; this.bg.height = this.canvas.height;
    const n = this.cols * this.rows;
    if (this.cols !== oc || this.rows !== or) {
      this.energy = new Float32Array(n); this.energyTmp = new Float32Array(n); this.cellFlag = new Uint8Array(n);
      this.cellFill = new Uint32Array(n); this.cellColor = new Uint32Array(n); this.cellGlyph = new Uint16Array(n);
    }
    this.paintBackground();
  }
  paintBackground() {
    const g = this.bg.getContext("2d"); if (!g) return;
    const { width: w, height: h, dpr, cw, ch } = this;
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = rgb(...this.palette.background); g.fillRect(0, 0, w, h);
    const [r, gg, b, a] = this.palette.grid;
    drawGrid(g, w, h, cw, ch, dpr, `rgba(${r},${gg},${b},${(a * this.tuning.grid).toFixed(3)})`);
  }
  render(flock, dt) {
    const { ctx, dpr, cols, ch } = this;
    if (cols === 0) return;
    this.pen.t = flock.time;
    for (const e of flock.events) this.stamp(e.x, e.y, e.radius, e.amount);
    flock.events.length = 0; this.diffuse(dt); this.cellFlag.fill(EMPTY);
    const a = flock.animal;
    if (a.drawAll) a.drawAll(flock, this.pen); else for (const c of flock.creatures) a.draw(c, this.pen, flock);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(this.bg, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); this.drawTrail(flock.time);
    ctx.font = `600 ${Math.round(ch * 0.74)}px ${this.fontFamily}`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    this.drawCells();
  }
  cellIndex(x, y) { const i = Math.floor(x / this.cw), j = Math.floor(y / this.ch); return i < 0 || j < 0 || i >= this.cols || j >= this.rows ? -1 : j * this.cols + i; }
  shed(x, y, amount) { const i = this.cellIndex(x, y); if (i >= 0) this.energy[i] = Math.min(1.6, this.energy[i] + amount * this.tuning.trail); }
  stamp(x, y, radius, amount) {
    const e = this.energy, ci = Math.floor(x / this.cw), cj = Math.floor(y / this.ch);
    for (let j = cj - radius; j <= cj + radius; j++) for (let i = ci - radius; i <= ci + radius; i++) {
      if (i < 0 || j < 0 || i >= this.cols || j >= this.rows) continue;
      const d = Math.hypot(i - ci, (j - cj) * 1.4); if (d > radius + 0.5) continue;
      const k = j * this.cols + i; e[k] = Math.min(1.6, e[k] + amount * (1 - d / (radius + 1)));
    }
  }
  diffuse(dt) {
    const { cols, rows, energy: e, energyTmp: o } = this, decay = Math.exp(-dt * this.tuning.trailFade);
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const k = j * cols + i, l = i > 0 ? e[k - 1] : e[k], r = i < cols - 1 ? e[k + 1] : e[k], u = j > 0 ? e[k - cols] : e[k], d = j < rows - 1 ? e[k + cols] : e[k];
      o[k] = (e[k] * 4 + l + r + u + d) * 0.125 * decay;
    }
    this.energy = o; this.energyTmp = e;
  }
  drawTrail(t) {
    const { ctx, cols, cw, ch, energy: e, cellFlag: f } = this, size = Math.max(2, Math.round(cw * 0.19));
    for (let step = 0; step < TRAIL_STEPS; step++) {
      ctx.fillStyle = this.trailStyles[step];
      for (let k = 0; k < e.length; k++) {
        const v = e[k]; if (v < 0.12 || f[k] === SOLID) continue;
        const i = k % cols, j = (k / cols) | 0, tw = 0.75 + 0.25 * Math.sin(t * 5 + hash(i, j, 3) * 40);
        if (clamp(Math.floor(v * tw * 4 * TRAIL_STEPS) - 1, 0, TRAIL_STEPS - 1) !== step) continue;
        const s = v > 0.6 ? size + 1 : size;
        ctx.fillRect(Math.round(i * cw + cw * 0.5 - s / 2), Math.round(j * ch + ch * 0.6 - s / 2), s, s);
      }
    }
  }
  probe(fn, f, c, s, x, y) {
    const p = this.pen.ink, dx = x - f.x, dy = y - f.y, u = (dx * c + dy * s) / f.span, v = (dy * c - dx * s) / f.span;
    p.glyphs = null; p.au = u; p.av = v; return fn(u, v, x, y);
  }
  shape(f, extent, fn, { light = 1, tilt = 0, fog = (1 - f.depth) * this.tuning.fog }) {
    const { cellFlag, cellFill, cellColor, cellGlyph, cw, ch, cols, rows } = this;
    const p = this.pen.ink, t = this.pen.t, { shimmer, sparkle } = this.tuning, span = f.span;
    const c = Math.cos(f.heading), s = Math.sin(f.heading), R = extent * span;
    const i0 = Math.max(0, Math.floor((f.x - R) / cw)), i1 = Math.min(cols - 1, Math.floor((f.x + R) / cw));
    const j0 = Math.max(0, Math.floor((f.y - R) / ch)), j1 = Math.min(rows - 1, Math.floor((f.y + R) / ch));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const x = i * cw, y = j * ch, centre = this.probe(fn, f, c, s, x + cw / 2, y + ch / 2);
      let hits = centre ? 1 : 0, r = p.r, g = p.g, b = p.b;
      const kind = p.kind, glyphs = p.glyphs, au = p.au, av = p.av;
      for (let k = 0; k < SUBSAMPLES.length; k += 2)
        if (this.probe(fn, f, c, s, x + SUBSAMPLES[k] * cw, y + SUBSAMPLES[k + 1] * ch)) { if (hits === 0) { r = p.r; g = p.g; b = p.b; } hits++; }
      if (hits === 0) continue;
      const cover = hits / 5, idx = j * cols + i, full = centre && cover >= 0.6;
      if (!full && cellFlag[idx] === SOLID) continue;
      [r, g, b] = this.turn(r, g, b);
      let lit = light * (1 + (hash(i, j, Math.floor(t * 6)) - 0.5) * 0.06);
      if (full && kind === SHINE) lit *= 1 - 0.4 * shimmer + shimmer * Math.sin(t * 2.2 + au * 9 + av * 6 + tilt + f.heading * 2);
      r *= lit; g *= lit; b *= lit;
      const seed = (hash(Math.round((au * span) / (cw * 0.9)), Math.round((av * span) / (cw * 0.9)), f.id) * 4294967295) >>> 0;
      if (!full) {
        const set = cover >= 0.5 ? EDGE_FULL : EDGE_THIN;
        cellFlag[idx] = STROKE; cellColor[idx] = this.fade(r, g, b, Math.min(1, fog + 0.55 - 0.45 * cover)); cellGlyph[idx] = set.charCodeAt((seed >>> 8) % set.length);
        continue;
      }
      if (kind === LINE) {
        if (cellFlag[idx] === SOLID) continue;
        const lum = (0.3 * r + 0.59 * g + 0.11 * b) / 255, set = glyphs ?? LINE_GLYPHS;
        cellFlag[idx] = STROKE; cellColor[idx] = this.fade(r, g, b, fog);
        cellGlyph[idx] = set.charCodeAt(glyphs ? (seed >>> 8) % set.length : clamp(Math.floor(lum * set.length), 0, set.length - 1));
        continue;
      }
      cellFlag[idx] = SOLID;
      const flick = hash(seed, Math.floor(t * 2.4 + (seed % 997) / 97), 7);
      let set, fr, fg, fb;
      if (kind === SOFT) {
        cellFill[idx] = this.fade(r, g, b, Math.min(1, 0.62 + fog * 0.38)); set = glyphs ?? RAMP;
        cellColor[idx] = this.fade(r, g, b, fog); cellGlyph[idx] = set.charCodeAt((seed >>> 8) % set.length);
        if (flick < sparkle) cellColor[idx] = pack(...SPARKS[seed % SPARKS.length]);
        continue;
      }
      if (kind === BRIGHT) {
        cellFill[idx] = this.fade(r * 0.58, g * 0.58, b * 0.58, fog); set = glyphs ?? ".:*";
        cellColor[idx] = flick < sparkle ? pack(...SPARKS[seed % SPARKS.length]) : this.fade(Math.min(255, r * 1.05 + 50), Math.min(255, g * 1.05 + 50), Math.min(255, b * 1.05 + 50), fog);
        cellGlyph[idx] = set.charCodeAt((seed >>> 8) % set.length);
        continue;
      }
      const fill = this.fade(r, g, b, fog); cellFill[idx] = fill;
      const R8 = fill >>> 16, G8 = (fill >>> 8) & 255, B8 = fill & 255;
      if (kind === FUR) { set = glyphs ?? FUR_GLYPHS; fr = R8 * 1.6 + 44; fg = G8 * 1.6 + 40; fb = B8 * 1.6 + 36; }
      else if (kind === DARK) { set = glyphs ?? DARK_GLYPHS; fr = R8 * 1.7 + 34; fg = G8 * 1.7 + 30; fb = B8 * 1.7 + 30; }
      else if (kind === LIGHT) { set = glyphs ?? LIGHT_GLYPHS; fr = R8 * 0.4; fg = G8 * 0.4; fb = B8 * 0.4; }
      else { set = glyphs ?? RAMP; fr = R8 * 0.42; fg = G8 * 0.42; fb = B8 * 0.42; }
      let code;
      if (glyphs || (kind !== PLAIN && kind !== SHINE)) code = set.charCodeAt((seed >>> 8) % set.length);
      else { const lum = (0.3 * R8 + 0.59 * G8 + 0.11 * B8) / 255, jit = ((seed >>> 4) % 3) - 1; code = set.charCodeAt(clamp(Math.floor((1 - lum) * (set.length - 0.01)) + jit, 0, set.length - 1)); }
      cellGlyph[idx] = code;
      const chance = kind === SHINE ? sparkle : kind === PLAIN ? sparkle / 3 : 0;
      cellColor[idx] = flick < chance ? pack(...SPARKS[seed % SPARKS.length]) : pack(fr, fg, fb);
    }
  }
  line(x1, y1, x2, y2, col, fog, end) {
    const { cellFlag, cellColor, cellGlyph, cw } = this, [r, g, b] = this.turn(col[0], col[1], col[2]);
    const c = this.fade(r, g, b, fog), code = strokeGlyph(Math.atan2(y2 - y1, x2 - x1)).charCodeAt(0), n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / (cw * 0.5)));
    let last = -1;
    for (let k = 1; k <= n; k++) {
      const i = this.cellIndex(x1 + ((x2 - x1) * k) / n, y1 + ((y2 - y1) * k) / n);
      if (i < 0 || cellFlag[i] === SOLID) continue;
      cellFlag[i] = STROKE; cellColor[i] = c; cellGlyph[i] = code; last = i;
    }
    if (end && last >= 0) cellGlyph[last] = end.charCodeAt(0);
  }
  dot(x, y, glyph, col, fog) {
    const i = this.cellIndex(x, y); if (i < 0 || this.cellFlag[i] === SOLID) return;
    const [r, g, b] = this.turn(col[0], col[1], col[2]);
    this.cellFlag[i] = STROKE; this.cellColor[i] = this.fade(r, g, b, fog); this.cellGlyph[i] = glyph.charCodeAt(0);
  }
  spot(x, y, glyph, col, fill, fog) {
    const i = this.cellIndex(x, y); if (i < 0) return;
    const [r, g, b] = this.turn(col[0], col[1], col[2]), [fr, fg, fb] = this.turn(fill[0], fill[1], fill[2]);
    this.cellFlag[i] = SOLID; this.cellFill[i] = this.fade(fr, fg, fb, fog); this.cellColor[i] = this.fade(r, g, b, fog); this.cellGlyph[i] = glyph.charCodeAt(0);
  }
  drawCells() {
    const { ctx, cols, rows, cw, ch, cellFlag, cellFill, cellColor, cellGlyph } = this, n = cols * rows;
    for (let k = 0; k < n; k++) {
      const f = cellFlag[k]; if (!f) continue;
      const x = (k % cols) * cw, y = ((k / cols) | 0) * ch;
      if (f === SOLID) { const c = cellFill[k]; ctx.fillStyle = rgb(c >>> 16, (c >>> 8) & 255, c & 255); ctx.fillRect(x + 1, y + 1, cw - 1, ch - 1); }
      const c = cellColor[k]; ctx.fillStyle = rgb(c >>> 16, (c >>> 8) & 255, c & 255);
      ctx.fillText(String.fromCharCode(cellGlyph[k]), x + cw / 2, y + ch / 2 + 1);
    }
  }
}

/* ============================== 1. MOTH (flutter + glide) ============================== */
const MOTH_FORE = { from: -0.78, to: 0.46, reach: 0.64, peak: 0.7, round: 0.3, scallop: 0 };
const MOTH_HIND = { from: -1.55, to: -0.3, reach: 0.38, peak: 0.5, round: 0.55, scallop: 0.05 };
const MOTH_FORE_U = 0.05, MOTH_HIND_U = -0.05;
const MOTH_GLIDE_CHANCE = 0.35, MOTH_FLAP_HZ = 2.6, MOTH_FLUTTER = 1.3;
function mothBody(u) {
  if (u > 0.19 || u < -0.34) return 0;
  if (u > 0.11) return Math.sqrt(Math.max(0, 0.04 * 0.04 - (u - 0.15) ** 2));
  if (u > -0.04) return 0.05;
  return 0.046 * (1 - 0.65 * ((-0.04 - u) / 0.3));
}
const Moth = {
  key: "moths", label: "Moth", swatch: [232, 162, 124],
  defaults: { ...BASE, density: 1.05, speed: 1.05, sway: 0, spread: 0, size: 1.25, farthest: 0.18, farBias: 1.7, grip: 5, separation: 700, trail: 1.55, trailFade: 0.15, flutter: 0, glide: 2.75, flapRate: 1 },
  controls: [["Flight", [
    { key: "flutter", label: "Flutter", min: 0, max: 3, step: 0.05, hint: "How much their path zigzags." },
    { key: "glide", label: "Glide", min: 0, max: 4, step: 0.05, hint: "How often they stop flapping and glide with wings held flat." },
    { key: "flapRate", label: "Flap rate", min: 0.2, max: 3, step: 0.05, hint: "How fast their wings beat." },
  ]]],
  area: 48000, scale: 1, speed: 90,
  trail: { light: [196, 120, 84], dark: [255, 196, 156] },
  create: (c) => ({ ...c, phase: rand(0, TAU), open: 1, glide: 0, glideUntil: 0, flutterX: 0, flutterY: 0 }),
  enter(c) { c.flutterX = 0; c.flutterY = 0; },
  update(c, f, dt) {
    const t = f.tuning, now = f.time, sp = f.cruise(c), acc = f.begin();
    f.steer(c, f.heading + c.bias * t.spread, sp, t.grip);
    const jitter = Math.sqrt(dt) * 520 * MOTH_FLUTTER * t.flutter * (1 - 0.8 * c.glide) * (0.5 + 0.5 * c.depth);
    c.flutterX += -c.flutterX * 3 * dt + (Math.random() * 2 - 1) * jitter;
    c.flutterY += -c.flutterY * 3 * dt + (Math.random() * 2 - 1) * jitter;
    acc.x += c.flutterX; acc.y += c.flutterY;
    const stroke = Math.max(0, -Math.sin(c.phase)) * (1 - c.glide);
    acc.x += Math.cos(c.heading) * stroke * sp * 1.4; acc.y += Math.sin(c.heading) * stroke * sp * 1.4;
    f.separate(c);
    const v = f.move(c, dt, sp * 2.2);
    if (f.passed(c)) f.reenter(c);
    if (v > 12) f.face(c, dt);
    if (c.glide < 0.5 && now > c.glideUntil && v > sp * 0.5 && Math.random() < MOTH_GLIDE_CHANCE * t.glide * dt) c.glideUntil = now + rand(0.5, 1.4);
    c.glide += ((now < c.glideUntil ? 1 : 0) - c.glide) * Math.min(1, dt * 6);
    const pace = clamp(v / (sp * 2), 0, 1);
    c.phase += dt * TAU * MOTH_FLAP_HZ * t.flapRate * (0.8 + 0.6 * pace) * (1 - 0.9 * c.glide);
    const o = Math.pow(0.5 + 0.5 * Math.cos(c.phase), 0.8);
    c.open = 0.1 + 0.9 * (o * (1 - c.glide) + 0.96 * c.glide);
  },
  startle(c, dx, dy, k, f) { const p = k * 420 * c.depth; c.vx += dx * p; c.vy += dy * p; c.startledUntil = f.time + rand(0.6, 1.2); c.glideUntil = 0; },
  draw(c, pen) {
    const span = c.span, open = Math.max(0.08, c.open), p = pen.ink;
    const frame = { x: c.x, y: c.y, heading: c.heading + 0.06 * Math.sin(c.phase), span, depth: c.depth, id: c.id }, minBody = pen.cw * 0.42;
    pen.shape(frame, 0.78, (u, v) => {
      const av = Math.abs(v), body = mothBody(u);
      if (body > 0 && av * span <= Math.max(body * span, minBody)) return u > -0.04 ? ink(p, 112, 70, 50, FUR, "%#8") : (frac(u * 22) < 0.45 ? ink(p, 70, 42, 32, FUR) : ink(p, 150, 98, 72, FUR));
      const m = av / open; let wing;
      if (inLobe(MOTH_FORE, u - MOTH_FORE_U, m)) wing = 0;
      else if (inLobe(MOTH_HIND, u - MOTH_HIND_U, m)) wing = 1;
      else return false;
      const { t, r } = lobeHit;
      if (r > 0.86) return wing === 0 && r < 0.95 && Math.abs(frac(t * 5) - 0.5) < 0.12 ? ink(p, 252, 230, 204, LIGHT) : ink(p, 84, 46, 32, DARK);
      if (r < 0.1) return ink(p, 120, 72, 50, DARK);
      if (wing === 0 && Math.abs(r - 0.5 - 0.04 * Math.sin(t * 18)) < 0.045) return ink(p, 150, 88, 60, DARK);
      if (wing === 1 && Math.hypot((t - 0.55) / 0.14, (r - 0.55) / 0.2) < 1) return ink(p, 52, 30, 24, DARK, "@");
      return ink(p, 200 + 48 * r, 132 + 46 * r, 96 + 40 * r, SHINE);
    }, { light: 0.6 + 0.4 * c.open, tilt: c.open * 3 });
    const wob = 0.012 * Math.sin(pen.t * 3 + c.id), feather = [214, 170, 130];
    for (const side of [-1, 1]) {
      pen.lineBody(frame, 0.17, 0.014 * side, 0.36 + wob, (0.13 + wob) * side, feather);
      if (span > 70) for (let k = 1; k <= 3; k++) {
        const s = k / 4, u = 0.17 + (0.19 + wob) * s, v = (0.014 + (0.116 + wob) * s) * side;
        pen.lineBody(frame, u, v, u + 0.035, v + 0.03 * side, feather);
      }
    }
    const stroke = Math.max(0, -Math.sin(c.phase)) * (1 - c.glide), tipA = MOTH_FORE.from + (MOTH_FORE.to - MOTH_FORE.from) * MOTH_FORE.peak;
    const tu = MOTH_FORE_U + Math.sin(tipA) * MOTH_FORE.reach * 0.95, tv = Math.cos(tipA) * MOTH_FORE.reach * 0.95 * c.open, at = { x: 0, y: 0 };
    for (const side of [-1, 1]) { pen.toWorld(frame, tu, tv * side, at); pen.shed(at.x, at.y, (0.02 + 0.1 * stroke) * c.depth); }
  },
};

/* ============================== 2. SEA TURTLE (swim + feed) ============================== */
const FOOD_LIFE = 14, foodStore = new WeakMap();
const foodOf = (f) => { let a = foodStore.get(f); if (!a) foodStore.set(f, (a = [])); return a; };
let foodPull = 0;
function nearestFood(c, f, range) {
  let best = null, d = range;
  for (const m of foodOf(f)) { const k = Math.hypot(m.x - c.x, m.y - c.y); if (k < d) { d = k; best = m; } }
  foodPull = best ? 1 - d / range : 0; return best;
}
const T_SHELL = [109, 176, 138], T_SEAM = [40, 84, 62], T_RIM = [74, 132, 100], T_SKIN = [142, 200, 164];
const Turtle = {
  key: "turtles", label: "Sea turtle", swatch: [109, 176, 138],
  defaults: { ...BASE, fog: 0.64, density: 1.4, speed: 1.4, spread: 0, sway: 0, farthest: 0.33, farBias: 1.3, grip: 2.65, separation: 780, trail: 3, trailFade: 0.4, shimmer: 0.35, sparkle: 0.08, meander: 0.4, foodRange: 200, tailBeat: 1 },
  controls: [
    ["Swimming", [
      { key: "meander", label: "Meander", min: 0, max: 3, step: 0.05, hint: "How much they weave in lazy S-curves." },
      { key: "tailBeat", label: "Flipper beat", min: 0.2, max: 3, step: 0.05, hint: "How fast and wide the flippers sweep." },
    ]],
    ["Feeding", [
      { key: "foodRange", label: "Food range", min: 0, max: 500, step: 10, hint: "How close a turtle has to be to notice food you drop. The closer it is, the harder it turns and the faster it swims over." },
    ]],
  ],
  area: 110000, scale: 1.6, speed: 46,
  trail: { light: [90, 150, 160], dark: [110, 200, 186] },
  create: (c) => ({ ...c, phase: rand(0, TAU) }),
  prepare(f, dt) {
    const food = foodOf(f);
    for (const m of food) { m.vx *= Math.exp(-dt * 0.8); m.vy *= Math.exp(-dt * 0.8); m.x += m.vx * dt; m.y += m.vy * dt; }
    for (let i = food.length - 1; i >= 0; i--) if (f.time - food[i].born > FOOD_LIFE) food.splice(i, 1);
  },
  tap(x, y, f) {
    const food = foodOf(f), n = 7 + Math.floor(Math.random() * 5);
    for (let i = 0; i < n; i++) {
      const a = rand(0, TAU), r = 70 * Math.sqrt(Math.random());
      const m = { x: x + Math.cos(a) * r, y: y + Math.sin(a) * r, vx: Math.cos(a) * rand(4, 14), vy: Math.sin(a) * rand(4, 14), born: f.time };
      food.push(m); f.events.push({ x: m.x, y: m.y, radius: 1, amount: 0.5 });
    }
    if (food.length > 60) food.splice(0, food.length - 60);
  },
  update(c, f, dt) {
    const t = f.tuning, now = f.time, meal = nearestFood(c, f, t.foodRange), hunger = meal ? 0.25 + 0.75 * foodPull : 0;
    let aim = meal ? Math.atan2(meal.y - c.y, meal.x - c.x) : f.heading + c.bias * t.spread + t.meander * 0.6 * Math.sin(now * 0.35 + c.id * 1.7);
    const acc = f.begin(); f.separate(c, t.separation, 0.5);
    if (acc.x || acc.y) { const sp = f.cruise(c); aim = Math.atan2(Math.sin(aim) * sp + acc.y * 0.3, Math.cos(aim) * sp + acc.x * 0.3); }
    const rate = lerp(0.9 * t.grip, 2.6, hunger) * dt;
    c.heading += clamp(turnTo(c.heading, aim), -rate, rate);
    const sp = f.cruise(c) * lerp(0.85 + 0.25 * Math.sin(now * 0.5 + c.id), 1.8, hunger);
    c.vx = Math.cos(c.heading) * sp; c.vy = Math.sin(c.heading) * sp; c.x += c.vx * dt; c.y += c.vy * dt;
    c.phase += dt * (1.4 + sp / 40) * t.tailBeat;
    if (meal && Math.hypot(meal.x - c.x, meal.y - c.y) < c.span * 0.32 + 6) { const food = foodOf(f); food.splice(food.indexOf(meal), 1); f.events.push({ x: meal.x, y: meal.y, radius: 1, amount: 0.7 }); }
    if (f.passed(c, c.span * 1.3)) f.reenter(c);
  },
  drawAll(f, pen) {
    const now = f.time;
    for (const m of foodOf(f)) { const age = (now - m.born) / FOOD_LIFE; pen.dot(m.x, m.y, age < 0.7 ? "o" : ".", [190, 226, 150], 1, Math.min(0.9, Math.max(0, age - 0.5) * 1.6)); }
    for (const c of f.creatures) Turtle.draw(c, pen, f);
  },
  draw(c, pen, f) {
    const p = pen.ink, span = c.span, beat = Math.min(1.5, f.tuning.tailBeat), sw = Math.sin(c.phase);
    const frame = { x: c.x, y: c.y, heading: c.heading + 0.04 * Math.sin(c.phase * 0.5), span, depth: c.depth, id: c.id };
    const frontA = 1.25 - 0.6 * sw * beat, rearA = 2.5 + 0.28 * Math.sin(c.phase + 1.4) * beat;
    const fx = 0.12, fy = 0.17, fl = 0.24, rx = -0.2, ry = 0.13, rl = 0.11;
    const ftx = fx + Math.cos(frontA) * fl, fty = fy + Math.sin(frontA) * fl, rtx = rx + Math.cos(rearA) * rl, rty = ry + Math.sin(rearA) * rl;
    pen.shape(frame, 0.58, (u, v) => {
      const av = Math.abs(v);
      const sx = (u + 0.02) / 0.28, sy = v / 0.22, rr = sx * sx + sy * sy;
      if (rr <= 1) {
        const rad = Math.sqrt(rr);
        if (rad > 0.83) return ink(p, ...T_RIM, DARK, "=");
        if (Math.abs(Math.abs(sy) - 0.34) < 0.07 && Math.abs(sx) < 0.8) return ink(p, ...T_SEAM, DARK, "|");
        if (frac(sx * (Math.abs(sy) < 0.34 ? 1.7 : 1.4) + 0.5) < 0.1 && rad < 0.8) return ink(p, ...T_SEAM, DARK, "-");
        const k = 0.86 + 0.32 * (1 - rad);
        return ink(p, T_SHELL[0] * k, T_SHELL[1] * k, T_SHELL[2] * k, SHINE);
      }
      if (inEllipse(u, v, 0.33, 0, 0.085, 0.07)) return ink(p, ...T_SKIN, PLAIN);
      if (u > 0.22 && u < 0.29 && av < 0.05) return ink(p, ...T_SKIN);
      const dF = segDist(u, av, fx, fy, ftx, fty), tf = segHit.t;
      if (dF < 0.07 * (1 - 0.7 * tf) + 0.01) return ink(p, T_SKIN[0] * (1.05 - 0.25 * tf), T_SKIN[1] * (1.05 - 0.25 * tf), T_SKIN[2] * (1.05 - 0.25 * tf));
      const dR = segDist(u, av, rx, ry, rtx, rty), tr = segHit.t;
      if (dR < 0.05 * (1 - 0.5 * tr) + 0.008) return ink(p, ...T_SKIN);
      if (u < -0.28 && u > -0.36 && av < 0.03 * (1 - (-0.28 - u) / 0.08)) return ink(p, ...T_SKIN);
      return false;
    });
    if (0.07 * span >= pen.cw) {
      const at = { x: 0, y: 0 };
      for (const side of [-1, 1]) { pen.toWorld(frame, 0.37, 0.045 * side, at); pen.spot(at.x, at.y, "●", [12, 14, 12], [220, 240, 225], c.depth); }
    }
    const back = { x: 0, y: 0 }; pen.toWorld(frame, -0.3, 0, back); pen.shed(back.x, back.y, 0.02 * c.depth);
  },
};

/* ============================== 3. SQUID (pulse + glow) ============================== */
const SQ_BASE = [232, 106, 160], SQ_HI = [255, 186, 214], SQ_SPOT = [150, 40, 96], SQ_EDGE = [255, 200, 226], SQ_ARM = [232, 104, 168], SQ_CLUB = [255, 160, 204], SQ_SNOW = [255, 176, 214];
const SNOW_AREA = 6000, rA = { x: 0, y: 0 }, rB = { x: 0, y: 0 };
function squidGlow(c) { const k = frac(c.phase / TAU); return k < 0.16 ? smooth(0, 0.16, k) : Math.exp(-(k - 0.16) * 4.5); }
const Squid = {
  key: "squid", label: "Squid", swatch: [232, 106, 160],
  defaults: { ...BASE, direction: 131, speed: 1.05, sway: 0.04, spread: 0.08, farthest: 0.3, farBias: 1.4, grip: 1.4, trail: 0.8, trailFade: 0.6, sparkle: 0.1, pulseRate: 1, pulsePower: 1, pulseGlow: 1, tentacles: 1 },
  hide: ["shimmer"],
  controls: [["Swimming", [
    { key: "pulseRate", label: "Pulse rate", min: 0.2, max: 3, step: 0.05, hint: "How often the mantle squeezes." },
    { key: "pulsePower", label: "Pulse power", min: 0.2, max: 3, step: 0.05, hint: "How far each squeeze jets it forward." },
    { key: "pulseGlow", label: "Pulse glow", min: 0, max: 3, step: 0.05, hint: "How much the mantle lights up on each pulse. 0 turns it off." },
    { key: "tentacles", label: "Arm length", min: 0, max: 2.5, step: 0.05, hint: "Length of the arms and the two long tentacles." },
  ]]],
  area: 95000, scale: 1.55, speed: 55,
  trail: { light: [200, 80, 150], dark: [255, 140, 196] },
  create: (c) => ({ ...c, phase: rand(0, TAU), squeeze: 0, turn: 0 }),
  update(c, f, dt) {
    const t = f.tuning;
    c.phase += dt * TAU * 0.6 * t.pulseRate * (0.9 + 0.2 * c.roll);
    const k = frac(c.phase / TAU);
    c.squeeze = k < 0.22 ? smooth(0, 0.22, k) : 1 - smooth(0.22, 1, k);
    const aim = f.heading + c.bias * t.spread, was = c.heading;
    c.heading += clamp(turnTo(c.heading, aim), -0.6 * t.grip * dt, 0.6 * t.grip * dt);
    c.turn += (turnTo(was, c.heading) / dt - c.turn) * Math.min(1, dt * 3);
    const sp = f.cruise(c), acc = f.begin(), push = k < 0.22 ? 6.2 * sp * t.pulsePower : 0;
    acc.x += Math.cos(c.heading) * push - c.vx * 1.4; acc.y += Math.sin(c.heading) * push - c.vy * 1.4;
    f.separate(c, t.separation, 0.5); f.move(c, dt, sp * 3);
    if (f.passed(c, c.span * 1.4)) f.reenter(c);
  },
  startle(c, dx, dy, k, f) {
    c.phase = Math.floor(c.phase / TAU) * TAU + TAU;
    const p = 260 * k * c.depth; c.vx += Math.cos(c.heading) * p; c.vy += Math.sin(c.heading) * p; c.startledUntil = f.time + 0.8;
  },
  drawAll(f, pen) {
    const n = Math.round((f.width * f.height) / SNOW_AREA), now = pen.t;
    for (let i = 0; i < n; i++) {
      const fall = 3 + 9 * hash(i, 3, 1), x = hash(i, 1, 1) * f.width + Math.sin(now * 0.25 + i) * 6, y = (((hash(i, 2, 1) * f.height - now * fall) % f.height) + f.height) % f.height;
      const tw = 0.5 + 0.5 * Math.sin(now * (0.8 + 1.6 * hash(i, 4, 1)) + i), big = hash(i, 5, 1) > 0.92;
      pen.dot(x, y, big ? "*" : ".", SQ_SNOW, 1, Math.min(0.95, 0.35 + 0.5 * (1 - tw) + (big ? 0 : 0.15)));
    }
    for (const c of f.creatures) Squid.draw(c, pen, f);
  },
  draw(c, pen, f) {
    const t = f.tuning, span = c.span, sq = c.squeeze, now = pen.t, p = pen.ink, arm = t.tentacles;
    const frame = { x: c.x, y: c.y, heading: c.heading, span, depth: c.depth, id: c.id };
    const fog = pen.fogFor(c.depth), curl = clamp(-c.turn * 0.5, -0.5, 0.5), glow = squidGlow(c) * t.pulseGlow;
    const bunch = 1 - 0.55 * sq, headU = -0.1;
    for (let i = 0; i < 8; i++) {
      const v0 = (i / 7 - 0.5) * 0.12 * bunch, len = 0.42 * arm * (0.8 + 0.3 * hash(c.id, i, 4)) * (1 - 0.15 * sq);
      let pu = headU, pv = v0;
      for (let k = 1; k <= 12; k++) {
        const s = k / 12, u = headU - s * len, v = v0 * (1 + 0.6 * s * (1 - sq)) + 0.035 * Math.sin(c.phase - s * 3.5 + i * 1.3) * s + curl * s * s * 0.4;
        pen.toWorld(frame, pu, pv, rA); pen.toWorld(frame, u, v, rB);
        pen.line(rA.x, rA.y, rB.x, rB.y, SQ_ARM, c.depth, undefined, Math.min(0.95, fog + 0.3 + 0.35 * s));
        pu = u; pv = v;
      }
    }
    for (const side of [-1, 1]) {
      const len = 0.78 * arm * (0.9 + 0.2 * hash(c.id, side + 5, 7));
      let pu = headU, pv = 0.015 * side, endU = pu, endV = pv;
      for (let k = 1; k <= 22; k++) {
        const s = k / 22, u = headU - s * len, v = 0.015 * side + 0.05 * Math.sin(c.phase * 0.9 - s * 4.5 + side) * s + curl * s * 0.25;
        pen.toWorld(frame, u, v, rA); pen.dot(rA.x, rA.y, k % 3 ? ":" : "|", SQ_ARM, c.depth, Math.min(0.95, fog + 0.25 * s));
        endU = u; endV = v;
      }
      for (let k = 0; k < 3; k++) { pen.toWorld(frame, endU - k * 0.025, endV, rA); pen.dot(rA.x, rA.y, k === 1 ? "@" : "o", SQ_CLUB, c.depth, fog); }
      pen.toWorld(frame, endU, endV, rA); pen.shed(rA.x, rA.y, 0.015 * c.depth);
    }
    const width = (s) => 0.1 * (1 - 0.16 * sq) * Math.sqrt(Math.max(0, 1 - Math.pow(s, 2.4)));
    const halo = 1 + 0.18 * glow;
    pen.shape(frame, 0.62 * halo, (u, v) => {
      const s = (u + 0.02) / 0.54;
      return s > -0.1 && s < 1.05 && Math.abs(v) < (width(clamp(s, 0, 1)) + 0.05) * halo && ink(p, ...SQ_EDGE, LINE, ".");
    }, { fog: clamp(fog + 0.55 - 0.3 * glow, 0, 0.95) });
    pen.shape(frame, 0.6, (u, v) => {
      const av = Math.abs(v), s = (u + 0.02) / 0.54;
      if (s >= 0 && s <= 1) {
        const w = width(s);
        if (av <= w) {
          const e = av / Math.max(w, 0.001);
          if (e > 0.86) return ink(p, ...SQ_EDGE, BRIGHT, ":;");
          if (av < 0.014 && s > 0.08) return ink(p, ...SQ_HI, BRIGHT, "|");
          if (speckle(u, v, 0.045, 0.011, c.id + Math.floor(now * 2))) return ink(p, ...SQ_SPOT, DARK, "%#");
          const k = 0.82 + 0.26 * (1 - e);
          return ink(p, SQ_BASE[0] * k, SQ_BASE[1] * k, SQ_BASE[2] * k, SHINE);
        }
        if (s > 0.62) { const fin = 0.11 * Math.sin((Math.PI * (s - 0.62)) / 0.4) * (1 - 0.3 * sq); if (av <= w + fin) return ink(p, ...SQ_EDGE, SOFT, ".:"); }
        return false;
      }
      if (u < -0.02 && u > headU - 0.03 && inEllipse(u, v, -0.06, 0, 0.055, 0.07 * (1 - 0.1 * sq))) return ink(p, 222, 112, 162, BRIGHT, ".:");
      return false;
    }, { light: (0.92 + 0.18 * sq) * (1 + 0.6 * glow) });
    if (0.06 * span >= pen.cw) for (const side of [-1, 1]) { pen.toWorld(frame, -0.055, 0.06 * side, rA); pen.spot(rA.x, rA.y, "●", [26, 10, 18], [255, 230, 240], c.depth); }
  },
};

/* ============================== 4. OWL (hover, then swoop) ============================== */
const OWL = [217, 195, 160], OWL_BAR = [150, 118, 82], OWL_COVERT = [238, 220, 184], OWL_FACE = [244, 232, 206], OWL_RIM = [128, 100, 70];
const owlAt = { x: 0, y: 0 };
const Owl = {
  key: "owls", label: "Owl", swatch: [217, 195, 160],
  defaults: { ...BASE, fog: 0.26, density: 1.5, sway: 0, spread: 0, farthest: 0.32, farBias: 2.4, grip: 5, separation: 720, trail: 0.6, trailFade: 1.2, sparkle: 0.08, hover: 1.3, cruising: 0.5, dart: 1.3, wingbeat: 1 },
  hide: ["shimmer"],
  controls: [["Flight", [
    { key: "hover", label: "Hover time", min: 0.1, max: 4, step: 0.05, hint: "How long they hang in place, on average. Each hover varies a lot: mostly brief, now and then a long one." },
    { key: "cruising", label: "Cruising", min: 0, max: 1, step: 0.01, hint: "How often they fly on along the course for a few seconds instead of stopping to hover. Higher means fewer hovers." },
    { key: "dart", label: "Swoop speed", min: 0.2, max: 3, step: 0.05, hint: "How fast each swoop is." },
    { key: "wingbeat", label: "Wingbeat", min: 0.2, max: 2, step: 0.05, hint: "How fast the wings beat." },
  ]]],
  area: 130000, scale: 2.1, speed: 70,
  trail: { light: [150, 120, 80], dark: [236, 212, 170] },
  create: (c) => ({ ...c, phase: rand(0, TAU), mode: "hover", until: 0, aim: 0, tuck: 0 }),
  enter(c, f) { c.mode = "hover"; c.until = f.time + rand(0, 0.6); c.aim = f.course; },
  update(c, f, dt) {
    const t = f.tuning, now = f.time, sp = f.cruise(c);
    if (now >= c.until) {
      const was = c.mode, next = was === "hover" ? "dart" : was === "dart" ? (Math.random() < t.cruising ? "cruise" : "hover") : Math.random() < 0.35 ? "dart" : "hover";
      c.mode = next;
      if (next === "dart") { c.until = now + rand(0.15, 0.45); if (was === "cruise") c.aim = c.heading + rand(-0.4, 0.4) * (t.spread + 0.2); }
      else if (next === "cruise") { c.until = now + rand(1.2, 4.5); c.aim = f.heading + c.bias * t.spread + rand(-0.5, 0.5) * t.spread; }
      else { c.until = now + Math.min(3, Math.max(0.15, -Math.log(1 - Math.random()) * 0.7)) * t.hover; c.aim = f.heading + c.bias * t.spread * 0.5 + rand(-1, 1) * t.spread * 1.6; }
    }
    const acc = f.begin();
    if (c.mode === "dart") f.steer(c, c.aim, sp * 4 * t.dart, 10);
    else if (c.mode === "cruise") { c.aim += rand(-1, 1) * dt * 1.2; c.aim += (f.heading + c.bias * t.spread - c.aim) * Math.min(1, dt * 0.8); f.steer(c, c.aim, sp * 1.8, 3); }
    else { f.steer(c, f.heading, sp * 0.25, 4 * t.grip); acc.x += Math.cos(now * 3 + c.id) * 40; acc.y += Math.sin(now * 4.3 + c.id * 2) * 40; }
    f.separate(c); f.move(c, dt, sp * 4.5 * t.dart);
    if (f.passed(c)) f.reenter(c);
    if (c.mode === "cruise") f.face(c, dt, 4); else f.face(c, dt, c.mode === "dart" ? 14 : 2.5, c.aim);
    c.tuck += ((c.mode === "dart" ? 1 : 0) - c.tuck) * Math.min(1, dt * 10);
    c.phase += dt * TAU * (c.mode === "hover" ? 3.4 : 2.2) * t.wingbeat * (1 - 0.85 * c.tuck);
  },
  startle(c, dx, dy, k, f) { c.mode = "dart"; c.aim = f.heading + c.bias * f.tuning.spread; c.until = f.time + 0.25 + 0.3 * k; c.startledUntil = c.until; },
  draw(c, pen) {
    const p = pen.ink, span = c.span, flap = Math.pow(0.5 + 0.5 * Math.cos(c.phase), 0.8);
    const open = Math.max(0.3, (0.55 + 0.45 * flap) * (1 - 0.5 * c.tuck));
    const frame = { x: c.x, y: c.y, heading: c.heading, span, depth: c.depth, id: c.id }, root = 0.06, reach = 0.5;
    pen.shape(frame, 0.66, (u, v) => {
      const av = Math.abs(v);
      const hd = Math.hypot(u - 0.13, v) / 0.1;
      if (hd <= 1) {
        if (hd > 0.82) return ink(p, ...OWL_RIM, DARK);
        if (av < 0.014 && u > 0.12 && u < 0.2) return ink(p, 170, 140, 96, DARK, "v");
        return ink(p, ...OWL_FACE, PLAIN);
      }
      if (u > 0.19 && u < 0.26 && Math.abs(av - 0.06) < 0.022 - (u - 0.19) * 0.28) return ink(p, ...OWL_RIM, DARK, "^");
      if (inEllipse(u, v, -0.06, 0, 0.16, 0.085)) return frac(u * 16) < 0.22 && av < 0.07 ? ink(p, ...OWL_BAR, DARK, "v") : ink(p, ...OWL, FUR, "%8");
      if (u < -0.18 && u > -0.34 && av < 0.05 + 0.025 * ((-0.18 - u) / 0.16)) return frac(u * 14) < 0.3 ? ink(p, ...OWL_BAR, DARK) : ink(p, ...OWL, PLAIN);
      if (av < root) return false;
      const sv = (av - root) / (reach * open);
      if (sv > 1) return false;
      const lead = 0.12 - 0.04 * sv - 0.06 * sv * sv, trailEdge = -0.18 + 0.08 * sv + 0.012 * Math.cos(sv * TAU * 6);
      const tipLead = sv > 0.8 ? lerp(lead, trailEdge + 0.03, Math.pow((sv - 0.8) / 0.2, 1.6)) : lead;
      if (u > tipLead || u < trailEdge) return false;
      const q = (u - trailEdge) / (tipLead - trailEdge);
      if (sv > 0.84 && q < 0.9 && frac(q * 5) < 0.2) return false;
      if (q > 0.6 && sv < 0.7) return ink(p, ...OWL_COVERT, PLAIN);
      if (frac(sv * 6) < 0.16 && q < 0.6) return ink(p, ...OWL_BAR, DARK);
      return ink(p, OWL[0] * (0.86 + 0.18 * q), OWL[1] * (0.86 + 0.18 * q), OWL[2] * (0.86 + 0.18 * q), PLAIN);
    }, { light: 0.88 + 0.12 * open });
    if (0.07 * span >= pen.cw) for (const side of [-1, 1]) { pen.toWorld(frame, 0.135, 0.045 * side, owlAt); pen.spot(owlAt.x, owlAt.y, "●", [18, 12, 8], [250, 186, 58], c.depth); }
    if (c.mode === "dart") pen.shed(c.x, c.y, 0.06 * c.depth);
  },
};

/* ============================== 5. FLYING FISH (leap) ============================== */
const FF_BACK = [62, 150, 150], FF_BODY = [133, 227, 221], FF_BELLY = [224, 250, 246], FF_FIN = [160, 238, 232], FF_RAY = [92, 190, 186];
const FF_WING = { from: -1.2, to: -0.12, reach: 0.46, peak: 0.36, round: 0.45, scallop: 0.07 };
const FF_PELVIC = { from: -1.25, to: -0.35, reach: 0.2, peak: 0.4, round: 0.5, scallop: 0 };
const NUDGES = [1, 0.8, 1.2, 0.65, 1.35], MAX_TURN = 0.35, ffAt = { x: 0, y: 0 };
function launch(c, f, aim, power, steer = true) {
  const t = f.tuning;
  if (steer) aim = f.heading + clamp(turnTo(f.heading, aim), -MAX_TURN, MAX_TURN);
  const cx = Math.cos(aim), sy = Math.sin(aim), dist = c.span * rand(2.4, 3.6) * t.leap * t.speed * power;
  let len = dist;
  if (steer && t.separation > 0) {
    let best = -1;
    for (const n of NUDGES) {
      const tx = c.x + cx * dist * n, ty = c.y + sy * dist * n;
      let room = Infinity;
      for (const o of f.creatures) {
        if (o === c || Math.abs(o.depth - c.depth) > 0.2) continue;
        const ox = o.leaping ? o.toX : o.x, oy = o.leaping ? o.toY : o.y;
        room = Math.min(room, Math.hypot(tx - ox, ty - oy) / (c.span + o.span));
      }
      if (room > best) { best = room; len = dist * n; }
      if (room >= 0.6 * (t.separation / 300)) break;
    }
  }
  c.leaping = true; c.s = 0; c.dur = rand(0.42, 0.55) * Math.sqrt(t.leap) * (power > 1 ? 0.8 : 1);
  c.heading = aim; c.fromX = c.x; c.fromY = c.y; c.toX = c.x + cx * len; c.toY = c.y + sy * len;
  c.vx = (c.toX - c.fromX) / c.dur; c.vy = (c.toY - c.fromY) / c.dur;
}
function ffBody(u) {
  if (u > 0.32 || u < -0.3) return 0;
  const s = (u + 0.3) / 0.62;
  return 0.082 * Math.pow(Math.sin(Math.PI * Math.min(1, 0.08 + s * 0.98)), 0.62) * (1 - 0.25 * s);
}
const FlyingFish = {
  key: "flyingfish", label: "Flying fish", swatch: [133, 227, 221],
  defaults: { ...BASE, direction: 131, fog: 0, size: 1.2, density: 1.3, sway: 0, spread: 0, farthest: 0.35, farBias: 1.4, separation: 450, trail: 3.45, trailFade: 0.4, shimmer: 0.25, sparkle: 0.1, hop: 1, leap: 0.6, height: 1 },
  hide: ["grip"],
  controls: [["Leaping", [
    { key: "hop", label: "How often", min: 0.2, max: 4, step: 0.05, hint: "How often they leap out of the water." },
    { key: "leap", label: "Leap length", min: 0.3, max: 2.5, step: 0.05, hint: "How far each leap glides." },
    { key: "height", label: "Leap height", min: 0, max: 2.5, step: 0.05, hint: "How high each leap arcs: they draw bigger at the top." },
  ]]],
  area: 85000, scale: 1.25, speed: 80,
  trail: { light: [80, 150, 170], dark: [120, 214, 226] },
  create: (c) => ({ ...c, leaping: false, until: 0, aim: 0, s: 0, dur: 0.5, fromX: 0, fromY: 0, toX: 0, toY: 0 }),
  enter(c, f) { c.leaping = false; c.s = 0; c.vx = 0; c.vy = 0; c.aim = f.heading + c.bias * f.tuning.spread; c.heading = c.aim; c.until = f.time + rand(0, 1.5); },
  update(c, f, dt) {
    const t = f.tuning, now = f.time;
    if (!c.leaping) { c.vx = 0; c.vy = 0; f.face(c, dt, 2.5, c.aim); if (now >= c.until) launch(c, f, c.aim, 1); return; }
    c.s += dt / c.dur;
    if (c.s >= 1) {
      c.leaping = false; c.x = c.toX; c.y = c.toY; c.vx = 0; c.vy = 0;
      c.until = now + rand(0.5, 2.2) / (t.hop * t.speed); c.aim = f.heading + (c.bias + rand(-0.7, 0.7)) * t.spread;
      f.events.push({ x: c.x, y: c.y, radius: 2, amount: 0.7 * c.depth * t.trail });
      if (f.passed(c)) f.reenter(c);
      return;
    }
    c.x = lerp(c.fromX, c.toX, c.s); c.y = lerp(c.fromY, c.toY, c.s);
  },
  startle(c, dx, dy, k, f) { if (!c.leaping) { launch(c, f, Math.atan2(dy, dx), 1 + k, false); c.startledUntil = f.time + c.dur; } },
  draw(c, pen, f) {
    const t = f.tuning, s = c.leaping ? c.s : 0, arc = 4 * s * (1 - s) * t.height, span = c.span * (1 + 0.35 * arc), p = pen.ink;
    const frame = { x: c.x, y: c.y, heading: c.heading, span, depth: c.depth, id: c.id };
    const spreadK = c.leaping ? smooth(0, 0.16, s) * (1 - smooth(0.72, 1, s)) : 0, wingOpen = 0.42 + 0.58 * spreadK;
    const under = c.leaping ? 1 - smooth(0, 0.1, s) * (1 - smooth(0.9, 1, s)) : 1;
    const sway = c.leaping ? 0 : 0.03 * Math.sin(pen.t * 6 + c.id);
    pen.shape(frame, 0.66, (u, v) => {
      const av = Math.abs(v), body = ffBody(u), vv = v - sway * Math.max(0, -u) * 2;
      if (Math.abs(vv) <= body) {
        const e = Math.abs(vv) / Math.max(body, 0.001);
        if (e < 0.32) return ink(p, ...FF_BACK, DARK, "=:");
        if (e > 0.82) return ink(p, ...FF_BELLY, LIGHT, "o.");
        return ink(p, FF_BODY[0] * (0.9 + 0.12 * e), FF_BODY[1] * (0.9 + 0.12 * e), FF_BODY[2] * (0.9 + 0.12 * e), SHINE);
      }
      if (u < -0.28 && u > -0.46) {
        const tt = (-0.28 - u) / 0.18, fork = 0.018 + 0.11 * tt * (v > 0 ? 1.15 : 0.9);
        if (Math.abs(Math.abs(vv) - fork) < 0.024 * (1 - 0.4 * tt) + 0.006) return ink(p, ...FF_FIN, SOFT, ":.");
        if (Math.abs(vv) < fork && tt < 0.3) return ink(p, ...FF_FIN, SOFT, ".");
      }
      const m = av / wingOpen;
      if (inLobe(FF_WING, u - 0.12, m)) {
        const { t: wt, r } = lobeHit;
        if (frac(wt * 8) < 0.16) return ink(p, ...FF_RAY, LINE, strokeGlyph(c.heading + (v > 0 ? 1 : -1) * (Math.PI / 2 + 0.4)));
        return r > 0.88 ? ink(p, ...FF_RAY, SOFT, ".") : ink(p, ...FF_FIN, SOFT, ".:");
      }
      if (inLobe(FF_PELVIC, u + 0.1, av / (0.4 + 0.6 * wingOpen))) return ink(p, ...FF_FIN, SOFT, ".");
      return false;
    }, { light: 0.9 + 0.1 * (1 - under) + 0.1 * arc, fog: Math.min(0.95, (1 - c.depth) * t.fog + 0.22 * under) });
    if (0.06 * span >= pen.cw) for (const side of [-1, 1]) { pen.toWorld(frame, 0.24, 0.032 * side, ffAt); pen.spot(ffAt.x, ffAt.y, "●", [10, 22, 24], [230, 250, 250], c.depth); }
  },
};

/* ============================== 6. EAGLE (slow wingbeat, corner to corner) ============================== */
const EG_ROOT = 0.05, EG_WRIST = 0.25, EG_TIP = 0.54;
const EG_WHITE = [236, 238, 246], EG_FLIGHT = [150, 158, 180], EG_PRIMARY = [112, 120, 144], EG_HEAD = [252, 252, 255], EG_GOLD = [240, 190, 70];
const wing = { arm: 1, hand: 1, sweep: 0, lift: 0 }, egHit = { s: 0, q: 0 }, egMap = { u: 0, v: 0 }, egAt = { x: 0, y: 0 };
const DOWN_SHARE = 0.6, OPEN_A = 0.85, CLOSED_A = -0.6;
function evenFlap(c) { const e = Math.pow(0.5 + 0.5 * Math.cos(c.phase), 0.8), k = Math.max(0.12, 0.25 + 0.75 * (e * (1 - c.glide) + c.glide)); wing.arm = k; wing.hand = k; wing.sweep = 0; wing.lift = 0; }
function foldFlap(c) {
  const k = frac(c.phase / TAU), ease = (x) => 0.5 - 0.5 * Math.cos(Math.PI * x);
  let a, sweep, bend;
  if (k < DOWN_SHARE) { const x = k / DOWN_SHARE; a = lerp(OPEN_A, CLOSED_A, ease(x)); sweep = -0.12 * Math.sin(Math.PI * x); bend = 0; wing.lift = Math.sin(Math.PI * x); }
  else { const x = (k - DOWN_SHARE) / (1 - DOWN_SHARE); a = lerp(CLOSED_A, OPEN_A, ease(x)); sweep = 1.05 * Math.sin(Math.PI * x); bend = 0.45 * Math.sin(Math.PI * x); wing.lift = 0; }
  const g = c.glide; a = lerp(a, 0.1, g); wing.sweep = lerp(sweep, 0, g); wing.arm = Math.cos(a);
  wing.hand = Math.max(0.2, Math.cos(a + Math.sign(a || 1) * bend * (1 - g))); wing.lift *= 1 - g;
}
function wingSpace(u, v) {
  const wristV = EG_ROOT + (EG_WRIST - EG_ROOT) * wing.arm, pu = 0.03, du = u - pu, dv = v - wristV;
  const cs = Math.cos(wing.sweep), sn = Math.sin(wing.sweep), out = -du * sn + dv * cs;
  if (v <= wristV || out < 0) { egMap.u = u; egMap.v = EG_ROOT + (v - EG_ROOT) / wing.arm; }
  else { egMap.u = pu + du * cs + dv * sn; egMap.v = EG_WRIST + out / wing.hand; }
  return egMap;
}
function inEagleWing(u, v) {
  if (v < EG_ROOT || v > EG_TIP) return false;
  const s = (v - EG_ROOT) / (EG_TIP - EG_ROOT), lead = 0.13 + 0.02 * s - 0.07 * s * s;
  let trail = -0.115 + 0.025 * s; if (s < 0.74) trail += 0.012 * (0.5 + 0.5 * Math.cos(s * TAU * 8));
  const back = s > 0.7 ? lerp(trail, lead - 0.02, Math.pow((s - 0.7) / 0.3, 1.5)) : trail;
  if (u > lead || u < back) return false;
  const q = (u - back) / (lead - back);
  if (s > 0.74 && q < 0.94 && frac(q * 6) < 0.26) return false;
  egHit.s = s; egHit.q = q; return true;
}
const Eagle = {
  key: "eagles", label: "Eagle", swatch: [230, 233, 242],
  defaults: { ...BASE, detail: 1.7, density: 0.75, speed: 1.4, sway: 0, spread: 0, farthest: 0.35, farBias: 1.3, grip: 3, separation: 150, trail: 0, shimmer: 0.1, sparkle: 0.04, wingbeat: 0.85, glide: 1.6, foldFlap: false },
  controls: [["Flight", [
    { key: "wingbeat", label: "Wingbeat", min: 0.3, max: 2.5, step: 0.05, hint: "How fast they flap." },
    { key: "glide", label: "Glide", min: 0, max: 4, step: 0.05, hint: "How often they stop flapping and soar." },
    { key: "foldFlap", label: "Folding flap", toggle: true, hint: "Off: the wings open and close evenly from the body. On: a slow downstroke and a quick upstroke that folds the wings back at the wrist." },
  ]]],
  area: 60000, scale: 1.5, speed: 82,
  trail: { light: [150, 152, 170], dark: [200, 204, 226] },
  create: (c) => ({ ...c, phase: rand(0, TAU), pace: 0.8 + 0.4 * hash(c.id, 5, 9), glide: 0, glideUntil: 0 }),
  update(c, f, dt) {
    const t = f.tuning, now = f.time, sp = f.cruise(c), aim = f.heading + c.bias * t.spread;
    f.begin(); f.steer(c, aim, sp, t.grip); f.separate(c, t.separation, 0.45); f.move(c, dt, sp * 1.6);
    if (f.passed(c)) f.reenter(c);
    f.face(c, dt, 2, aim);
    if (c.glide < 0.5 && now > c.glideUntil && Math.random() < 0.25 * t.glide * dt) c.glideUntil = now + rand(1, 2.5);
    c.glide += ((now < c.glideUntil ? 1 : 0) - c.glide) * Math.min(1, dt * 3);
    c.phase += dt * TAU * 1.25 * t.wingbeat * c.pace * (1 - 0.92 * c.glide);
  },
  draw(c, pen, f) {
    if (f.tuning.foldFlap) foldFlap(c); else evenFlap(c);
    const span = c.span * (1 + 0.025 * wing.lift), p = pen.ink;
    const frame = { x: c.x, y: c.y, heading: c.heading, span, depth: c.depth, id: c.id };
    for (const side of [-1, 1]) {
      pen.lineBody(frame, -0.12, 0.03 * side, -0.2, 0.042 * side, EG_GOLD);
      pen.lineBody(frame, -0.2, 0.042 * side, -0.215, 0.06 * side, EG_GOLD);
    }
    pen.shape(frame, 0.68, (u, v) => {
      const av = Math.abs(v);
      if (inEllipse(u, av, 0.215, 0, 0.075, 0.048)) return u > 0.27 ? ink(p, ...EG_GOLD, PLAIN, "@") : ink(p, ...EG_HEAD, LIGHT, "o.");
      if (u > 0.27 && u < 0.32 && av < 0.022 - (u - 0.27) * 0.3) return ink(p, ...EG_GOLD, PLAIN, "v");
      if (inEllipse(u, av, 0.0, 0, 0.17, 0.062)) return frac(u * 14) < 0.2 ? ink(p, ...EG_FLIGHT, DARK, "v") : ink(p, ...EG_WHITE);
      if (u < -0.14 && u > -0.38) { const tt = (-0.14 - u) / 0.24; if (av < 0.048 + 0.07 * tt && !(u < -0.34 && frac(av * 40) < 0.3)) return ink(p, ...EG_WHITE, PLAIN, "|="); }
      if (av <= EG_ROOT) return false;
      const { u: wu, v: wv } = wingSpace(u, av);
      if (!inEagleWing(wu, wv)) return false;
      if (egHit.s > 0.74) return ink(p, ...EG_PRIMARY, DARK);
      if (egHit.q < 0.42) return ink(p, ...EG_FLIGHT, DARK, "=#");
      const k = 0.9 + 0.1 * egHit.q;
      return ink(p, EG_WHITE[0] * k, EG_WHITE[1] * k, EG_WHITE[2] * k, PLAIN);
    }, { light: 0.82 + 0.18 * wing.arm });
    if (0.064 * span >= pen.cw * 1.2) {
      const off = Math.max(0.026, pen.cw / span);
      for (const side of [-1, 1]) { pen.toWorld(frame, 0.225, off * side, egAt); pen.spot(egAt.x, egAt.y, "●", [26, 18, 8], EG_GOLD, c.depth); }
    }
  },
};

/* ============================== 7. RABBIT (hop bursts, bolt on tap) ============================== */
const RB = [248, 199, 181], RB_SHADE = [206, 150, 132], RB_EAR = [244, 150, 156], RB_TAIL = [255, 250, 246];
const rbAt = { x: 0, y: 0 };
const Rabbit = {
  key: "rabbits", label: "Rabbit", swatch: [248, 199, 181],
  defaults: { ...BASE, direction: 0, detail: 1.7, fog: 0.12, density: 1.6, sway: 0, spread: 0, farthest: 0.3, farBias: 0.8, grip: 3, separation: 420, trail: 1.2, trailFade: 0.35, shimmer: 0.1, sparkle: 0.03, burst: 1, rest: 1, legSpeed: 1, scare: 0.6 },
  controls: [["Hopping", [
    { key: "burst", label: "Burst length", min: 0.2, max: 4, step: 0.05, hint: "How long each run of hops lasts." },
    { key: "rest", label: "Pause length", min: 0, max: 4, step: 0.05, hint: "How long they sit between runs. 0 means they never stop." },
    { key: "legSpeed", label: "Hop speed", min: 0.2, max: 3, step: 0.05, hint: "How quickly each hop repeats." },
    { key: "scare", label: "Scare", min: 0, max: 3, step: 0.05, hint: "How fast and far rabbits bolt away when you tap near them." },
  ]]],
  area: 80000, scale: 1.15, speed: 95,
  trail: { light: [176, 146, 104], dark: [226, 190, 168] },
  create: (c) => ({ ...c, running: true, until: 0, gait: rand(0, TAU), hop: 0, alarm: 0, fleeDir: 0, fleeSpeed: 0, fleeFrom: 0, lastBeat: 0 }),
  enter(c, f) { c.running = true; c.until = f.time + rand(0.3, 1.2); c.heading = f.course; },
  update(c, f, dt) {
    const t = f.tuning, now = f.time;
    if (now >= c.until) { c.running = !c.running || t.rest <= 0; c.until = now + (c.running ? rand(0.5, 1.6) * t.burst : rand(0.3, 1.4) * t.rest); }
    const sp = f.cruise(c), aim = f.heading + c.bias * t.spread, fleeing = now < c.startledUntil;
    const k = fleeing ? (now - c.fleeFrom) / (c.startledUntil - c.fleeFrom) : 1, dir = fleeing ? c.fleeDir : aim;
    f.begin();
    if (fleeing) f.steer(c, c.fleeDir, Math.max(sp, c.fleeSpeed * (1 - k * k)), 8); else f.steer(c, aim, c.running ? sp : 0, t.grip * 2);
    f.separate(c);
    const v = f.move(c, dt, fleeing ? Math.max(sp * 2, c.fleeSpeed) : sp * 2);
    if (f.passed(c)) f.reenter(c);
    const rate = (fleeing ? 10 : 3) * dt;
    c.heading += clamp(turnTo(c.heading, v > 8 ? Math.atan2(c.vy, c.vx) : dir), -rate, rate);
    c.hop += ((v > 12 ? 1 : 0) - c.hop) * Math.min(1, dt * 8);
    c.gait += (dt * Math.max(v, 30 * c.hop) * t.legSpeed) / Math.max(4, c.span * 0.32);
    c.alarm = Math.max(0, c.alarm - dt * 0.7);
    const beat = Math.floor(c.gait / TAU);
    if (beat !== c.lastBeat) { c.lastBeat = beat; if (c.hop > 0.5) f.events.push({ x: c.x, y: c.y + c.span * 0.17, radius: 0, amount: 0.5 * c.depth * t.trail }); }
  },
  startle(c, dx, dy, k, f) {
    const t = f.tuning; if (t.scare <= 0) return;
    c.fleeDir = Math.atan2(dy, dx) + rand(-0.35, 0.35); c.fleeSpeed = f.cruise(c) * (2.5 + 3 * k) * t.scare; c.fleeFrom = f.time;
    c.startledUntil = f.time + (1 + 1.5 * k) * Math.sqrt(t.scare);
    c.vx = Math.cos(c.fleeDir) * c.fleeSpeed; c.vy = Math.sin(c.fleeDir) * c.fleeSpeed; c.running = true; c.until = c.startledUntil + rand(0.3, 1); c.alarm = 1;
  },
  draw(c, pen) {
    const p = pen.ink, cosH = Math.cos(c.heading), flip = cosH < 0 ? -1 : 1;
    const tilt = clamp(Math.atan2(Math.sin(c.heading), Math.abs(cosH)), -0.6, 0.6) * 0.35;
    const k = frac(c.gait / TAU), air = c.hop * Math.sin(Math.PI * k), st = c.hop * Math.sin(TAU * k - 0.4);
    const lift = c.span * 0.16 * air, twitch = (1 - c.hop) * 0.05 * Math.sin(pen.t * 9 + c.id) * (hash(c.id, Math.floor(pen.t * 0.7), 2) > 0.6 ? 1 : 0);
    const frame = { x: c.x, y: c.y - lift, heading: flip > 0 ? tilt : Math.PI - tilt, span: c.span * (1 + 0.08 * air), depth: c.depth, id: c.id };
    const earBack = 0.35 + 0.35 * air + 0.25 * c.alarm, eax = -Math.sin(earBack), eay = -Math.cos(earBack);
    pen.shape(frame, 0.56, (u, vRaw) => {
      const v = vRaw * flip;
      for (const [ox, oy, sh] of [[0.13, -0.12, 1], [0.105, -0.11, 0.82]]) {
        const ex = ox + eax * 0.24 * (sh === 1 ? 1 : 0.94), ey = oy + eay * 0.24 + twitch * (sh === 1 ? 1 : -1);
        const d = segDist(u, v, ox, oy, ex, ey), tt = segHit.t;
        if (d < 0.034 * (1 - 0.25 * tt) + 0.004 * Math.sin(Math.PI * tt)) return d < 0.014 && tt > 0.12 && tt < 0.85 && sh === 1 ? ink(p, ...RB_EAR, LIGHT, "o") : ink(p, RB[0] * sh, RB[1] * sh, RB[2] * sh, FUR, "8%");
      }
      if (inEllipse(u, v, 0.17, -0.07 + 0.02 * st, 0.09, 0.072)) return u > 0.24 && v > -0.06 ? ink(p, ...RB_EAR, LIGHT, ".") : ink(p, ...RB, FUR, "%8");
      if (Math.hypot(u + 0.28 + 0.03 * st, v + 0.01) < 0.048) return ink(p, ...RB_TAIL, LIGHT, "*@");
      const bodyA = 0.2 * (1 + 0.14 * st), bodyB = 0.125 * (1 - 0.1 * st);
      if (inEllipse(u, v, -0.05, 0.02, bodyA, bodyB) || Math.hypot(u + 0.15 + 0.04 * st, v - 0.05) < 0.12) {
        if (v > 0.08) return ink(p, ...RB_SHADE, FUR, "8#");
        return speckle(u, v, 0.05, 0.012, c.id) ? ink(p, ...RB_SHADE, FUR) : ink(p, ...RB, FUR, "%8");
      }
      const footX = -0.14 - 0.12 * Math.max(0, st), footY = 0.16 + 0.02 * air;
      if (inEllipse(u, v, footX, footY, 0.1, 0.028)) return ink(p, ...RB_SHADE, FUR, "=");
      const pawX = 0.1 + 0.09 * Math.max(0, -st) + 0.06 * air, pawY = 0.17 - 0.03 * air;
      if (segDist(u, v, 0.08, 0.08, pawX, pawY) < 0.026) return ink(p, ...RB_SHADE, FUR, "|");
      return false;
    }, { light: 1 + 0.1 * air });
    if (0.07 * c.span >= pen.cw) { pen.toWorld(frame, 0.2, -0.09 * flip, rbAt); pen.spot(rbAt.x, rbAt.y, "●", [22, 12, 10], [255, 240, 232], c.depth); }
  },
};

/* ============================== app ============================== */
export const ANIMALS = { moths: Moth, rabbits: Rabbit, turtles: Turtle, squid: Squid, owls: Owl, flyingfish: FlyingFish, eagles: Eagle };
const STEP = 1 / 60, MAX_STEPS = 4;
const pick = (a) => (typeof a === "string" ? ANIMALS[a] : a);

export class WildField {
  constructor(canvas, { animal = "moths", count, theme = "dark", tuning } = {}) {
    this.canvas = canvas; this.count = count; this.raf = 0; this.last = 0; this.acc = 0; this.visible = true; this.disposed = false;
    this.animal = pick(animal); this.tuning = { ...this.animal.defaults, ...tuning };
    this.flock = new Flock(this.animal, this.tuning, count); this.renderer = new Renderer(canvas, this.tuning);
    this.renderer.setFontFamily(getComputedStyle(canvas).fontFamily); this.renderer.setAnimal(this.animal, this.tuning); this.renderer.setTheme(theme);
    this.frame = (now) => {
      const dt = Math.min(0.1, (now - this.last) / 1000); this.last = now; this.acc += dt;
      let n = 0; while (this.acc >= STEP && n < MAX_STEPS) { this.flock.step(STEP); this.acc -= STEP; n++; }
      if (n === MAX_STEPS) this.acc = 0;
      this.renderer.render(this.flock, dt); this.raf = requestAnimationFrame(this.frame);
    };
    this.onMotion = () => { if (this.reduced.matches) { cancelAnimationFrame(this.raf); this.drawStill(); } else this.schedule(); };
    this.onPointer = (e) => {
      if (this.reduced.matches || e.target !== this.canvas) return;
      const r = this.canvas.getBoundingClientRect(); this.flock.startle(e.clientX - r.left, e.clientY - r.top);
    };
    this.reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.resizeObserver = new ResizeObserver(() => this.resize()); this.resizeObserver.observe(canvas);
    this.io = new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; this.schedule(); }); this.io.observe(canvas);
    this.reduced.addEventListener("change", this.onMotion);
    window.addEventListener("pointerdown", this.onPointer, { passive: true });
    this.resize();
    if (document.fonts) document.fonts.load(`600 16px ${getComputedStyle(canvas).fontFamily}`).then(() => { if (!this.disposed && this.reduced.matches) this.drawStill(); });
    this.schedule();
  }
  setAnimal(a, tuning) {
    this.animal = pick(a); this.tuning = { ...this.animal.defaults, ...tuning };
    this.flock = new Flock(this.animal, this.tuning, this.count); this.renderer.setAnimal(this.animal, this.tuning); this.resize();
  }
  set(key, value) {
    this.tuning[key] = value;
    if (key === "detail") this.resize(); else if (key === "hueShift" || key === "grid") this.renderer.restyle();
    if (this.reduced.matches) this.drawStill();
  }
  resize() {
    const r = this.canvas.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.resize(r.width, r.height, dpr); this.flock.resize(r.width, r.height);
    if (this.reduced.matches) this.drawStill();
  }
  schedule() {
    cancelAnimationFrame(this.raf);
    if (this.disposed || !this.visible || this.reduced.matches) return;
    this.last = performance.now(); this.raf = requestAnimationFrame(this.frame);
  }
  destroy() {
    this.disposed = true; cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect(); this.io.disconnect();
    this.reduced.removeEventListener("change", this.onMotion); window.removeEventListener("pointerdown", this.onPointer);
  }
  drawStill() { if (this.flock.time < 4) for (let i = 0; i < 240; i++) this.flock.step(STEP); this.renderer.render(this.flock, STEP); }
}
