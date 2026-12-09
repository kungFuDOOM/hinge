import * as THREE from 'three';
import { Player } from '../entities/player.js';
import { Dummy, dummyShared } from '../entities/dummy.js';
import { ShiftController } from './shift.js';
import { DUMMIES, CHECKPOINTS } from '../world/level.js';
import { LAYER } from '../world/world.js';
import { settings } from '../core/settings.js';
import { rand } from '../core/utils.js';

/*
 * Game state and the two "one event, many channels" functions:
 *  - ownShotEffects(): ported from BVS game.js (viewmodel kick, tracer from the on-screen
 *    muzzle, muzzle light, casing with player velocity, layered rifle sound, rumble)
 *  - shiftEffects(to): design doc 4.2, every channel of the shift fired together
 *  - denyEffects(): design doc 4.4
 * Tick order (update): juice decay -> SHIFT -> player -> dummies -> fall check. The shift is
 * handled before movement so the swap lands on the same tick its input was read.
 */
const EJECT_AT = new THREE.Vector3(0.045, 0.02, -0.02);
const _muzzle = new THREE.Vector3(), _start = new THREE.Vector3(), _eject = new THREE.Vector3(), _vel = new THREE.Vector3();
const _eye = new THREE.Vector3(), _dir = new THREE.Vector3(), _to = new THREE.Vector3();
const THREADS = {
  then: [new THREE.Color(0.25, 0.45, 1.0), new THREE.Color(1.0, 0.78, 0.3)], // blue-gold
  now: [new THREE.Color(0.9, 0.12, 0.1), new THREE.Color(0.55, 0.58, 0.6)], // scarlet-grey
};
const DUST = { then: [0.45, 0.36, 0.24], now: [0.3, 0.33, 0.33] };

export class Game {
  constructor({ scene, camera, world, fx, audio, hud, viewmodel, pipeline }) {
    Object.assign(this, { scene, camera, world, fx, audio, hud, viewmodel, pipeline });
    this.player = new Player();
    this.shift = new ShiftController();
    const shared = dummyShared();
    this.dummies = DUMMIES.map((d) => new Dummy(scene, d, shared));
    this.muzzleLight = new THREE.PointLight(0xffa850, 0, 14, 1.8); // fixed light pool: always present
    scene.add(this.muzzleLight);
    this.muzzleT = 0;
    this.juice = { flash: 0, ca: 0, threads: 0 };
    this.time = 0; this.frame = 0;
    this.hits = 0; this.kills = 0;
    this.rumble = () => {};
  }

  get timeline() { return this.world.timeline; }

  reset(timeline = this.world.timeline) {
    this.player.reset();
    this.swapTimeline(timeline);
    this.audio.setBeds(timeline);
    this.viewmodel.timeline = timeline;
  }

  /** The swap itself (called by the shift controller, or directly by test hooks / reset). */
  swapTimeline(to) {
    this.world.setTimeline(to, this.camera, this.pipeline.uniforms);
    this.audio.timeline = to;
  }

  update(dt, cmd) {
    this.time += dt;
    this.decayJuice(dt);
    // 1. SHIFT FIRST: reads this tick's command and swaps before anything moves
    this.shift.update(this, cmd, dt, this.frame);
    this.viewmodel.lockFrac = this.shift.lockFrac;
    // 2. the player moves against the (possibly new) active collision
    this.player.update(this, cmd, dt);
    for (const d of this.dummies) d.update(dt, this.time, this);
    this.muzzleT -= dt;
    this.muzzleLight.intensity = this.muzzleT > 0 ? 30 : 0;
    // falling into the pit puts you back on the last solid ground of the route
    if (this.player.pos.y < -3) this.respawn();
  }

  respawn() {
    const p = this.player, z = p.pos.z;
    const cp = CHECKPOINTS.find((c) => z >= c.minZ) || CHECKPOINTS[0];
    p.pos.set(...cp.pos); p.vel.set(0, 0, 0); p.vy = 0; p.yaw = cp.yaw; p.slideT = 0;
    this.hud.toast(this.world.timeline === 'then' ? 'The bridge stands in THEN.' : 'Back to the terrace.');
    this.audio.play('land', null, 0.6);
  }

  /** Stick-only aim friction, as in BVS game.js aimFriction(), against live dummies in this timeline. */
  aimFriction() {
    const p = this.player, eye = p.eyePos(_eye), dir = p.forward(_dir);
    let k = 1;
    for (const d of this.dummies) {
      if (!d.alive || !d.inTimeline(this.timeline)) continue;
      _to.set(d.pos.x, d.pos.y + 1.1, d.pos.z).sub(eye);
      const dist = _to.length();
      if (dist > 45 || dist < 0.5) continue;
      const off = Math.acos(Math.min(1, _to.dot(dir) / dist)), size = Math.atan2(0.6, dist);
      if (off > size * 1.6) continue;
      k = Math.min(k, 0.58 + 0.42 * Math.max(0, Math.min(1, (off - size * 0.6) / size)));
    }
    return k;
  }

  /** Hitscan. Uses the active timeline only: a shot belongs to the timeline you are in. */
  playerShot(origin, dir) {
    const tl = this.timeline;
    const wall = this.world.collision.raycast(origin, dir, 160);
    let t = wall?.t ?? 160, target = null, part = null;
    for (const d of this.dummies) {
      if (!d.inTimeline(tl)) continue;
      const h = d.hitTest(origin, dir);
      if (h && h.t < t) { t = h.t; target = d; part = h.part; }
    }
    const end = origin.clone().addScaledVector(dir, t);
    this.ownShotEffects(origin, dir, end);
    if (target) {
      const head = part === 'head';
      const dmg = Math.round((head ? 56 : 25) * rand(0.92, 1.08));
      this.hud.damageNumber(end, dmg, head);
      const killed = target.hit(dmg, dir, head);
      this.hits++; if (killed) this.kills++;
      this.hud.hitmarker(killed, head);
      this.audio.play(head ? 'headshot' : 'hit');
      this.audio.play('clank', target.pos, 0.4);
      if (killed) this.audio.play('kill');
      this.fx.sparks(end, _dir.copy(dir).negate(), [4, 3, 1.6], head ? 12 : 6, 3.5, 0.06);
      this.rumble(killed ? 0.5 : 0.2, head ? 0.8 : 0.4, killed ? 160 : 80);
    } else if (wall) {
      const layer = wall.box === 'ground' ? 0 : LAYER[wall.box.tl];
      this.fx.impact(wall, layer, DUST[tl]);
      if (Math.random() < 0.35) this.audio.play('ricochet', wall.point, 0.7);
    }
  }

  ownShotEffects(origin, dir, end) {
    this.viewmodel.fire();
    const muzzle = this.viewmodel.muzzleWorld(this.camera, undefined, _muzzle);
    const start = _start.copy(muzzle).addScaledVector(dir, 0.6);
    this.fx.tracer(start, end, 0xffc266, 0.007, 0.06);
    this.muzzleLight.position.copy(origin).addScaledVector(dir, 1.1);
    this.muzzleT = 0.055;
    const eject = this.viewmodel.muzzleWorld(this.camera, EJECT_AT, _eject);
    const toss = _vel.set(1, 0, 0).applyQuaternion(this.camera.quaternion).multiplyScalar(rand(1.6, 2.4));
    toss.y += rand(1, 1.8);
    const p = this.player;
    this.fx.shell(eject, toss.add(p.vel), this.world.collision.floorAt(p.pos.x, p.pos.z, p.pos.y + 0.1, 0.3));
    this.audio.play('rifle', null, 0.6);
    this.rumble(0.12, 0.35, 70);
  }

  /**
   * Every channel of one shift, design doc 4.2. The world swap already happened this tick;
   * all of this decorates the frame after it (and this frame's render picks up flash/CA/FOV).
   */
  shiftEffects(to, push = 0) {
    const k = settings.flash; // photosensitivity scale (flash + CA), design doc 13.3
    this.juice.flash = 1 * k; // shiftFlash: <= 0.25 lift, 90 ms decay
    this.juice.ca = 1 * Math.max(0.35, k); // caBoost: x4 edge CA, 120 ms
    this.juice.threads = 1; // thread weave, 120 ms
    const u = this.pipeline.uniforms;
    u.threadA.value.copy(THREADS[to][0]); u.threadB.value.copy(THREADS[to][1]);
    this.applyJuice();
    this.player.shiftKick(); // +5 deg FOV punch (two-stage spring) + 0.01 rad pitch bump, no shake
    this.viewmodel.hingeKick(to); // left-hand Hinge kick + strip flash in the timeline colour
    this.audio.shift(to); // transient, E/A tone, sub, tail of the timeline left, bed crossfade, duck
    this.hud.shift(to, push); // crosshair pip flips, lockout ring fills
    this.rumble(0.25, 0.6, 60);
  }

  /** A refused shift, design doc 4.4: buzz, sideways jolt, rumble, ghost of what blocked it. */
  denyEffects(to, blockers) {
    this.audio.deny();
    this.viewmodel.denyJolt();
    this.rumble(0.6, 0.2, 120);
    this.world.showGhosts(blockers);
    this.hud.deny(to);
  }

  decayJuice(dt) {
    const j = this.juice;
    j.flash = Math.max(0, j.flash - dt / 0.09);
    j.ca = Math.max(0, j.ca - dt / 0.12);
    j.threads = Math.max(0, j.threads - dt / 0.12);
    this.applyJuice();
  }

  applyJuice() {
    const u = this.pipeline.uniforms, j = this.juice;
    u.shiftFlash.value = 0.25 * j.flash;
    u.caBoost.value = 1 + 3 * j.ca;
    u.threads.value = j.threads;
  }
}
