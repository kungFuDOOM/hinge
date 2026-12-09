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
  t.generateMipmaps = true;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.anisotropy = 8;
  return t;
}

/** Deterministic PRNG so placeholder art is identical every load. */
export function seeded(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}

const fract = (x) => x - Math.floor(x);
const hash2 = (x, y) => fract(Math.sin(x * 127.1 + y * 311.7) * 43758.5453123);

/** Periodic 2D value noise with `n` cells per tile. */
function pnoise(u, v, n) {
  const x = u * n, y = v * n;
  const i = Math.floor(x), j = Math.floor(y);
  const fx = x - i, fy = y - j;
  const wx = fx * fx * (3 - 2 * fx), wy = fy * fy * (3 - 2 * fy);
  const c = (a, b) => hash2(((a % n) + n) % n, ((b % n) + n) % n);
  return THREE.MathUtils.lerp(
    THREE.MathUtils.lerp(c(i, j), c(i + 1, j), wx),
    THREE.MathUtils.lerp(c(i, j + 1), c(i + 1, j + 1), wx),
    wy,
  );
}

/** Periodic 2D Worley/cellular distance (F1) for skin pores & micro-cells. */
function worley(u, v, n) {
  const x = u * n, y = v * n;
  const ix = Math.floor(x), iy = Math.floor(y);
  let d2 = 9.0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ((ix + dx) % n + n) % n;
      const cy = ((iy + dy) % n + n) % n;
      const px = ix + dx + 0.15 + 0.7 * hash2(cx * 1.3 + 7.1, cy * 2.1 + 3.7);
      const py = iy + dy + 0.15 + 0.7 * hash2(cx * 2.7 + 19.3, cy * 1.7 + 11.9);
      const ddx = px - x, ddy = py - y;
      const dist = ddx * ddx + ddy * ddy;
      if (dist < d2) d2 = dist;
    }
  }
  return Math.sqrt(d2);
}

function buildNormalTexture(height, size, strength, anisotropy = 8) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1 + size) % size) * size;
    const yp = ((y + 1) % size) * size;
    const y0 = y * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (height[y0 + xp] - height[y0 + xm]) * strength;
      const dy = (height[yp + x] - height[ym + x]) * strength;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const k = (y0 + x) * 4;
      data[k] = ((-dx * inv) * 0.5 + 0.5) * 255;
      data[k + 1] = ((-dy * inv) * 0.5 + 0.5) * 255;
      data[k + 2] = ((inv) * 0.5 + 0.5) * 255;
      data[k + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = anisotropy;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

function buildDataTexture(data, size, anisotropy = 8) {
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = anisotropy;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

/**
 * Procedural human skin micro-detail maps (512x512 max).
 * normalMap: pores + crisscross epidermal skin ridges/micro-creases.
 * detailMap: R = melanin/capillary mottle, G = pore/crease micro-AO, B = micro-roughness.
 */
export function skinDetailMaps(size = 512) {
  const h = new Float32Array(size * size);
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      // Cellular epidermal micro-relief + fine pores at cell intersections
      const cellA = worley(u, v, 36);
      const poreB = worley(u + 0.13, v + 0.27, 64);
      const porePit = Math.max(0, 1 - poreB * 3.1) ** 2;
      // Subtle crisscross skin tension lines
      const line1 = Math.abs(Math.sin((u * 18 + v * 12 + pnoise(u, v, 8) * 0.6) * Math.PI * 2));
      const line2 = Math.abs(Math.sin((u * 14 - v * 20 + pnoise(u + 0.4, v, 8) * 0.6) * Math.PI * 2));
      const crease = Math.min(line1, line2);
      const micro = 0.55 * pnoise(u, v, 16) + 0.3 * pnoise(u, v, 32) + 0.15 * pnoise(u, v, 64);
      const height = 0.35 * (1 - Math.min(1, cellA * 1.4)) + 0.25 * crease - 0.52 * porePit + 0.2 * micro;
      h[idx] = height;

      const mottle = 0.5 * pnoise(u, v, 6) + 0.35 * pnoise(u, v, 13) + 0.15 * pnoise(u, v, 29);
      const ao = THREE.MathUtils.clamp(1.0 - porePit * 0.36 - (1.0 - crease) * 0.14, 0.54, 1.0);
      const rough = THREE.MathUtils.clamp(0.36 + (1.0 - crease) * 0.14 + porePit * 0.22 + (mottle - 0.5) * 0.18, 0.26, 0.72);
      const k = idx * 4;
      rgba[k] = Math.round(mottle * 255);
      rgba[k + 1] = Math.round(ao * 255);
      rgba[k + 2] = Math.round(rough * 255);
      rgba[k + 3] = 255;
    }
  }
  return {
    normalMap: buildNormalTexture(h, size, 2.05, 16),
    detailMap: buildDataTexture(rgba, size, 16),
  };
}

/**
 * Procedural tactical ripstop / diagonal 2x2 twill fabric maps (512x512).
 * normalMap: warp/weft yarn weave + periodic ripstop grid threads.
 * detailMap: R = weave valley AO, G = thread heather variation, B = fabric roughness.
 */
export function fabricWeaveMaps(size = 512) {
  const h = new Float32Array(size * size);
  const rgba = new Uint8Array(size * size * 4);
  const threads = 48; // 48 threads per tile (cleanly resolves without aliasing)
  const ripStep = 12; // reinforced ripstop thread every 12 yarns
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const gx = u * threads, gy = v * threads;
      const ix = Math.floor(gx), iy = Math.floor(gy);
      const fx = gx - ix, fy = gy - iy;
      // 2x2 twill phase shift + plain weave thread domes
      const twill = ((ix + iy) & 3) < 2 ? 1 : 0;
      const warp = Math.sin(fx * Math.PI);
      const weft = Math.sin(fy * Math.PI);
      const yarn = twill ? (0.72 * warp + 0.28 * weft) : (0.28 * warp + 0.72 * weft);
      const ripX = (ix % ripStep) === 0 ? Math.sin(fx * Math.PI) * 0.46 : 0;
      const ripY = (iy % ripStep) === 0 ? Math.sin(fy * Math.PI) * 0.46 : 0;
      const slub = pnoise(u, v, 24) * 0.14 + pnoise(u, v, 48) * 0.08;
      const height = yarn * 0.68 + Math.max(ripX, ripY) + slub;
      h[idx] = height;

      const ao = THREE.MathUtils.clamp(0.70 + yarn * 0.28 + Math.max(ripX, ripY) * 0.14, 0.52, 1.0);
      const heather = 0.5 * pnoise(u, v, 12) + 0.35 * pnoise(u, v, 28) + 0.15 * yarn;
      const rough = THREE.MathUtils.clamp(0.78 + (1.0 - yarn) * 0.15 + (heather - 0.5) * 0.08, 0.66, 0.98);
      const k = idx * 4;
      rgba[k] = Math.round(ao * 255);
      rgba[k + 1] = Math.round(THREE.MathUtils.clamp(heather, 0, 1) * 255);
      rgba[k + 2] = Math.round(rough * 255);
      rgba[k + 3] = 255;
    }
  }
  return {
    normalMap: buildNormalTexture(h, size, 1.85, 16),
    detailMap: buildDataTexture(rgba, size, 16),
  };
}

/**
 * Procedural pebbled synthetic leather / suede maps (256x256) for glove fallback & cuffs.
 */
export function leatherGrainMaps(size = 256) {
  const h = new Float32Array(size * size);
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const pebble = 1.0 - Math.min(1.0, worley(u, v, 28) * 1.45);
      const micro = pnoise(u, v, 48);
      const height = pebble * 0.72 + micro * 0.28;
      h[idx] = height;
      const k = idx * 4;
      rgba[k] = Math.round(THREE.MathUtils.clamp(0.72 + pebble * 0.28, 0, 1) * 255); // AO
      rgba[k + 1] = Math.round(THREE.MathUtils.clamp(0.45 + (1 - pebble) * 0.25 + (micro - 0.5) * 0.12, 0.2, 0.9) * 255); // roughness
      rgba[k + 2] = 255;
      rgba[k + 3] = 255;
    }
  }
  return {
    normalMap: buildNormalTexture(h, size, 2.1, 8),
    detailMap: buildDataTexture(rgba, size, 8),
  };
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
