import * as THREE from 'three';
import { Actor } from './actor.js';
import { clamp, damp, lerp, rand } from '../core/utils.js';

/*
 * Ported from BVS src/entities/player.js: stance (sprint / crouch / slide), exponential
 * movement, BVS look (ADS scaling, recoil-aware pull-down), fire control with the 0.25 s
 * fire buffer, burst-shaped target+chaser recoil, spread/bloom cone, procedural reload
 * timings, and applyCamera() (bob, landing dip, shake, roll, sprint FOV).
 *
 * HINGE tuning (design doc 13.2): walk 5.4 / sprint 8.8, air accel 4, jump 6.0, coyote 0.1 s,
 * slide 0.7 s 11.5 -> 4.5, fall-speed FOV. HINGE additions: the shift FOV punch (two-stage
 * spring, target rate 9 / view rate 24) and the 0.01 rad shift pitch bump. Overcharge,
 * online revive and health regen were stripped.
 *
 * NOTHING here is reset by a shift: the shift moves the world, not the player.
 */
const MAG = 30;
export const FIRE_INTERVAL = 0.098;
export const ADS_TIME = 0.2;
export const SPRINT_OUT = 0.15;
export const SLIDE_TIME = 0.7;
export const COYOTE = 0.1;
export const SPEED = { walk: 5.4, sprint: 8.8, crouch: 2.7, ads: 3.1 };
export const RELOAD = {
  tactical: { time: 1.6 / 1.5, out: 0.2, in: 0.64 },
  empty: { time: 2.35 / 1.5, out: 0.14, in: 0.5, charge: 0.78 },
};

const smooth = (t) => t * t * (3 - 2 * t);

export class Player extends Actor {
  constructor() {
    super('player', 100, 0.38);
    this.spawn = new THREE.Vector3(0, 0, 36);
    this.reset();
  }

  reset() {
    this.hp = this.maxHp;
    this.pos.copy(this.spawn); this.vel.set(0, 0, 0); this.vy = 0;
    this.yaw = 0; this.pitch = 0.0;
    this.ammo = MAG; this.reserve = 240; this.magSize = MAG;
    this.reloadT = 0; this.reloadKind = 'tactical'; this.seated = false;
    this.fireT = 0; this.fireBuffer = 0; this.sinceShot = 9; this.burstShots = 0;
    this.eye = 1.5; this.bobPhase = 0; this.moveAmount = 0;
    this.spread = 0; this.bloom = 0; this.ads = 0; this.adsT = 0; this.shake = 0;
    this.kickP = 0; this.kickY = 0; this.recP = 0; this.recY = 0; this.punch = 0;
    this.sprinting = false; this.sprintOut = 0; this.sprintLock = false; this.lockMoved = false; this.sprintBlock = false; this.wantedSprint = false;
    this.crouched = false; this.crouching = false; this.slideT = 0; this.slideCool = 0; this.slide = 0;
    this.slideDir = new THREE.Vector2();
    this.grounded = true; this.coyote = COYOTE; this.dip = 0; this.dipView = 0; this.sprintFov = 0; this.fallFov = 0; this.deadT = 0;
    // shift camera springs: target is kicked by shiftEffects(), view chases it
    this.shiftFov = 0; this.shiftFovView = 0; this.bump = 0; this.bumpView = 0;
    this.dryT = 0;
  }

  get reloading() { return this.reloadT > 0; }
  get reloadProgress() { return this.reloadT > 0 ? clamp(1 - this.reloadT / RELOAD[this.reloadKind].time, 0, 1) : 0; }
  get aimYaw() { return this.yaw + this.recY; }
  get aimPitch() { return clamp(this.pitch + this.recP, -1.5, 1.5); }
  /** Standing height of the collision cylinder (the shift clearance test uses this). */
  get height() { return this.slideT > 0 ? 1.0 : this.crouching ? 1.25 : 1.6; }

  eyePos(out = new THREE.Vector3()) { return out.set(this.pos.x, this.pos.y + this.eye, this.pos.z); }

  forward(out = new THREE.Vector3()) {
    const c = Math.cos(this.aimPitch);
    return out.set(-Math.sin(this.aimYaw) * c, Math.sin(this.aimPitch), -Math.cos(this.aimYaw) * c);
  }

  look(game, cmd) {
    const scale = lerp(1, 0.6, this.ads);
    let dx = cmd.lookX || 0, dy = cmd.lookY || 0;
    if (cmd.padX || cmd.padY) {
      const k = lerp(1, 0.75, this.ads) * game.aimFriction();
      dx += cmd.padX * k; dy += cmd.padY * k;
    }
    dx *= scale; dy *= scale;
    // pulling down against recoil spends the recoil first, so recovery never overshoots
    if (dy > 0 && this.kickP > 0) {
      const used = Math.min(dy, this.kickP, this.recP > 0 ? this.recP : 0);
      this.kickP -= used; this.recP -= used; dy -= used;
    }
    this.yaw -= dx;
    this.pitch = clamp(this.pitch - dy, -1.45, 1.45);
  }

  stance(game, cmd, dt) {
    if (cmd.sprintToggle) { this.sprintLock = !this.sprintLock; this.lockMoved = false; if (this.sprintLock) this.crouched = false; }
    if (cmd.fire || cmd.ads) this.sprintLock = false;
    if (this.sprintLock) {
      if (cmd.forward > 0.5) this.lockMoved = true;
      else if (this.lockMoved) this.sprintLock = false;
    }
    const want = (cmd.sprint || this.sprintLock) && cmd.forward > 0.5;
    const fresh = want && !this.wantedSprint;
    this.wantedSprint = want;
    if (fresh) {
      this.crouched = false;
      this.sprintBlock = false;
      if (this.reloading && !cmd.ads && !cmd.fire) this.cancelReload();
    }
    if (!this.reloading) this.sprintBlock = false;

    this.slideCool -= dt;
    const press = cmd.crouchPressed || cmd.crouchToggle;
    if (this.slideT > 0) {
      this.slideT -= dt;
      if (press || cmd.jump) { this.slideT = 0; this.crouched = false; }
      if (this.slideT <= 0) { this.slideT = 0; this.slideCool = 0.35; }
    } else if (press && this.sprinting && this.grounded && this.slideCool <= 0) {
      const v = Math.hypot(this.vel.x, this.vel.z) || 1;
      this.slideDir.set(this.vel.x / v, this.vel.z / v);
      this.slideT = SLIDE_TIME;
      this.sprintLock = false; this.crouched = false;
      game.audio.play('slide');
    } else if (cmd.crouchToggle) this.crouched = !this.crouched;
    if (cmd.jump) this.crouched = false;

    const sliding = this.slideT > 0;
    this.crouching = !sliding && (cmd.crouch || this.crouched);
    this.sprinting = want && !sliding && !this.crouching && !cmd.ads && !cmd.fire && this.fireBuffer <= 0 && !this.reloading && !this.sprintBlock;
    this.sprintOut = this.sprinting ? SPRINT_OUT : Math.max(0, this.sprintOut - dt);
  }

  update(game, cmd, dt) {
    this.look(game, cmd);
    if (cmd.firePressed) this.fireBuffer = 0.25;
    this.stance(game, cmd, dt);

    const sliding = this.slideT > 0;
    const speed = this.crouching ? SPEED.crouch : this.sprinting ? SPEED.sprint : this.adsT > 0.5 ? SPEED.ads : SPEED.walk;
    let f = cmd.forward, s = cmd.strafe;
    const len = Math.max(1, Math.hypot(f, s));
    f /= len; s /= len;
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    let wx = (-sy * f + cy * s) * speed, wz = (-cy * f - sy * s) * speed;
    if (sliding) {
      const v = lerp(4.5, 11.5, this.slideT / SLIDE_TIME);
      wx = this.slideDir.x * v; wz = this.slideDir.y * v;
    }
    // coyote time: a jump still counts for 0.1 s after walking off an edge
    if (cmd.jump && (this.grounded || this.coyote > 0)) { this.vy = 6.0; this.coyote = 0; this.grounded = false; }
    const wasAir = !this.grounded, falling = -this.vy;
    this.move(game, wx, wz, dt, this.vy === 0 ? (sliding ? 16 : 12) : 4);
    this.grounded = this.vy === 0;
    this.coyote = this.grounded ? COYOTE : Math.max(0, this.coyote - dt);
    if (wasAir && this.grounded && falling > 2) {
      this.dip = Math.min(1, falling / 7);
      game.audio.play('land', null, this.dip);
    }
    for (const d of game.dummies) if (d.solid && d.inTimeline(game.timeline)) this.separateFrom(d, dt);
    game.world.collision.resolve(this.pos, this.radius);

    const hs = Math.hypot(this.vel.x, this.vel.z);
    this.moveAmount = damp(this.moveAmount, this.grounded && !sliding ? Math.min(1, hs / SPEED.walk) : 0, 10, dt);
    const before = Math.floor(this.bobPhase / Math.PI);
    if (!sliding) this.bobPhase += hs * dt * (this.sprinting ? 1.35 : 1.55);
    if (this.grounded && !sliding && hs > 1.5 && Math.floor(this.bobPhase / Math.PI) !== before) game.audio.play('step', null, this.sprinting ? 0.8 : 0.5);

    this.eye = damp(this.eye, sliding ? 0.72 : this.crouching ? 1.0 : 1.5, sliding ? 15 : 12, dt);
    this.slide = damp(this.slide, sliding ? 1 : 0, 12, dt);
    const aiming = cmd.ads && !this.reloading;
    this.adsT = clamp(this.adsT + (aiming ? dt / ADS_TIME : -dt / 0.17), 0, 1);
    this.ads = smooth(this.adsT);
    this.shake = Math.max(0, this.shake - dt * 2.5);
    this.fallSpeed = this.grounded ? 0 : Math.max(0, -this.vy);

    this.weapon(game, cmd, dt);
    this.spread = damp(this.spread, this.moveAmount * 0.55 + (this.grounded ? 0 : 0.8) + (this.crouching ? -0.12 : 0) + (sliding ? 0.3 : 0), 8, dt);
  }

  weapon(game, cmd, dt) {
    this.fireT -= dt;
    this.sinceShot += dt;
    if (this.reloading) {
      const R = RELOAD[this.reloadKind];
      const a = this.reloadProgress;
      this.reloadT = Math.max(0, this.reloadT - dt);
      const b = this.reloadT > 0 ? this.reloadProgress : 1;
      const crossed = (m) => m !== undefined && a < m && b >= m;
      if (crossed(R.out)) game.audio.play('magout');
      if (crossed(R.in)) { this.fill(); game.audio.play('magin'); }
      if (crossed(R.charge)) game.audio.play('charge');
    }
    if (cmd.reload) this.reload();

    const wants = cmd.fire || this.fireBuffer > 0;
    if (wants && !this.reloading && this.fireT <= 0 && this.sprintOut <= 0) {
      if (this.ammo > 0) { this.shoot(game); this.fireBuffer = 0; }
      else if (this.reserve > 0) this.reload();
      else { this.fireT = 0.35; this.fireBuffer = 0; game.audio.play('empty'); }
    }
    this.fireBuffer = this.reloading ? 0 : Math.max(0, this.fireBuffer - dt);

    const resting = this.sinceShot > FIRE_INTERVAL * 1.6;
    if (resting) this.burstShots = 0;
    this.kickP = damp(this.kickP, 0, resting ? 8 : 1.1, dt);
    this.kickY = damp(this.kickY, 0, resting ? 8 : 1.1, dt);
    this.recP = damp(this.recP, this.kickP, 28, dt);
    this.recY = damp(this.recY, this.kickY, 28, dt);
    this.bloom = damp(this.bloom, 0, resting ? 9 : 0.8, dt);
    this.punch = damp(this.punch, 0, 16, dt);

    // a test range never runs dry
    this.dryT = this.reserve === 0 && this.ammo < 10 ? this.dryT + dt : 0;
    if (this.dryT > 2) { this.reserve = 240; this.dryT = 0; }
  }

  reload() {
    if (this.reloading || this.ammo >= this.magSize || this.reserve <= 0) return;
    this.reloadKind = this.ammo === 0 ? 'empty' : 'tactical';
    this.reloadT = RELOAD[this.reloadKind].time;
    this.seated = false;
    if (this.wantedSprint) { this.sprintBlock = true; this.sprinting = false; }
  }

  fill() {
    const take = Math.min(this.magSize - this.ammo, this.reserve);
    this.ammo += take; this.reserve -= take;
    this.seated = true;
  }

  cancelReload() { this.reloadT = 0; }

  cone() {
    const move = Math.max(0, this.spread);
    const hip = 0.007 + move * 0.022 + this.bloom * 0.026 - (this.crouching ? 0.002 : 0);
    const sights = 0.0012 + move * 0.005 + this.bloom * 0.008;
    return lerp(hip, sights, this.ads);
  }

  shoot(game) {
    this.ammo--;
    this.fireT = FIRE_INTERVAL;
    this.sinceShot = 0;
    this.burstShots++;
    const origin = this.eyePos(), dir = this.forward();
    const cone = this.cone(), r = Math.sqrt(Math.random()) * cone, a = rand(Math.PI * 2);
    const right = new THREE.Vector3(Math.cos(this.aimYaw), 0, -Math.sin(this.aimYaw));
    const up = right.clone().cross(dir);
    dir.addScaledVector(right, Math.cos(a) * r).addScaledVector(up, Math.sin(a) * r).normalize();
    game.playerShot(origin, dir);

    const k = lerp(1, 0.62, this.ads) * (this.crouching ? 0.8 : 1);
    const climb = this.burstShots === 1 ? 0.013 : this.burstShots < 4 ? 0.01 : 0.0135;
    this.kickP = Math.min(0.17, this.kickP + climb * k);
    this.kickY = clamp(this.kickY + (rand(-0.0065, 0.0065) + 0.001) * k, -0.05, 0.05);
    this.pitch = clamp(this.pitch + 0.0012 * k, -1.45, 1.45);
    this.bloom = Math.min(1, this.bloom + (this.burstShots <= 3 ? 0.035 : 0.12));
    this.punch = rand(-1, 1) * k;
    this.shake = Math.min(0.7, this.shake + 0.1);
    if (this.ammo === 0) this.reload();
  }

  /** Shift juice on the camera: +5 deg FOV punch and a 0.01 rad pitch bump. Never shake. */
  shiftKick() {
    this.shiftFov = 5;
    this.bump = 1;
  }

  applyCamera(camera, time, dt) {
    const bob = this.moveAmount * (1 - this.ads * 0.85) * (this.crouching ? 0.6 : 1) * (this.sprinting ? 1.45 : 1);
    this.dip = damp(this.dip, 0, 7, dt);
    this.dipView = damp(this.dipView, this.dip, 22, dt);
    // two-stage springs, like the land dip: target decays, the view chases it
    this.shiftFov = damp(this.shiftFov, 0, 9, dt);
    this.shiftFovView = damp(this.shiftFovView, this.shiftFov, 24, dt);
    this.bump = damp(this.bump, 0, 30, dt);
    this.bumpView = damp(this.bumpView, this.bump, 45, dt);
    const side = Math.cos(this.bobPhase) * 0.026 * bob;
    camera.position.set(
      this.pos.x + Math.cos(this.yaw) * side,
      this.pos.y + this.eye + Math.abs(Math.sin(this.bobPhase)) * 0.05 * bob - this.dipView * 0.2,
      this.pos.z - Math.sin(this.yaw) * side,
    );
    const sh = this.shake * this.shake * 0.018;
    camera.rotation.set(
      this.aimPitch + Math.sin(time * 61) * sh - this.dipView * 0.05 + this.bumpView * 0.01,
      this.aimYaw + Math.sin(time * 47) * sh,
      this.punch * 0.006 + this.slide * 0.065 + Math.sin(this.bobPhase) * 0.0045 * bob + Math.sin(time * 53) * sh,
      'YXZ',
    );
    this.sprintFov = damp(this.sprintFov, this.slide > 0.4 ? 9 : this.sprinting ? 7 : 0, 8, dt);
    this.fallFov = damp(this.fallFov, clamp((this.fallSpeed - 5) * 0.45, 0, 5), 6, dt);
    camera.fov = lerp(76 + this.sprintFov + this.fallFov, 48, this.ads) + this.shiftFovView;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }
}
