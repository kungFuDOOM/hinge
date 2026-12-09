import * as THREE from 'three';

/* Canvas textures. radialTexture / bulletHoleTexture are adapted from BVS src/render/textures.js. */
function canvas(w, h = w) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return [c, c.getContext('2d')];
}

function toTexture(c, srgb = true) {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/** Deterministic PRNG so placeholder art is identical every load. */
export function seeded(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}

export function radialTexture(stops, size = 128) {
  const [c, ctx] = canvas(size);
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [at, col] of stops) g.addColorStop(at, col);
  ctx.fillStyle = g; ctx.fillRect(0, 0, size, size);
  return toTexture(c, false);
}

export function smokeTexture() {
  const size = 64, [c, ctx] = canvas(size), rnd = seeded(909);
  for (let i = 0; i < 26; i++) {
    const x = 16 + rnd() * 32, y = 16 + rnd() * 32, r = 8 + rnd() * 16;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(220,220,220,.35)'); g.addColorStop(1, 'rgba(220,220,220,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, size, size);
  }
  return toTexture(c, false);
}

export function bulletHoleTexture() {
  const [c, ctx] = canvas(64);
  const rng = seeded(77);
  const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  g.addColorStop(0, 'rgba(0,0,0,.95)'); g.addColorStop(0.25, 'rgba(10,8,6,.85)');
  g.addColorStop(0.5, 'rgba(60,50,40,.35)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 64, 64);
  ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.lineWidth = 1;
  for (let i = 0; i < 6; i++) {
    const a = rng() * Math.PI * 2, r = 8 + rng() * 14;
    ctx.beginPath(); ctx.moveTo(32 + Math.cos(a) * 4, 32 + Math.sin(a) * 4);
    ctx.lineTo(32 + Math.cos(a + rng() * 0.4) * r, 32 + Math.sin(a + rng() * 0.4) * r); ctx.stroke();
  }
  return toTexture(c, false);
}

/** Subtle tiling grid so speed reads on greybox floors and walls. */
export function gridTexture(base, line, size = 256, cells = 4) {
  const [c, ctx] = canvas(size);
  ctx.fillStyle = base; ctx.fillRect(0, 0, size, size);
  const rnd = seeded(5);
  for (let i = 0; i < 900; i++) {
    ctx.fillStyle = `rgba(${rnd() < 0.5 ? '0,0,0' : '255,255,255'},${rnd() * 0.05})`;
    ctx.fillRect(rnd() * size, rnd() * size, 2 + rnd() * 6, 2 + rnd() * 6);
  }
  ctx.strokeStyle = line; ctx.lineWidth = 2;
  for (let i = 0; i <= cells; i++) {
    const p = (i * size) / cells;
    ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, size); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(size, p); ctx.stroke();
  }
  const t = toTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/*
 * Signage (design doc 14): THEN is legible text, NOW is the same plate with a glyph scramble.
 * The invented NOW glyphs are stroked from a small seeded stroke set, so nothing reads as a
 * real script.
 */
function glyph(ctx, rnd, x, y, s) {
  ctx.beginPath();
  const n = 2 + ((rnd() * 3) | 0);
  for (let i = 0; i < n; i++) {
    const kind = (rnd() * 4) | 0;
    const ax = x + rnd() * s, ay = y + rnd() * s;
    if (kind === 0) { ctx.moveTo(ax, y); ctx.lineTo(ax, y + s); }
    else if (kind === 1) { ctx.moveTo(x, ay); ctx.lineTo(x + s, ay); }
    else if (kind === 2) { ctx.moveTo(x, y + s); ctx.lineTo(x + s, y); }
    else { ctx.moveTo(ax + s * 0.25, ay); ctx.arc(ax, ay, s * 0.25, 0, Math.PI * (1 + rnd())); }
  }
  ctx.stroke();
}

export function signTexture(lines, timeline, seed = 1) {
  const W = 512, H = 256, [c, ctx] = canvas(W, H);
  const then = timeline === 'then';
  ctx.fillStyle = then ? '#e9dcc0' : '#3a4447';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = then ? '#1f4fa8' : '#6f8a86';
  ctx.lineWidth = 10; ctx.strokeRect(8, 8, W - 16, H - 16);
  if (then) {
    ctx.fillStyle = '#1b2f6b';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const size = lines.length > 2 ? 44 : 54;
    ctx.font = `900 ${size}px "Arial Narrow", Arial, sans-serif`;
    lines.forEach((t, i) => ctx.fillText(t, W / 2, H / 2 + (i - (lines.length - 1) / 2) * size * 1.15, W - 50));
  } else {
    const rnd = seeded(seed * 131 + 7);
    ctx.strokeStyle = '#b9d8d2'; ctx.lineWidth = 5; ctx.lineCap = 'round';
    const rows = lines.length, size = rows > 2 ? 40 : 50;
    for (let r = 0; r < rows; r++) {
      const count = Math.min(12, Math.max(4, lines[r].length * 0.6)) | 0;
      const y = H / 2 + (r - (rows - 1) / 2) * size * 1.25 - size / 2;
      const x0 = W / 2 - (count * size * 0.85) / 2;
      for (let i = 0; i < count; i++) glyph(ctx, rnd, x0 + i * size * 0.85, y, size * 0.7);
    }
    // ash streaks
    for (let i = 0; i < 40; i++) { ctx.fillStyle = `rgba(20,24,24,${rnd() * 0.25})`; ctx.fillRect(rnd() * W, rnd() * H, 2 + rnd() * 40, 2 + rnd() * 6); }
  }
  return toTexture(c);
}

/** Hazard stripes for the denial-test pad (shared by both timelines). */
export function hazardTexture() {
  const [c, ctx] = canvas(128);
  ctx.fillStyle = '#1a1a1a'; ctx.fillRect(0, 0, 128, 128);
  ctx.fillStyle = '#e8b021';
  for (let i = -128; i < 256; i += 32) { ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i + 16, 0); ctx.lineTo(i + 16 - 128, 128); ctx.lineTo(i - 128, 128); ctx.fill(); }
  const t = toTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function hash2(x, y) { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); }

/** Periodic value noise, n cells per tile. */
export function vnoise(u, v, n) {
  const x = u * n, y = v * n, i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
  const w = (a) => a * a * (3 - 2 * a), c = (a, b) => hash2(((a % n) + n) % n, ((b % n) + n) % n);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(c(i, j), c(i + 1, j), w(fx)), THREE.MathUtils.lerp(c(i, j + 1), c(i + 1, j + 1), w(fx)), w(fy));
}

/** Tiling tangent-space normal map from a periodic height function h(u, v) on [0,1)^2. */
export function detailNormal(size, h, strength) {
  const H = new Float32Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) H[y * size + x] = h(x / size, y / size);
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const at = (i, j) => H[((j + size) % size) * size + ((i + size) % size)];
    const dx = (at(x + 1, y) - at(x - 1, y)) * strength, dy = (at(x, y + 1) - at(x, y - 1)) * strength;
    const l = Math.hypot(dx, dy, 1), k = (y * size + x) * 4;
    data[k] = (-dx / l * 0.5 + 0.5) * 255; data[k + 1] = (-dy / l * 0.5 + 0.5) * 255; data[k + 2] = (1 / l * 0.5 + 0.5) * 255; data[k + 3] = 255;
  }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
  t.anisotropy = 8; t.colorSpace = THREE.NoColorSpace; t.needsUpdate = true;
  return t;
}
