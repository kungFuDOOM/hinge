import * as THREE from 'three';
import { rbox, cyl, sphere, torus, limb } from './builder.js';
import { matrix } from '../core/utils.js';
import { leatherGrainMaps, fabricWeaveMaps } from './textures.js';

/*
 * Procedural human pilot arms for the viewmodel: gloved hands posed in a hand frame and
 * baked into the owner's Builder (gun space), plus a sleeved forearm built along +Z so
 * Viewmodel.aimArms() can swing it off the bottom of the screen.
 *
 * Hand frame: origin at the wrist, +Y wrist -> knuckles, +Z out of the back of the hand,
 * the palm faces -Z. `t` is the thumb side along X (+1 left hand, -1 right hand).
 */
const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _e = new THREE.Euler();

export function armMaterials() {
  const leather = leatherGrainMaps(256);
  const fabric = fabricWeaveMaps(256);
  const tile = (tex, rep) => {
    const t = tex.clone();
    t.repeat.set(rep, rep);
    t.needsUpdate = true;
    return t;
  };
  const std = (color, metalness, roughness, opts = {}) => new THREE.MeshPhysicalMaterial({
    color,
    metalness,
    roughness,
    vertexColors: true,
    fog: false,
    ...opts,
  });
  const gloveN = tile(leather.normalMap, 12);
  const padN = tile(leather.normalMap, 18);
  const sleeveN = tile(fabric.normalMap, 14);
  const cuffN = tile(fabric.normalMap, 20);
  return {
    glove: std(0x282b31, 0.04, 0.54, { normalMap: gloveN, normalScale: new THREE.Vector2(0.45, 0.45), specularIntensity: 0.65 }),
    pad: std(0x131518, 0.02, 0.42, { normalMap: padN, normalScale: new THREE.Vector2(0.35, 0.35), clearcoat: 0.15, clearcoatRoughness: 0.5 }),
    suede: std(0x3f3b34, 0.0, 0.90, { normalMap: padN, normalScale: new THREE.Vector2(0.6, 0.6), sheen: 0.35, sheenRoughness: 0.85, sheenColor: new THREE.Color(0x6d665c) }),
    stitch: std(0x625e55, 0.0, 0.82),
    sleeve: std(0x4b5240, 0.0, 0.88, { normalMap: sleeveN, normalScale: new THREE.Vector2(0.7, 0.7), sheen: 0.55, sheenRoughness: 0.78, sheenColor: new THREE.Color(0x7c8470) }),
    cuff: std(0x363b2f, 0.0, 0.92, { normalMap: cuffN, normalScale: new THREE.Vector2(0.8, 0.8), sheen: 0.5, sheenRoughness: 0.82, sheenColor: new THREE.Color(0x686e5e) }),
    webbing: std(0x232528, 0.0, 0.84, { normalMap: cuffN, normalScale: new THREE.Vector2(0.65, 0.65) }),
    buckle: std(0x88724e, 0.86, 0.34),
  };
}

/** Frame matrix from wrist position, finger direction and the direction the palm faces. */
export function handFrame(wrist, fingers, palm) {
  const y = new THREE.Vector3(...fingers).normalize();
  const z = new THREE.Vector3(...palm).negate();
  z.addScaledVector(y, -z.dot(y)).normalize();
  const x = new THREE.Vector3().crossVectors(y, z);
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(...wrist);
}

/** Builder.add in the hand frame. */
function put(b, F, mat, geo, x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx) {
  _m.multiplyMatrices(F, matrix(x, y, z, rx, ry, rz, sx, sy, sz)).decompose(_p, _q, _s);
  _e.setFromQuaternion(_q);
  b.add(mat, geo, _p.x, _p.y, _p.z, _e.x, _e.y, _e.z, _s.x, _s.y, _s.z);
}

const toGun = (F, v) => new THREE.Vector3(...v).applyMatrix4(F);

/** A jointed digit: limbs between points (gun space) with rounded joints. */
function digit(b, mat, pts, radii) {
  for (let i = 0; i < pts.length - 1; i++) limb(b, mat, pts[i].toArray(), pts[i + 1].toArray(), radii[i], radii[i + 1]);
  pts.forEach((p, i) => b.add(mat, sphere(radii[i], 10, 8), p.x, p.y, p.z));
}

const FINGERS = [
  // x offset (times t: the index sits on the thumb side), knuckle y, segment lengths, radii
  { x: 0.027, y: 0.09, len: [0.041, 0.025, 0.021], r: [0.0098, 0.0092, 0.0085, 0.0078] },
  { x: 0.009, y: 0.093, len: [0.045, 0.028, 0.022], r: [0.0101, 0.0095, 0.0088, 0.008] },
  { x: -0.009, y: 0.091, len: [0.042, 0.026, 0.021], r: [0.0097, 0.0091, 0.0084, 0.0077] },
  { x: -0.026, y: 0.085, len: [0.033, 0.021, 0.018], r: [0.0089, 0.0083, 0.0077, 0.007] },
];

/**
 * Gloved hand. pose.curl[i] = [knuckle, middle, tip] flexion (rad) per finger, index first;
 * pose.spread[i] = sideways splay; pose.thumb = gun-space directions for the three thumb bones,
 * pose.thumbBase = optional [across, along, out] root in the hand frame (across is mirrored by t).
 */
export function buildHand(b, M, F, t, pose) {
  const G = M.glove;
  // palm: a slightly cupped block, back of hand domed, padded heel on the thumb side
  put(b, F, G, rbox(0.08, 0.09, 0.03, 0.013), 0, 0.048, 0);
  put(b, F, G, sphere(1, 16, 10), 0, 0.052, 0.006, 0, 0, 0, 0.04, 0.046, 0.014);
  put(b, F, G, sphere(1, 12, 10), t * 0.022, 0.026, -0.008, 0, 0, t * 0.3, 0.021, 0.032, 0.017);
  put(b, F, M.suede, rbox(0.066, 0.06, 0.006, 0.003, 1), -t * 0.004, 0.05, -0.0145);
  // wrist: the glove narrows into its gauntlet
  limb(b, G, toGun(F, [0, 0.016, 0.0]).toArray(), toGun(F, [0, -0.012, 0.0]).toArray(), 0.03, 0.028);
  // stitched seams on the back of the hand
  for (const sx of [-0.013, 0.013]) put(b, F, M.stitch, rbox(0.0016, 0.05, 0.0016, 0.0007, 1), sx, 0.045, 0.0205, 0, 0, sx * 6);
  put(b, F, M.stitch, rbox(0.07, 0.0016, 0.0016, 0.0007, 1), 0, 0.019, 0.0158);
  // knuckle padding: a moulded bar with one raised plate per knuckle
  put(b, F, M.pad, rbox(0.074, 0.02, 0.01, 0.005), -t * 0.001, 0.085, 0.0155);
  put(b, F, M.pad, rbox(0.05, 0.016, 0.006, 0.003), -t * 0.004, 0.06, 0.0192);
  FINGERS.forEach((f, i) => {
    const fx = t * f.x;
    const curl = pose.curl[i], spread = pose.spread?.[i] || 0;
    put(b, F, M.pad, rbox(0.016, 0.014, 0.008, 0.004), fx, f.y - 0.002, 0.02);
    // walk the finger in the hand frame, flexing toward the palm (-Z)
    const pts = [new THREE.Vector3(fx, f.y, 0)];
    let c = 0;
    for (let k = 0; k < 3; k++) {
      c += curl[k];
      const d = new THREE.Vector3(Math.sin(spread) * Math.cos(c), Math.cos(spread) * Math.cos(c), -Math.sin(c));
      pts.push(pts[k].clone().addScaledVector(d, f.len[k]));
    }
    const g = pts.map((p) => p.clone().applyMatrix4(F));
    digit(b, G, g, f.r);
    // padded strip on the back of the first bone
    const c0 = curl[0];
    const n = new THREE.Vector3(0, Math.sin(c0), Math.cos(c0)).multiplyScalar(f.r[0] * 0.85);
    const a = pts[0].clone().lerp(pts[1], 0.3).add(n).applyMatrix4(F), e = pts[0].clone().lerp(pts[1], 0.75).add(n).applyMatrix4(F);
    limb(b, M.pad, a.toArray(), e.toArray(), 0.0045);
    b.add(M.suede, sphere(f.r[3] * 1.01, 10, 8), g[3].x, g[3].y, g[3].z);
  });
  // thumb: thick base bone from the heel of the hand, then two bones along pose.thumb
  const base = toGun(F, pose.thumbBase ? [t * pose.thumbBase[0], pose.thumbBase[1], pose.thumbBase[2]] : [t * 0.03, 0.03, -0.006]);
  const pts = [base];
  const lens = [0.036, 0.028, 0.022];
  pose.thumb.forEach((d, k) => pts.push(pts[k].clone().addScaledVector(new THREE.Vector3(...d).normalize(), lens[k])));
  digit(b, G, pts, [0.0135, 0.0118, 0.0105, 0.0094]);
  b.add(M.suede, sphere(0.0099, 10, 8), pts[3].x, pts[3].y, pts[3].z);
}

/**
 * Glove gauntlet + sleeved forearm along +Z from the wrist, long enough to leave the screen.
 * `sleeveAt` is where the sleeve cuff starts (pushed back on the left arm to make room for
 * the Hinge); `patch` turns the shoulder-side patch around the sleeve.
 */
export function buildForearm(b, M, { sleeveAt = 0.075, patch = 0 } = {}) {
  const along = Math.PI / 2; // cylinders are built along Y; rotate them onto +Z
  const G = M.glove;
  b.add(G, sphere(0.028, 16, 12), 0, 0, 0);
  // gauntlet with a hook-and-loop strap and a rolled edge
  b.add(G, cyl(0.035, 0.029, sleeveAt + 0.01, 16), 0, 0, (sleeveAt + 0.01) / 2, along, 0, 0);
  b.add(M.pad, cyl(0.0325, 0.031, 0.018, 16), 0, 0, 0.032, along, 0, 0);
  b.add(M.pad, rbox(0.024, 0.008, 0.026, 0.003, 1), 0.016, 0.027, 0.032, 0, 0, -0.55);
  b.add(G, torus(0.034, 0.0035, 6, 22), 0, 0, sleeveAt);
  // sleeve: rolled cuff, then fabric tapering out toward the (off-screen) elbow
  const s0 = sleeveAt, rAt = (z) => 0.04 + (z - s0) * 0.033;
  b.add(M.cuff, cyl(0.0425, 0.041, 0.034, 18), 0, 0, s0 + 0.017, along, 0, 0);
  b.add(M.cuff, torus(0.0415, 0.0058, 8, 24), 0, 0, s0 + 0.002);
  b.add(M.cuff, torus(0.0428, 0.0045, 8, 24), 0, 0, s0 + 0.032);
  const end = 0.66;
  b.add(M.sleeve, cyl(rAt(end), rAt(s0 + 0.03), end - s0 - 0.03, 18), 0, 0, (end + s0 + 0.03) / 2, along, 0, 0);
  // loose folds: soft tilted rings that ride the taper
  [[0.07, 0.12, 0.0], [0.13, -0.15, 1.3], [0.2, 0.1, 2.4], [0.29, -0.08, 0.7]].forEach(([dz, tilt, spin]) => {
    const z = s0 + dz;
    b.add(M.sleeve, torus(rAt(z) - 0.001, 0.0052, 6, 24), 0, 0, z, tilt, spin * 0.2, spin, 1, 0.94, 1);
  });
  // a blank sleeve patch with stitched border and a webbing strap with a bronze buckle
  const pz = s0 + 0.2, pr = rAt(pz);
  const px = Math.sin(patch) * (pr + 0.002), py = Math.cos(patch) * (pr + 0.002);
  b.add(M.cuff, rbox(0.042, 0.005, 0.05, 0.004, 1), px, py, pz, 0, 0, -patch);
  b.add(M.stitch, rbox(0.036, 0.005, 0.044, 0.003, 1), px * 1.012, py * 1.012, pz, 0, 0, -patch, 1, 0.6, 1);
  b.add(M.cuff, rbox(0.032, 0.006, 0.038, 0.003, 1), px * 1.02, py * 1.02, pz, 0, 0, -patch);
  const sz = s0 + 0.36;
  b.add(M.webbing, cyl(rAt(sz) + 0.003, rAt(sz) + 0.003, 0.016, 18, true), 0, 0, sz, along, 0, 0);
  const bx = Math.sin(patch + 0.9) * (rAt(sz) + 0.006), by = Math.cos(patch + 0.9) * (rAt(sz) + 0.006);
  b.add(M.buckle, rbox(0.02, 0.006, 0.022, 0.002, 1), bx, by, sz, 0, 0, -(patch + 0.9));
  return b;
}
