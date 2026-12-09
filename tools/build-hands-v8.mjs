// Arms v8: bakes the gloved hands (self-made, CC0) onto the stock Quaternius arm skeleton.
//   node tools/build-hands-v8.mjs [public/models/pilot-arms.glb] [public/models/hands-v8.bin]
//
// The hand is modelled as a signed distance field in the left hand's bind frame (x across, thumb
// side +; y wrist -> knuckles; z out of the back of the hand): tapered, oval phalanges with a
// dorsal knuckle and a palmar crease at each joint, a cupped palm with thenar / hypothenar /
// distal pads and raised knuckle pads, a thumb with its own joint, and a glove gauntlet that
// follows the stock forearm (read from the GLB) so it tucks under the sleeve. It is polygonised with surface nets
// (vertices projected onto the surface, normals from the field gradient) and auto-skinned:
// parts compete by distance and each part spreads its weight along its bones with soft joint
// blends. The right hand is the mirror image. Output (little endian):
//   u32 headerBytes, header JSON { vertexCount, indexCount, bones: [names of the left hand] },
//   f32 position[3n] (model space, left hand), i16 normal[3n] (/32767), u8 skinIndex[4n],
//   u8 skinWeight[4n] (/255), u32 index[m]
import fs from 'fs';
import * as THREE from 'three';

const [glbPath = 'public/models/pilot-arms.glb', outPath = 'public/models/hands-v8.bin'] = process.argv.slice(2);
const H = +(process.env.H || 0.00105); // grid step (m); fine enough for the knuckle creases

/* ------------------------------------------------------------------ read the stock skeleton */
const glb = fs.readFileSync(glbPath);
const jsonLen = glb.readUInt32LE(12);
const G = JSON.parse(glb.subarray(20, 20 + jsonLen).toString());
const binStart = 20 + jsonLen + 8;
const NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
function accessor(i) {
  const a = G.accessors[i], bv = G.bufferViews[a.bufferView], n = NC[a.type];
  const T = { 5126: Float32Array, 5123: Uint16Array, 5121: Uint8Array, 5125: Uint32Array }[a.componentType];
  const off = binStart + (bv.byteOffset || 0) + (a.byteOffset || 0);
  const stride = bv.byteStride || T.BYTES_PER_ELEMENT * n, out = new Float32Array(a.count * n);
  for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) {
    const o = off + k * stride + c * T.BYTES_PER_ELEMENT;
    out[k * n + c] = T === Float32Array ? glb.readFloatLE(o) : T === Uint16Array ? glb.readUInt16LE(o) : T === Uint32Array ? glb.readUInt32LE(o) : glb.readUInt8(o);
  }
  return out;
}
const skin = G.skins[0];
const IBM = accessor(skin.inverseBindMatrices);
const bindOf = {};
skin.joints.forEach((j, k) => { bindOf[G.nodes[j].name] = new THREE.Matrix4().fromArray(IBM, k * 16).invert(); });
const P = (n) => new THREE.Vector3().setFromMatrixPosition(bindOf[n]);
// mirror check
let mirrorErr = 0;
for (const n in bindOf) if (n.endsWith('_l') && bindOf[n.replace(/_l$/, '_r')]) { const a = P(n), b = P(n.replace(/_l$/, '_r')); mirrorErr = Math.max(mirrorErr, Math.hypot(a.x + b.x, a.y - b.y, a.z - b.z)); }
// the left hand frame, exactly as RigArms builds it
const hp = P('hand_l'), knuckle = P('middle_01_l');
const across = P('index_01_l').sub(P('pinky_01_l'));
const fingersDir = knuckle.clone().sub(hp).normalize();
const palmDir = new THREE.Vector3().crossVectors(fingersDir, across).normalize();
const fz = palmDir.clone().negate(); fz.addScaledVector(fingersDir, -fz.dot(fingersDir)).normalize();
const fx = new THREE.Vector3().crossVectors(fingersDir, fz);
const F = new THREE.Matrix4().makeBasis(fx, fingersDir, fz).setPosition(hp), Finv = F.clone().invert();
const J = (n) => P(n).applyMatrix4(Finv); // joint in the hand frame
const v3 = (a) => new THREE.Vector3(...a);

/* ------------------------------------------------------------------ the shape */
const FING = ['index', 'middle', 'ring', 'pinky'];
// gloved half-widths at MCP, PIP, DIP, tip; tip: how far the pad reaches past the leaf joint
const FR = {
  index: { r: [0.0097, 0.0085, 0.0075, 0.0063], tip: 0.011 },
  middle: { r: [0.0100, 0.0088, 0.0078, 0.0065], tip: 0.0085 },
  ring: { r: [0.0094, 0.0083, 0.0073, 0.0061], tip: 0.0075 },
  pinky: { r: [0.0084, 0.0074, 0.0066, 0.0055], tip: 0.004 },
};
const FLAT = 0.78; // finger height / width: a gloved finger is oval, not a tube
const fingers = FING.map((f) => {
  const j = [1, 2, 3].map((i) => J(`${f}_0${i}_l`));
  const leaf = J(`${f}_04_leaf_l`);
  const dir = leaf.clone().sub(j[2]).normalize();
  const tipC = leaf.clone().addScaledVector(dir, FR[f].tip - FR[f].r[3]);
  return { name: f, pts: [...j, tipC], r: FR[f].r, bones: [`${f}_01_l`, `${f}_02_l`, `${f}_03_l`] };
});
const T = [J('thumb_01_l'), J('thumb_02_l'), J('thumb_03_l'), J('thumb_04_leaf_l')];
{ const d = T[3].clone().sub(T[2]).normalize(); T[3].addScaledVector(d, 0.004); }
const thumb = { name: 'thumb', pts: T, r: [0.0128, 0.0104, 0.0090, 0.0074], bones: ['thumb_01_l', 'thumb_02_l', 'thumb_03_l'] };

// segment frames: a = axis, n = dorsal (hand +z for fingers, nail side for the thumb), l = lateral
function segFrames(ch, dorsal) {
  ch.seg = [];
  for (let k = 0; k < ch.pts.length - 1; k++) {
    const a = ch.pts[k], b = ch.pts[k + 1], ax = b.clone().sub(a), len = ax.length(); ax.normalize();
    const n = dorsal.clone(); n.addScaledVector(ax, -n.dot(ax)).normalize();
    const l = new THREE.Vector3().crossVectors(ax, n);
    ch.seg.push({ a, b, ax, n, l, len, r0: ch.r[k], r1: ch.r[k + 1] });
  }
}
fingers.forEach((f) => segFrames(f, v3([0, 0, 1])));
segFrames(thumb, v3([0.75, 0, 0.66]));

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const smin = (a, b, k) => { const h = clamp(0.5 + 0.5 * (b - a) / k, 0, 1); return b + (a - b) * h - k * h * (1 - h); };
const smax = (a, b, k) => -smin(-a, -b, k);
const ss = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };

/**
 * One phalanx: a tapered, flattened capsule. The palmar half is fuller mid-bone and pinched at
 * both joints (the creases). The dorsal half carries a knuckle just past the proximal joint.
 */
function phalanx(px, py, pz, s, flat, pad, knuck) {
  const dx = px - s.a.x, dy = py - s.a.y, dz = pz - s.a.z;
  const u = dx * s.ax.x + dy * s.ax.y + dz * s.ax.z;
  const t = clamp(u / s.len, 0, 1);
  const cx = dx - s.ax.x * t * s.len, cy = dy - s.ax.y * t * s.len, cz = dz - s.ax.z * t * s.len;
  const vn = cx * s.n.x + cy * s.n.y + cz * s.n.z, vl = cx * s.l.x + cy * s.l.y + cz * s.l.z;
  const va = cx * s.ax.x + cy * s.ax.y + cz * s.ax.z; // nonzero only past the ends
  let r = s.r0 + (s.r1 - s.r0) * t;
  const palmar = vn < 0 ? 1 : 0;
  const pinch = 0.20 * (1 - ss(0.02, 0.22, t)) + 0.16 * ss(0.72, 0.98, t);
  const knuckT = (1 - palmar) * knuck * ss(0.02, 0.08, t) * (1 - ss(0.08, 0.34, t));
  r *= 1 + palmar * pad * Math.sin(Math.PI * t) - palmar * pinch + knuckT;
  const k = palmar ? flat * 1.04 : flat * 0.9; // pad rounder, nail side flatter
  return Math.hypot(vl, vn / k, va) - r;
}
function chain(px, py, pz, ch, flat, pads, knucks) {
  let d = 1;
  for (let k = 0; k < ch.seg.length; k++) d = Math.min(d, phalanx(px, py, pz, ch.seg[k], flat, pads[k], knucks[k]));
  return d;
}
function ellipsoid(px, py, pz, c, r) {
  const x = (px - c[0]) / r[0], y = (py - c[1]) / r[1], z = (pz - c[2]) / r[2];
  const k0 = Math.hypot(x, y, z), k1 = Math.hypot(x / r[0], y / r[1], z / r[2]);
  return k0 < 1e-9 ? -Math.min(...r) : (k0 * (k0 - 1)) / k1;
}
function sdSeg2(px, py, ax, ay, bx, by) {
  const pax = px - ax, pay = py - ay, bax = bx - ax, bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}
function sdPoly(px, py, V) { // signed distance to a polygon (negative inside)
  let d = Infinity, s = 1;
  for (let i = 0, j = V.length - 1; i < V.length; j = i++) {
    d = Math.min(d, sdSeg2(px, py, V[j][0], V[j][1], V[i][0], V[i][1]));
    const [xi, yi] = V[i], [xj, yj] = V[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) s = -s;
  }
  return s * d;
}
const kn = fingers.map((f) => f.pts[0]);
// palm outline (hand frame xy), inset later by the rounding radius
const PALM = [
  [-0.0275, -0.004], [-0.0395, 0.036], [-0.0505, 0.08], [kn[3].x - 0.006, kn[3].y + 0.002],
  [kn[2].x, kn[2].y + 0.002], [kn[1].x, kn[1].y + 0.002], [kn[0].x + 0.002, kn[0].y + 0.001],
  [0.0345, 0.105], [0.038, 0.07], [0.0335, 0.03], [0.026, -0.004],
];
const PR = 0.0095;
function palmSDF(x, y, z) {
  const d2 = sdPoly(x, y, PALM) + PR * 0.6;
  const yn = clamp(y / 0.11, 0, 1);
  const zb = 0.0122 + 0.0045 * (1 - yn) - 4.2 * (x + 0.006) ** 2; // back of the hand: domed
  const zp = -0.0155 - 0.0065 * (1 - yn) + 1.4 * (x + 0.004) ** 2 * 0.3; // palm: slightly cupped
  const zc = (zb + zp) / 2, hz = (zb - zp) / 2;
  const dz = Math.abs(z - zc) - hz;
  const qx = d2 + PR, qy = dz + PR;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - PR;
}
// thenar (ball of the thumb) along the thumb metacarpal, hypothenar on the pinky heel
const thenarC = T[0].clone().lerp(T[1], 0.45).add(v3([-0.006, -0.004, -0.001]));
function thenar(x, y, z) {
  // ellipsoid aligned with the metacarpal
  const s = thumb.seg[0], dx = x - thenarC.x, dy = y - thenarC.y, dz = z - thenarC.z;
  const u = dx * s.ax.x + dy * s.ax.y + dz * s.ax.z, vn = dx * s.n.x + dy * s.n.y + dz * s.n.z, vl = dx * s.l.x + dy * s.l.y + dz * s.l.z;
  return ellipsoid(u, vl, vn, [0, 0, 0], [0.028, 0.0165, 0.0145]);
}
const hypo = (x, y, z) => ellipsoid(x, y, z, [-0.031, 0.04, -0.012], [0.0145, 0.036, 0.0125]);
// pads under the knuckles (palm side), one row
function distalPad(x, y, z) {
  let d = 1;
  for (let i = 0; i < 3; i++) {
    const a = kn[i], b = kn[i + 1];
    const ax = a.x, ay = a.y - 0.008, bx = b.x, by = b.y - 0.008;
    d = Math.min(d, Math.hypot(sdSeg2(x, y, ax, ay, bx, by), (z + 0.0085) / 0.75) - 0.0085);
  }
  return d;
}
// MCP knuckles on the back of the hand
function knuckles(x, y, z) {
  let d = 1;
  fingers.forEach((f, i) => {
    const p = f.pts[0];
    // oval knuckle pad standing a few millimetres off the back of the hand
    d = Math.min(d, ellipsoid(x, y, z, [p.x, p.y - 0.001, p.z + 0.0092], [[0.0112, 0.0118, 0.0108, 0.0096][i], 0.0072, 0.0056]));
  });
  return d;
}

/* gauntlet: the stock forearm's own cross-section, ray-cast against the subdivided stock mesh
   (exactly what the game draws), plus a little over a millimetre; it narrows back inside the
   stock surface just past TRIM_AT, so the stock forearm takes over before the sleeve hem */
const prim = G.meshes[0].primitives[0];
const POS = accessor(prim.attributes.POSITION), IDX = accessor(prim.indices);
const { loopSubdivide } = await import('../src/render/subdivide.js');
const coarse = new THREE.BufferGeometry();
coarse.setAttribute('position', new THREE.BufferAttribute(POS, 3));
coarse.setIndex(new THREE.BufferAttribute(Uint32Array.from(IDX), 1));
const fine = loopSubdivide(coarse);
const NB = 72, DS = [];
for (let d = -0.03; d <= 0.0701; d += 0.002) DS.push(d);
const prof = [];
{
  const fp = fine.attributes.position, fi = fine.index.array, tris = [];
  const A = new THREE.Vector3(), B = new THREE.Vector3(), Cc = new THREE.Vector3();
  for (let t = 0; t < fi.length; t += 3) {
    A.fromBufferAttribute(fp, fi[t]); B.fromBufferAttribute(fp, fi[t + 1]); Cc.fromBufferAttribute(fp, fi[t + 2]);
    if (A.x < 0) continue;
    const a = A.clone().applyMatrix4(Finv), b = B.clone().applyMatrix4(Finv), c = Cc.clone().applyMatrix4(Finv);
    if (Math.max(a.y, b.y, c.y) < -0.09 || Math.min(a.y, b.y, c.y) > 0.045) continue;
    tris.push([a, b, c]);
  }
  const ray = new THREE.Ray(), hit = new THREE.Vector3();
  for (const d of DS) {
    // centre: bbox of the triangle vertices near this height
    let lx = 9, hx = -9, lz = 9, hz = -9;
    for (const T of tris) for (const v of T) if (Math.abs(-v.y - d) < 0.004) { lx = Math.min(lx, v.x); hx = Math.max(hx, v.x); lz = Math.min(lz, v.z); hz = Math.max(hz, v.z); }
    const cx = (lx + hx) / 2, cz = (lz + hz) / 2, r = new Float32Array(NB);
    for (let k = 0; k < NB; k++) {
      const an = (k / NB) * Math.PI * 2;
      ray.origin.set(cx, -d, cz); ray.direction.set(Math.cos(an), 0, Math.sin(an));
      let best = 0;
      for (const [a, b, c] of tris) if (ray.intersectTriangle(a, b, c, false, hit)) best = Math.max(best, hit.distanceTo(ray.origin));
      r[k] = best;
    }
    for (let k = 0; k < NB; k++) if (!r[k]) r[k] = Math.max(r[(k + 1) % NB], r[(k + NB - 1) % NB]);
    prof.push({ cx, cz, r });
  }
}
const GAUNT_END = 0.056;
function gauntlet(x, y, z) {
  const d = -y;
  const fk = clamp((d - DS[0]) / 0.002, 0, DS.length - 1.001), k = Math.floor(fk), t = fk - k;
  const A = prof[k], B = prof[k + 1];
  const cx = A.cx + (B.cx - A.cx) * t, cz = A.cz + (B.cz - A.cz) * t;
  const a = Math.atan2(z - cz, x - cx), fb = ((a / (2 * Math.PI)) * NB + NB) % NB, b0 = Math.floor(fb) % NB, b1 = (b0 + 1) % NB, tb = fb - Math.floor(fb);
  const rA = A.r[b0] + (A.r[b1] - A.r[b0]) * tb, rB = B.r[b0] + (B.r[b1] - B.r[b0]) * tb;
  const R = rA + (rB - rA) * t + 0.0013 - 0.0023 * ss(0.042, 0.052, d);
  const radial = Math.hypot(x - cx, z - cz) - R;
  return Math.max(radial, d - GAUNT_END, -d - 0.004);
}

const PADS = [0.11, 0.13, 0.15], KN = [0.16, 0.34, 0.22];
/** Parts (unblended), used both by the field and by the skinning. */
function parts(x, y, z, out) {
  out.palm = palmSDF(x, y, z);
  out.thenar = thenar(x, y, z);
  out.hypo = hypo(x, y, z);
  out.dpad = distalPad(x, y, z);
  out.knuckle = knuckles(x, y, z);
  out.gaunt = gauntlet(x, y, z);
  for (let i = 0; i < 4; i++) out[FING[i]] = chain(x, y, z, fingers[i], FLAT, PADS, KN);
  out.thumb = chain(x, y, z, thumb, 0.82, [0.05, 0.1, 0.14], [0.1, 0.32, 0.2]);
  return out;
}
const _p = {};
function field(x, y, z) {
  const q = parts(x, y, z, _p);
  let hand = smin(q.palm, q.hypo, 0.008);
  hand = smin(hand, q.dpad, 0.006);
  hand = smin(hand, q.knuckle, 0.0032);
  hand = smin(hand, q.thenar, 0.009);
  let fing = Math.min(q.index, q.middle, q.ring, q.pinky);
  hand = smin(hand, fing, 0.0036);
  hand = smin(hand, q.thumb, 0.0065);
  hand = smin(hand, q.gaunt, 0.014);
  return hand;
}

/* ------------------------------------------------------------------ surface nets */
const lo = [-0.075, -0.07, -0.1], hi = [0.09, 0.24, 0.04];
const nx = Math.ceil((hi[0] - lo[0]) / H) + 1, ny = Math.ceil((hi[1] - lo[1]) / H) + 1, nz = Math.ceil((hi[2] - lo[2]) / H) + 1;
const t0 = Date.now();
const S = new Float32Array(nx * ny * nz);
const gi = (i, j, k) => (k * ny + j) * nx + i;
for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) S[gi(i, j, k)] = field(lo[0] + i * H, lo[1] + j * H, lo[2] + k * H);
const cellV = new Int32Array((nx - 1) * (ny - 1) * (nz - 1)).fill(-1);
const ci = (i, j, k) => (k * (ny - 1) + j) * (nx - 1) + i;
const pos = [];
const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
const C = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
function grad(x, y, z, e = 0.00025) {
  return [field(x + e, y, z) - field(x - e, y, z), field(x, y + e, z) - field(x, y - e, z), field(x, y, z + e) - field(x, y, z - e)].map((v) => v / (2 * e));
}
for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
  const v = C.map(([a, b, c]) => S[gi(i + a, j + b, k + c)]);
  let inside = 0; for (const s of v) if (s < 0) inside++;
  if (inside === 0 || inside === 8) continue;
  let sx = 0, sy = 0, sz = 0, n = 0;
  for (const [a, b] of EDGES) {
    if ((v[a] < 0) === (v[b] < 0)) continue;
    const t = v[a] / (v[a] - v[b]);
    sx += C[a][0] + (C[b][0] - C[a][0]) * t; sy += C[a][1] + (C[b][1] - C[a][1]) * t; sz += C[a][2] + (C[b][2] - C[a][2]) * t; n++;
  }
  let x = lo[0] + (i + sx / n) * H, y = lo[1] + (j + sy / n) * H, z = lo[2] + (k + sz / n) * H;
  for (let it = 0; it < 3; it++) { // project onto the surface
    const f = field(x, y, z), g = grad(x, y, z), g2 = g[0] * g[0] + g[1] * g[1] + g[2] * g[2] || 1;
    const st = clamp(f / g2, -H, H) ;
    x -= g[0] * st; y -= g[1] * st; z -= g[2] * st;
  }
  cellV[ci(i, j, k)] = pos.length / 3;
  pos.push(x, y, z);
}
const idx = [];
const quad = (a, b, c, d) => { // a b c d around; split on the shorter diagonal
  const P3 = (q) => [pos[q * 3], pos[q * 3 + 1], pos[q * 3 + 2]];
  const dist = (p, q) => { const A = P3(p), B = P3(q); return Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]); };
  if (dist(a, c) < dist(b, d)) idx.push(a, b, c, a, c, d); else idx.push(a, b, d, b, c, d);
};
for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
  const s0 = S[gi(i, j, k)] < 0;
  // x edge (i,j,k)-(i+1,j,k): cells sharing it vary in j,k
  if (i < nx - 1 && s0 !== (S[gi(i + 1, j, k)] < 0)) {
    const q = [ci(i, j - 1, k - 1), ci(i, j, k - 1), ci(i, j, k), ci(i, j - 1, k)].map((c) => cellV[c]);
    if (s0) quad(q[0], q[1], q[2], q[3]); else quad(q[3], q[2], q[1], q[0]);
  }
  if (j < ny - 1 && s0 !== (S[gi(i, j + 1, k)] < 0)) {
    const q = [ci(i - 1, j, k - 1), ci(i - 1, j, k), ci(i, j, k), ci(i, j, k - 1)].map((c) => cellV[c]);
    if (s0) quad(q[0], q[1], q[2], q[3]); else quad(q[3], q[2], q[1], q[0]);
  }
  if (k < nz - 1 && s0 !== (S[gi(i, j, k + 1)] < 0)) {
    const q = [ci(i - 1, j - 1, k), ci(i, j - 1, k), ci(i, j, k), ci(i - 1, j, k)].map((c) => cellV[c]);
    if (s0) quad(q[0], q[1], q[2], q[3]); else quad(q[3], q[2], q[1], q[0]);
  }
}
const nV = pos.length / 3;
// the gauntlet's far cap sits inside the sleeve: drop it (faces whose normal points up the arm)
const nrm = new Float32Array(nV * 3);
for (let i = 0; i < nV; i++) { const g = grad(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]); const l = Math.hypot(...g) || 1; nrm.set(g.map((v) => v / l), i * 3); }
const keep = [];
for (let t = 0; t < idx.length; t += 3) {
  const a = idx[t], b = idx[t + 1], c = idx[t + 2];
  const ycap = Math.max(pos[a * 3 + 1], pos[b * 3 + 1], pos[c * 3 + 1]) < -GAUNT_END + 0.002 && nrm[a * 3 + 1] < -0.7;
  if (!ycap) keep.push(a, b, c);
}

/* ------------------------------------------------------------------ skinning */
const BONES = ['lowerarm_l', 'hand_l', ...fingers.flatMap((f) => f.bones), ...thumb.bones];
const bi = (n) => BONES.indexOf(n);
const armHand = [[-0.04, 1], [-0.02, 0.75], [-0.01, 0.56], [0, 0.43], [0.01, 0.24], [0.02, 0.14], [0.03, 0.06], [0.045, 0]];
const handShare = (d) => { if (d <= armHand[0][0]) return 1; for (let k = 1; k < armHand.length; k++) if (d < armHand[k][0]) { const [a, wa] = armHand[k - 1], [b, wb] = armHand[k]; return wa + ((wb - wa) * (d - a)) / (b - a); } return 0; };
/** Weights along a chain: bone k owns segment k, soft blends of half-width bw[k] at the joints; before the base -> baseBone. */
function chainWeights(x, y, z, ch, bw, baseBone, w, share) {
  // nearest segment and the axial coordinate along the whole chain
  let best = 1e9, sAx = 0, acc = 0;
  const sStart = [];
  for (let k = 0; k < ch.seg.length; k++) {
    const s = ch.seg[k]; sStart.push(acc);
    const dx = x - s.a.x, dy = y - s.a.y, dz = z - s.a.z;
    const u = dx * s.ax.x + dy * s.ax.y + dz * s.ax.z, t = clamp(u, k === 0 ? -1 : 0, k === ch.seg.length - 1 ? 1 : s.len);
    const dd = Math.hypot(dx - s.ax.x * t, dy - s.ax.y * t, dz - s.ax.z * t);
    if (dd < best) { best = dd; sAx = acc + u; }
    acc += s.len;
  }
  // joint blends
  const bounds = [0, ...sStart.slice(1)];
  const ws = [];
  let prev = ss(-bw[0], bw[0], sAx - bounds[0] - bw[0] * 0.3); // 0 before the base joint
  w[baseBone] = (w[baseBone] || 0) + share * (1 - prev);
  for (let k = 0; k < ch.seg.length; k++) {
    const next = k + 1 < ch.seg.length ? ss(-bw[k + 1], bw[k + 1], sAx - bounds[k + 1]) : 0;
    const wk = prev - next;
    const b = bi(ch.bones[k]);
    w[b] = (w[b] || 0) + share * Math.max(wk, 0);
    prev = next;
  }
}
const SI = new Uint8Array(nV * 4), SW = new Uint8Array(nV * 4);
const HAND = bi('hand_l'), LOWER = bi('lowerarm_l');
for (let i = 0; i < nV; i++) {
  const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
  const q = parts(x, y, z, {});
  const cand = { palm: q.palm, hypo: q.hypo, dpad: q.dpad, knuckle: q.knuckle, thenar: q.thenar, gaunt: q.gaunt, thumb: q.thumb, index: q.index, middle: q.middle, ring: q.ring, pinky: q.pinky };
  const dmin = Math.min(...Object.values(cand));
  const tau = 0.0016;
  let tot = 0; const sh = {};
  for (const k in cand) { sh[k] = Math.exp(-(cand[k] - dmin) / tau); tot += sh[k]; }
  const w = {};
  const add = (b, v) => { w[b] = (w[b] || 0) + v; };
  for (const k in sh) {
    const s = sh[k] / tot;
    if (s < 1e-3) continue;
    if (k === 'palm' || k === 'hypo' || k === 'gaunt') add(HAND, s);
    else if (k === 'thenar') { add(HAND, s * 0.45); add(bi('thumb_01_l'), s * 0.55); }
    else if (k === 'dpad' || k === 'knuckle') {
      // split between the hand and the nearest finger's first bone (by lateral position)
      let bf = 0, bd = 1e9; fingers.forEach((f, n) => { const dd = Math.abs(x - f.pts[0].x); if (dd < bd) { bd = dd; bf = n; } });
      add(HAND, s * 0.55); add(bi(fingers[bf].bones[0]), s * 0.45);
    } else if (k === 'thumb') chainWeights(x, y, z, thumb, [0.012, 0.006, 0.0045], HAND, w, s);
    else chainWeights(x, y, z, fingers[FING.indexOf(k)], [0.0075, 0.0042, 0.0036], HAND, w, s);
  }
  // wrist: hand vs forearm, the same profile as the stock mesh
  const hs = handShare(-y);
  for (const b in w) w[b] *= hs;
  w[LOWER] = (w[LOWER] || 0) + (1 - hs);
  const top = Object.entries(w).map(([b, v]) => [+b, v]).sort((a, b) => b[1] - a[1]).slice(0, 4);
  const sum = top.reduce((a, b) => a + b[1], 0);
  let q8 = top.map(([b, v]) => [b, Math.round((v / sum) * 255)]);
  const fix = 255 - q8.reduce((a, b) => a + b[1], 0); q8[0][1] += fix;
  q8.forEach(([b, v], c) => { SI[i * 4 + c] = b; SW[i * 4 + c] = v; });
}

/* ------------------------------------------------------------------ write (model space) */
const outPos = new Float32Array(nV * 3), outN = new Int16Array(nV * 3);
const v = new THREE.Vector3(), nn = new THREE.Vector3(), R = new THREE.Matrix3().setFromMatrix4(F);
for (let i = 0; i < nV; i++) {
  v.fromArray(pos, i * 3).applyMatrix4(F); outPos.set([v.x, v.y, v.z], i * 3);
  nn.fromArray(nrm, i * 3).applyMatrix3(R).normalize(); outN.set([nn.x, nn.y, nn.z].map((c) => Math.round(c * 32767)), i * 3);
}
const header = Buffer.from(JSON.stringify({ vertexCount: nV, indexCount: keep.length, bones: BONES }));
const pad = (4 - ((4 + header.length) % 4)) % 4;
const parts_ = [Buffer.alloc(4), header, Buffer.alloc(pad, 32), Buffer.from(outPos.buffer), Buffer.from(outN.buffer)];
parts_[0].writeUInt32LE(header.length + pad);
const nb = Buffer.alloc((4 - ((outN.byteLength) % 4)) % 4); // keep u32 alignment after the i16 block
parts_.push(nb, Buffer.from(SI.buffer), Buffer.from(SW.buffer), Buffer.from(new Uint32Array(keep).buffer));
fs.writeFileSync(outPath, Buffer.concat(parts_));
console.log(JSON.stringify({ H, grid: [nx, ny, nz], verts: nV, tris: keep.length / 3, ms: Date.now() - t0, mirrorErr: +mirrorErr.toExponential(2), bytes: fs.statSync(outPath).size }));
