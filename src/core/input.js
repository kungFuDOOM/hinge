import { clamp } from './utils.js';
import { settings } from './settings.js';
import { PAD } from './gamepad.js';

/*
 * Ported from BVS src/core/input.js: one command per frame, look already in radians,
 * raw pointer lock (unadjustedMovement) with fallback, and the 900-count spike filter.
 * Touch was stripped. HINGE adds `shift`: an edge-triggered button on Q, Mouse4 (button 3)
 * and gamepad LB, read here and consumed first thing in Game.update().
 */
const MOUSE_RAD = 0.0022; // radians per count at sensitivity 1
const PAD_YAW = 3.1, PAD_PITCH = 2.1; // radians per second at full deflection

export const idleCommand = () => ({
  forward: 0, strafe: 0, sprint: false, sprintToggle: false, crouch: false, crouchPressed: false, crouchToggle: false,
  jump: false, reload: false, fire: false, firePressed: false, ads: false, lookX: 0, lookY: 0, padX: 0, padY: 0,
  shift: false, shiftAt: 0,
});

/** Maps keyboard, mouse and gamepad to one command; gameplay never reads raw events. */
export class Input {
  constructor(element, { pad }) {
    this.el = element;
    this.pad = pad;
    this.keys = new Set();
    this.mouse = { dx: 0, dy: 0, fire: false, ads: false };
    this.pressed = new Set();
    this.enabled = false;
    this.state = idleCommand();
    this.lastDevice = 'kb';
    this.shiftAt = 0; // performance.now() of the first unread shift press, for the latency readout
    const shiftPress = (stamp) => { if (!this.pressed.has('Shift')) this.shiftAt = stamp; this.pressed.add('Shift'); };
    addEventListener('keydown', (e) => {
      if (this.enabled && ['Space', 'Tab'].includes(e.code)) e.preventDefault();
      if (!e.repeat) {
        this.pressed.add(e.code);
        if (e.code === 'KeyQ' && this.enabled) shiftPress(performance.now());
      }
      this.keys.add(e.code);
      this.lastDevice = 'kb';
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.reset());
    addEventListener('mousemove', (e) => {
      if (!this.enabled || !this.locked) return;
      // some browsers emit a huge spike right after locking
      if (Math.abs(e.movementX) > 900 || Math.abs(e.movementY) > 900) return;
      this.mouse.dx += e.movementX; this.mouse.dy += e.movementY;
    });
    // mousedown goes on window: while locked every event lands on the canvas anyway, and the
    // side buttons must be caught before the browser treats them as Back / Forward
    addEventListener('mousedown', (e) => {
      if (e.button === 3 || e.button === 4) e.preventDefault();
      if (!this.enabled) return;
      this.lastDevice = 'kb';
      if (e.button === 0) { this.mouse.fire = true; this.pressed.add('Fire'); }
      if (e.button === 2) this.mouse.ads = true;
      if (e.button === 3) shiftPress(performance.now());
    });
    addEventListener('mouseup', (e) => {
      if (e.button === 3 || e.button === 4) e.preventDefault();
      if (e.button === 0) this.mouse.fire = false;
      if (e.button === 2) this.mouse.ads = false;
    });
    addEventListener('auxclick', (e) => { if (e.button === 3 || e.button === 4) e.preventDefault(); });
    addEventListener('contextmenu', (e) => e.preventDefault());
  }

  get locked() { return document.pointerLockElement === this.el; }

  /** Locks the pointer, asking for unaccelerated 1:1 movement where the browser offers it. */
  lock() {
    const plain = () => { try { this.el.requestPointerLock?.()?.catch?.(() => {}); } catch { /* unavailable: keep playing */ } };
    try { this.el.requestPointerLock?.({ unadjustedMovement: true })?.catch?.((err) => { if (err?.name === 'NotSupportedError') plain(); }); }
    catch { plain(); }
  }

  down(...codes) { return codes.some((c) => this.keys.has(c)); }
  hit(code) { return this.pressed.has(code); }

  /** Builds this frame's command. Look values are radians. */
  command(dt) {
    const k = (...c) => (this.down(...c) ? 1 : 0);
    const g = this.pad, s = settings.sensitivity;
    const gp = (b) => g.pressed.has(b), gh = (b) => g.held.has(b);
    if (g.held.size || g.move[0] || g.move[1] || g.look[0] || g.look[1]) this.lastDevice = 'pad';
    const boost = 1 + g.boost * 0.35;
    const padShift = gp(PAD.LB);
    if (padShift && !this.hit('Shift')) this.shiftAt = performance.now();
    this.state = {
      forward: clamp(k('KeyW', 'ArrowUp') - k('KeyS', 'ArrowDown') - g.move[1], -1, 1),
      strafe: clamp(k('KeyD', 'ArrowRight') - k('KeyA', 'ArrowLeft') + g.move[0], -1, 1),
      sprint: !!k('ShiftLeft', 'ShiftRight'),
      sprintToggle: gp(PAD.L3),
      crouch: !!k('KeyC', 'ControlLeft'),
      crouchPressed: this.hit('KeyC') || this.hit('ControlLeft'),
      crouchToggle: gp(PAD.B),
      jump: this.hit('Space') || gp(PAD.A),
      reload: this.hit('KeyR') || gp(PAD.X),
      fire: this.mouse.fire || this.hit('Fire') || gh(PAD.RT),
      firePressed: this.hit('Fire') || gp(PAD.RT),
      ads: this.mouse.ads || gh(PAD.LT),
      lookX: this.mouse.dx * MOUSE_RAD * s,
      lookY: this.mouse.dy * MOUSE_RAD * s,
      padX: g.look[0] * PAD_YAW * boost * s * dt,
      padY: g.look[1] * PAD_PITCH * s * dt,
      // edge-triggered: one press is one shift request, however long it is held
      shift: this.hit('Shift') || padShift,
      shiftAt: this.shiftAt,
    };
    return this.state;
  }

  endFrame() { this.pressed.clear(); this.mouse.dx = this.mouse.dy = 0; this.pad.pressed.clear(); }

  reset() {
    this.keys.clear(); this.mouse.fire = this.mouse.ads = false;
    this.state = idleCommand();
    this.endFrame();
  }
}
