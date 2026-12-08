import * as THREE from 'three';

/*
 * The shift core (design doc 4.1, 4.4, 12.1 F1, 13.3).
 *
 * Contract:
 *  - Edge-triggered press arrives in the input command and is handled FIRST in Game.update(),
 *    before the player moves, so this tick's movement resolves against the new timeline and
 *    this frame's render shows it. No wind-up: the swap is the first thing that happens.
 *  - 0.2 s input buffer: a press during the lockout is queued, not dropped, and fires on the
 *    first tick the lockout is over.
 *  - 0.18 s re-shift lockout after a shift; 0.35 s after a denial.
 *  - Nothing about the player is reset (velocity, vy, aim, recoil, ADS, slide, sprint, reload).
 *    Clearance may move the feet up to 0.6 m; that is the only thing that changes.
 *  - Clearance: if the destination has solid geometry where the player stands, push out using
 *    the destination Collision.resolve() (then a short lift, then a ring search like BVS
 *    findPhaseSpot) within 0.6 m. Otherwise refuse loudly (Game.denyEffects).
 */
export const SHIFT = { buffer: 0.2, lockout: 0.18, clearance: 0.6, denyLock: 0.35 };

const _try = new THREE.Vector3();
const _best = new THREE.Vector3();
const _hits = [];
const _probe = [];

export class ShiftController {
  constructor() {
    this.buffer = 0; this.lock = 0; this.lockMax = SHIFT.lockout; this.denied = false;
    this.count = 0; this.denies = 0; this.buffered = 0; this.pushes = 0; this.presses = 0;
    this.pressFrame = -1; this.pressAt = 0; this.pressBuffered = false;
    this.last = { frames: 0, ms: 0, buffered: false, frame: -1, push: 0 };
    this.maxUnbufferedFrames = 0;
  }

  /** Call first in the tick. Returns true when a swap happened this tick. */
  update(game, cmd, dt, frame) {
    this.lock = Math.max(0, this.lock - dt);
    if (cmd.shift) {
      this.presses++;
      this.pressFrame = frame; this.pressAt = cmd.shiftAt || performance.now();
      this.pressBuffered = this.lock > 0;
      if (this.pressBuffered) this.buffered++;
      this.buffer = SHIFT.buffer;
    }
    if (this.buffer > 0 && this.lock <= 0) {
      this.buffer = 0;
      return this.attempt(game, frame);
    }
    this.buffer = Math.max(0, this.buffer - dt);
    return false;
  }

  attempt(game, frame) {
    const { world, player } = game;
    const to = world.timeline === 'then' ? 'now' : 'then';
    const dest = world.collisions[to];
    const spot = this.clearance(dest, player);
    if (!spot) {
      this.denies++;
      this.lock = this.lockMax = SHIFT.denyLock;
      this.denied = true;
      game.denyEffects(to, dest.overlaps(player.pos, player.radius, player.height, []));
      return false;
    }
    const push = Math.hypot(spot.x - player.pos.x, spot.y - player.pos.y, spot.z - player.pos.z);
    if (push > 0) { player.pos.copy(spot); this.pushes++; }
    // ---- the swap: collision pointer, camera layer mask, look uniforms. Nothing else. ----
    game.swapTimeline(to);
    this.count++;
    this.lock = this.lockMax = SHIFT.lockout;
    this.denied = false;
    const frames = frame - this.pressFrame;
    this.last = { frames, ms: performance.now() - this.pressAt, buffered: this.pressBuffered, frame, push };
    if (!this.pressBuffered) this.maxUnbufferedFrames = Math.max(this.maxUnbufferedFrames, frames);
    game.shiftEffects(to, push);
    return true;
  }

  /** A legal standing spot in `dest` within 0.6 m of the player, or null. */
  clearance(dest, player) {
    const pos = player.pos, r = player.radius, h = player.height, max = SHIFT.clearance;
    if (!dest.overlaps(pos, r, h, _hits).length) return pos.clone();
    const ok = (p) => Math.hypot(p.x - pos.x, p.y - pos.y, p.z - pos.z) <= max + 1e-6 && !dest.overlaps(p, r, h, _probe).length;
    // 1) the destination's own push-out (BVS cylinder resolve)
    _try.copy(pos);
    dest.resolve(_try, r, h, 4);
    if (ok(_try)) return _try.clone();
    // 2) a short lift onto what we are embedded in (landing a shift a little low on a ledge)
    let top = -Infinity;
    for (const b of _hits) top = Math.max(top, b.maxy);
    if (top - pos.y <= max) { _try.set(pos.x, top, pos.z); if (ok(_try)) return _try.clone(); }
    // 3) ring search, nearest first (BVS findPhaseSpot precedent)
    let best = Infinity;
    for (let ring = 1; ring <= 6 && best === Infinity; ring++) {
      const rad = (max * ring) / 6;
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        _try.set(pos.x + Math.cos(a) * rad, pos.y, pos.z + Math.sin(a) * rad);
        if (ok(_try) && rad < best) { best = rad; _best.copy(_try); }
      }
    }
    return best < Infinity ? _best.clone() : null;
  }

  /** 0..1 for the HUD lockout ring. */
  get lockFrac() { return this.lock > 0 ? this.lock / this.lockMax : 0; }
}
