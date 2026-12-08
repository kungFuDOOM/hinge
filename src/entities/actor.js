import * as THREE from 'three';
import { clamp } from '../core/utils.js';

/*
 * Ported from BVS src/entities/actor.js: exponential acceleration, gravity 16, floor snap,
 * soft separation. Navigation was stripped. `game.world.collision` is the ACTIVE timeline's
 * collision: the shift swaps that pointer, so movement always resolves against the timeline
 * the player is in on this very tick.
 */
let nextId = 1;

export class Actor {
  constructor(kind, maxHp, radius = 0.4) {
    this.id = nextId++;
    this.kind = kind;
    this.pos = new THREE.Vector3();
    this.vel = new THREE.Vector3();
    this.yaw = 0;
    this.maxHp = this.hp = maxHp;
    this.radius = radius;
    this.vy = 0;
  }

  get alive() { return this.hp > 0; }

  move(game, wx, wz, dt, accel = 9) {
    const col = game.world.collision;
    const k = 1 - Math.exp(-accel * dt);
    this.vel.x += (wx - this.vel.x) * k;
    this.vel.z += (wz - this.vel.z) * k;
    this.pos.x += this.vel.x * dt;
    this.pos.z += this.vel.z * dt;
    col.resolve(this.pos, this.radius);
    this.vy -= 16 * dt;
    this.pos.y += this.vy * dt;
    const floor = col.floorAt(this.pos.x, this.pos.z, this.pos.y, this.radius);
    if (this.pos.y <= floor) { this.pos.y = floor; this.vy = 0; }
  }

  separateFrom(o, dt) {
    if (o === this || !o.alive) return;
    const dx = this.pos.x - o.pos.x, dz = this.pos.z - o.pos.z, d = Math.hypot(dx, dz), min = this.radius + o.radius + 0.15;
    if (d < min && d > 1e-4) {
      const p = clamp((min - d) * dt * 6, 0, 0.2);
      this.pos.x += (dx / d) * p; this.pos.z += (dz / d) * p;
    }
  }
}
