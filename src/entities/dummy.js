import * as THREE from 'three';
import { damp, raySphere, rand } from '../core/utils.js';
import { LAYER } from '../world/world.js';

/*
 * Target dummy. Takes hitscan hits (body / head), flinches away from the shot, topples on a
 * "kill" (BVS corpse topple, simplified: axis = up x shotDir, accelerating spin, one bounce),
 * then pops back after a short wait. A dummy can belong to one timeline: then it lives on that
 * layer and only shots fired in that timeline can hit it (a shot belongs to the destination
 * timeline, design doc 13.7).
 */
const RESPAWN = 2.2;
const UP = new THREE.Vector3(0, 1, 0);
const _axis = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _c = new THREE.Vector3();

const COLORS = { both: 0xd9c79a, then: 0xe0b45a, now: 0x8fb8b0 };

export class Dummy {
  constructor(scene, [x, z, timeline = 'both', strafe = 0, y = 0], shared) {
    this.home = new THREE.Vector3(x, y, z);
    this.pos = this.home.clone();
    this.timeline = timeline;
    this.strafe = strafe;
    this.radius = 0.32;
    this.maxHp = this.hp = 100;
    this.phase = Math.random() * 6;
    this.root = new THREE.Group();
    this.tilt = new THREE.Group(); // pivots at the feet for flinch and topple
    this.root.add(this.tilt);
    const body = new THREE.MeshStandardMaterial({ color: COLORS[timeline], roughness: 0.85, emissive: 0xffffff, emissiveIntensity: 0 });
    this.mat = body;
    const add = (geo, mat, px, py, pz) => { const m = new THREE.Mesh(geo, mat); m.position.set(px, py, pz); m.castShadow = true; this.tilt.add(m); return m; };
    add(shared.base, shared.dark, 0, 0.04, 0);
    add(shared.post, shared.dark, 0, 0.3, 0);
    add(shared.torso, body, 0, 0.95, 0);
    add(shared.ring, shared.red, 0, 1.05, 0).rotation.x = Math.PI / 2;
    add(shared.head, body, 0, 1.62, 0);
    this.root.position.copy(this.pos);
    this.root.traverse((o) => o.layers.set(LAYER[timeline]));
    scene.add(this.root);
    this.flinch = 0; this.flinchView = 0; this.flinchAxis = new THREE.Vector3(1, 0, 0);
    this.fall = 0; this.spin = 0; this.deadT = 0; this.flashT = 0; this.bounced = false; this.pop = 1;
  }

  get alive() { return this.hp > 0; }
  get solid() { return this.alive; }
  /** Whether this dummy exists in the given timeline. */
  inTimeline(tl) { return this.timeline === 'both' || this.timeline === tl; }

  /** Ray test: head sphere, then a stack of spheres for the torso. */
  hitTest(o, d) {
    if (!this.alive) return null;
    const p = this.pos;
    const th = raySphere(o, d, _c.set(p.x, p.y + 1.62, p.z), 0.21);
    let best = th, part = th < Infinity ? 'head' : null;
    for (const y of [0.62, 0.85, 1.08, 1.3]) {
      const t = raySphere(o, d, _c.set(p.x, p.y + y, p.z), 0.3);
      if (t < best) { best = t; part = 'body'; }
    }
    return part ? { t: best, part } : null;
  }

  hit(dmg, dir, head) {
    this.hp -= dmg;
    this.flashT = 0.08;
    _axis.crossVectors(UP, dir).normalize();
    if (_axis.lengthSq() < 1e-6) _axis.set(1, 0, 0);
    this.flinchAxis.copy(_axis);
    this.flinch = Math.min(1, this.flinch + (head ? 0.9 : 0.55));
    if (this.hp <= 0) {
      this.hp = 0; this.deadT = 0; this.fall = 0; this.spin = 1.5; this.bounced = false;
      this.fallAxis = _axis.clone().applyAxisAngle(UP, rand(-0.3, 0.3));
      return true;
    }
    return false;
  }

  update(dt, time, game) {
    if (this.strafe && this.alive) this.pos.x = this.home.x + Math.sin(time * 1.25 + this.phase) * this.strafe;
    this.flashT -= dt;
    this.mat.emissiveIntensity = this.flashT > 0 ? 0.6 : 0;
    this.flinch = damp(this.flinch, 0, 8, dt);
    this.flinchView = damp(this.flinchView, this.flinch, 30, dt);
    if (this.alive) {
      this.pop = damp(this.pop, 1, 14, dt);
      _q.setFromAxisAngle(this.flinchAxis, this.flinchView * 0.35);
      this.tilt.quaternion.copy(_q);
      this.tilt.scale.setScalar(this.pop);
    } else {
      this.deadT += dt;
      if (this.fall < Math.PI / 2) {
        this.spin += (1.5 + Math.sin(this.fall) * 9) * dt;
        this.fall += this.spin * dt;
        if (this.fall >= Math.PI / 2) {
          this.fall = Math.PI / 2;
          if (!this.bounced) { this.bounced = true; this.spin = -this.spin * 0.22; this.fall -= 0.01; game.audio.play('topple', this.pos, 0.6); }
        }
      }
      _q.setFromAxisAngle(this.fallAxis, Math.min(this.fall, Math.PI / 2));
      this.tilt.quaternion.copy(_q);
      if (this.deadT > RESPAWN - 0.35) this.tilt.scale.setScalar(Math.max(0.01, 1 - (this.deadT - (RESPAWN - 0.35)) / 0.35));
      if (this.deadT > RESPAWN) {
        this.hp = this.maxHp; this.fall = 0; this.pop = 0.01; this.tilt.scale.setScalar(0.01);
        game.audio.play('respawn', this.pos, 0.5);
        game.fx.flash(_c.set(this.pos.x, this.pos.y + 1, this.pos.z), [2.5, 2.2, 1.4], 1.4, 0.18);
      }
    }
    this.root.position.copy(this.pos);
  }
}

export function dummyShared() {
  return {
    base: new THREE.CylinderGeometry(0.35, 0.4, 0.08, 16),
    post: new THREE.CylinderGeometry(0.05, 0.05, 0.6, 8),
    torso: new THREE.CapsuleGeometry(0.28, 0.55, 4, 12),
    ring: new THREE.TorusGeometry(0.29, 0.035, 6, 20),
    head: new THREE.SphereGeometry(0.2, 16, 12),
    dark: new THREE.MeshStandardMaterial({ color: 0x3a3632, roughness: 0.7 }),
    red: new THREE.MeshStandardMaterial({ color: 0xc8321e, roughness: 0.6 }),
  };
}
