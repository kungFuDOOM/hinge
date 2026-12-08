import * as THREE from 'three';
import { clamp } from '../core/utils.js';

/*
 * Ported from BVS src/world/collision.js (AABB slabs, cylinder push-out, floorAt, raycast).
 * HINGE changes:
 *  - bounds and the implicit ground are per instance (HINGE has a pit, so no ground at y=0)
 *  - every box carries `tl` (the timeline that owns it) and `id`, for decals and the denial ghost
 *  - overlaps(): which boxes a standing cylinder is inside of (the shift clearance test)
 * Each timeline gets its own Collision instance; world.collision is a pointer the shift swaps.
 */
export const STEP = 0.35;

const SLAB = 16;
const slab = (z) => Math.floor(z / SLAB);
const NONE = [];
const _sight = new THREE.Vector3();

export class Collision {
  constructor({ bounds, ground = null, name = '' } = {}) {
    this.boxes = []; this.slabs = new Map();
    this.bounds = bounds || { minX: -1e4, maxX: 1e4, minZ: -1e4, maxZ: 1e4 };
    this.ground = ground; // null: nothing under the boxes
    this.name = name;
  }

  add(cx, cz, w, d, h, y = 0, kind = 'wall', tl = 'both', id = this.boxes.length) {
    const b = { minx: cx - w / 2, maxx: cx + w / 2, miny: y, maxy: y + h, minz: cz - d / 2, maxz: cz + d / 2, kind, tl, id };
    this.boxes.push(b);
    for (let k = slab(b.minz); k <= slab(b.maxz); k++) {
      if (!this.slabs.has(k)) this.slabs.set(k, []);
      this.slabs.get(k).push(b);
    }
    return b;
  }

  /** Pushes a vertical cylinder (feet position) out of boxes. */
  resolve(pos, radius, height = 1.6, iterations = 2) {
    for (let it = 0; it < iterations; it++) {
      for (let k = slab(pos.z - radius), last = slab(pos.z + radius); k <= last; k++) {
        for (const b of this.slabs.get(k) || NONE) {
          if (pos.y >= b.maxy - STEP || pos.y + height <= b.miny) continue;
          const nx = clamp(pos.x, b.minx, b.maxx), nz = clamp(pos.z, b.minz, b.maxz);
          const dx = pos.x - nx, dz = pos.z - nz, d2 = dx * dx + dz * dz;
          if (d2 >= radius * radius) continue;
          if (d2 > 1e-8) {
            const d = Math.sqrt(d2), push = (radius - d) / d;
            pos.x += dx * push; pos.z += dz * push;
          } else {
            const opts = [[pos.x - b.minx + radius, -1, 0], [b.maxx - pos.x + radius, 1, 0], [pos.z - b.minz + radius, 0, -1], [b.maxz - pos.z + radius, 0, 1]];
            opts.sort((a, c) => a[0] - c[0]);
            pos.x += opts[0][1] * opts[0][0]; pos.z += opts[0][2] * opts[0][0];
          }
        }
      }
    }
    pos.x = clamp(pos.x, this.bounds.minX, this.bounds.maxX);
    pos.z = clamp(pos.z, this.bounds.minZ, this.bounds.maxZ);
  }

  /**
   * Boxes a standing cylinder is embedded in (more than `slack` metres deep), using the same
   * rules as resolve(): a box whose top is within STEP of the feet is a step, not a blocker.
   */
  overlaps(pos, radius, height = 1.6, out = [], slack = 0.02) {
    out.length = 0;
    const r = radius - slack;
    for (let k = slab(pos.z - radius), last = slab(pos.z + radius); k <= last; k++) {
      for (const b of this.slabs.get(k) || NONE) {
        if (pos.y >= b.maxy - STEP || pos.y + height <= b.miny + slack) continue;
        const nx = clamp(pos.x, b.minx, b.maxx), nz = clamp(pos.z, b.minz, b.maxz);
        const dx = pos.x - nx, dz = pos.z - nz;
        if (dx * dx + dz * dz < r * r && !out.includes(b)) out.push(b);
      }
    }
    return out;
  }

  /** Height of the surface under a cylinder. */
  floorAt(x, z, feetY, radius = 0.3) {
    let f = this.ground ?? -1e9;
    for (let k = slab(z - radius), last = slab(z + radius); k <= last; k++) {
      for (const b of this.slabs.get(k) || NONE) {
        if (b.maxy > feetY + STEP || b.maxy <= f) continue;
        if (x > b.minx - radius * 0.6 && x < b.maxx + radius * 0.6 && z > b.minz - radius * 0.6 && z < b.maxz + radius * 0.6) f = b.maxy;
      }
    }
    return f;
  }

  /** Nearest hit of a ray against boxes and ground. */
  raycast(o, d, max = 200) {
    let best = max, hit = null, axis = 1, sign = 1;
    const ix = 1 / (d.x || 1e-9), iy = 1 / (d.y || 1e-9), iz = 1 / (d.z || 1e-9);
    const end = o.z + d.z * max;
    for (let k = slab(Math.min(o.z, end)), last = slab(Math.max(o.z, end)); k <= last; k++) {
      for (const b of this.slabs.get(k) || NONE) {
        if (b.kind === 'void') continue;
        const x1 = (b.minx - o.x) * ix, x2 = (b.maxx - o.x) * ix;
        const y1 = (b.miny - o.y) * iy, y2 = (b.maxy - o.y) * iy;
        const z1 = (b.minz - o.z) * iz, z2 = (b.maxz - o.z) * iz;
        const nx = Math.min(x1, x2), ny = Math.min(y1, y2), nz = Math.min(z1, z2);
        const tn = Math.max(nx, ny, nz);
        const tf = Math.min(Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2));
        if (tn > tf || tn < 0 || tn >= best) continue;
        best = tn; hit = b;
        if (tn === nx) { axis = 0; sign = -Math.sign(d.x); } else if (tn === ny) { axis = 1; sign = -Math.sign(d.y); } else { axis = 2; sign = -Math.sign(d.z); }
      }
    }
    if (this.ground !== null && d.y < 0) {
      const t = (this.ground - o.y) / d.y;
      if (t >= 0 && t < best) { best = t; hit = 'ground'; axis = 1; sign = 1; }
    }
    if (!hit) return null;
    const normal = new THREE.Vector3().setComponent(axis, sign);
    return { t: best, box: hit, normal, point: new THREE.Vector3().copy(o).addScaledVector(d, best) };
  }

  visible(a, b) {
    const d = _sight.subVectors(b, a);
    const len = d.length();
    if (len < 0.01) return true;
    return !this.blocks(a, d.divideScalar(len), len - 0.05);
  }

  /** Whether `raycast` would hit anything, without building the hit. */
  blocks(o, d, max) {
    if (this.ground !== null && d.y < 0) {
      const t = (this.ground - o.y) / d.y;
      if (t >= 0 && t < max) return true;
    }
    const ix = 1 / (d.x || 1e-9), iy = 1 / (d.y || 1e-9), iz = 1 / (d.z || 1e-9);
    const end = o.z + d.z * max;
    for (let k = slab(Math.min(o.z, end)), last = slab(Math.max(o.z, end)); k <= last; k++) {
      for (const b of this.slabs.get(k) || NONE) {
        if (b.kind === 'void') continue;
        const x1 = (b.minx - o.x) * ix, x2 = (b.maxx - o.x) * ix;
        const y1 = (b.miny - o.y) * iy, y2 = (b.maxy - o.y) * iy;
        const z1 = (b.minz - o.z) * iz, z2 = (b.maxz - o.z) * iz;
        const tn = Math.max(Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2));
        const tf = Math.min(Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2));
        if (!(tn > tf || tn < 0 || tn >= max)) return true;
      }
    }
    return false;
  }
}
