/** Standard-mapping gamepad polling (Xbox layout). */
export const PAD = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, VIEW: 8, MENU: 9, L3: 10, R3: 11, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };

/** Radial deadzone with an exponential response curve; returns [x, y] in the unit disc. */
export function shapeStick(x, y, dead = 0.15, curve = 1) {
  const m = Math.hypot(x, y);
  if (!(m > dead)) return [0, 0];
  const k = Math.pow(Math.min(1, (m - dead) / (0.97 - dead)), curve) / m;
  return [x * k, y * k];
}

export class Gamepads {
  constructor() {
    this.prev = [];
    this.index = null;
    this.onConnection = () => {};
    this.clear();
  }

  clear() {
    this.pressed = new Set();
    this.held = new Set();
    this.move = [0, 0];
    this.look = [0, 0];
    this.boost = 0;
  }

  get connected() { return this.index !== null; }

  find() {
    const list = navigator.getGamepads?.() || [];
    let first = null;
    for (const p of list) {
      if (!p || p.connected === false) continue;
      if (p.index === this.index) return p;
      first ||= p;
    }
    return first;
  }

  poll(dt) {
    const pad = this.find();
    if (!pad) {
      if (this.index !== null) { this.index = null; this.prev = []; this.clear(); this.onConnection(false); }
      return;
    }
    if (this.index === null) { this.index = pad.index; this.prev = []; this.onConnection(true); }
    this.index = pad.index;
    this.pressed.clear(); this.held.clear();
    pad.buttons.forEach((b, i) => {
      const value = typeof b === 'number' ? b : b.value;
      const down = i === PAD.LT || i === PAD.RT ? value > (this.prev[i] ? 0.2 : 0.35) : !!(b.pressed || value > 0.5);
      if (down) this.held.add(i);
      if (down && !this.prev[i]) this.pressed.add(i);
      this.prev[i] = down;
    });
    const a = pad.axes;
    this.move = shapeStick(a[0] || 0, a[1] || 0, 0.16, 1.15);
    this.look = shapeStick(a[2] || 0, a[3] || 0, 0.13, 1.9);
    // holding the stick against the rim ramps up the turn rate
    this.boost = Math.abs(this.look[0]) > 0.92 ? Math.min(1, this.boost + dt * 2.5) : 0;
  }

  rumble(strong, weak, ms) {
    const pad = this.connected ? this.find() : null;
    try { pad?.vibrationActuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: strong, weakMagnitude: weak })?.catch?.(() => {}); } catch { /* unsupported */ }
  }
}
