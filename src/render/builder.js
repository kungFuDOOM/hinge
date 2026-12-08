import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { matrix } from '../core/utils.js';

const _c = new THREE.Color();

/** Collects geometry per material, then merges into one mesh per material. */
export class Builder {
  constructor() { this.parts = new Map(); }

  add(mat, geo, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx, tint = 0xffffff) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    g.applyMatrix4(matrix(x, y, z, rx, ry, rz, sx, sy, sz));
    for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k);
    const n = g.attributes.position.count;
    const col = new Float32Array(n * 3);
    _c.set(tint);
    for (let i = 0; i < n; i++) _c.toArray(col, i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.userData = { big: bigEnough(geo, sx, sy, sz, mat.userData.noShadow ? 0.8 : 1.5) };
    if (!this.parts.has(mat)) this.parts.set(mat, []);
    this.parts.get(mat).push(g);
    return this;
  }

  /** Axis-aligned box with world-scaled UVs. */
  box(mat, w, h, d, x, y, z, opts = {}) {
    const { rx = 0, ry = 0, rz = 0, tint = 0xffffff, uv = 0.25 } = opts;
    return this.add(mat, worldBox(w, h, d, uv, x + z, y), x, y, z, rx, ry, rz, 1, 1, 1, tint);
  }

  /**
   * With `lod`, the big parts go first in each mesh and `userData.farCount` counts their
   * vertices, so a distant mesh can be drawn without its small stuff at no extra draw call.
   */
  build(parent = new THREE.Group(), { cast = true, receive = true, lod = false } = {}) {
    for (const [mat, list] of this.parts) {
      if (lod) list.sort((a, b) => !!b.userData.big - !!a.userData.big);
      const mesh = new THREE.Mesh(mergeGeometries(list, false), mat);
      if (lod) mesh.userData.farCount = list.reduce((n, g) => n + (g.userData.big ? g.attributes.position.count : 0), 0);
      // nothing lying flat on the ground has a shadow worth drawing
      mesh.geometry.computeBoundingBox();
      mesh.castShadow = cast && !mat.userData.noShadow && mesh.geometry.boundingBox.max.y > 0.2;
      mesh.receiveShadow = receive;
      parent.add(mesh);
    }
    this.parts.clear();
    return parent;
  }
}

/** For scenery that never moves: its matrices are worked out once instead of every frame. */
export function freeze(root) {
  root.traverse((o) => { o.updateMatrix(); o.matrixAutoUpdate = false; });
  root.updateMatrixWorld(true);
}

const _size = new THREE.Vector3();

/** Whether a part still shows from far off: long enough, and not just a wire or a rib. */
function bigEnough(geo, sx, sy, sz, length) {
  if (!geo.boundingBox) geo.computeBoundingBox();
  const s = geo.boundingBox.getSize(_size);
  const [a, b] = [s.x * Math.abs(sx), s.y * Math.abs(sy), s.z * Math.abs(sz)].sort((p, q) => q - p);
  return a >= length && b >= (length < 1 ? 0.05 : 0.2);
}

export function worldBox(w, h, d, uvScale = 0.25, ou = 0, ov = 0) {
  const g = new THREE.BoxGeometry(w, h, d);
  const uv = g.attributes.uv;
  const dims = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) {
    for (let i = 0; i < 4; i++) {
      const k = f * 4 + i;
      uv.setXY(k, uv.getX(k) * dims[f][0] * uvScale + ou * uvScale, uv.getY(k) * dims[f][1] * uvScale + ov * uvScale);
    }
  }
  return g;
}

export const rbox = (w, h, d, r = 0.05, seg = 2) => new RoundedBoxGeometry(w, h, d, seg, Math.min(r, w / 2.01, h / 2.01, d / 2.01));
export const cyl = (rt, rb, h, seg = 12, open = false) => new THREE.CylinderGeometry(rt, rb, h, seg, 1, open);
export const sphere = (r, w = 14, h = 10) => new THREE.SphereGeometry(r, w, h);
export const capsule = (r, l, seg = 8) => new THREE.CapsuleGeometry(r, l, 3, seg);
export const torus = (r, t, rs = 8, ts = 32) => new THREE.TorusGeometry(r, t, rs, ts);

/** Cylinder spanning two points. */
export function limb(builder, mat, a, b, r0, r1 = r0, tint) {
  const va = new THREE.Vector3(...a), vb = new THREE.Vector3(...b);
  const dir = vb.clone().sub(va);
  const len = dir.length();
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  const e = new THREE.Euler().setFromQuaternion(q);
  const m = va.add(vb).multiplyScalar(0.5);
  builder.add(mat, cyl(r1, r0, len, 10), m.x, m.y, m.z, e.x, e.y, e.z, 1, 1, 1, tint);
}
