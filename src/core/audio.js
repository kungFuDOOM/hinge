import { clamp, rand } from './utils.js';

/*
 * Ported from BVS src/core/audio.js: burst() (noise from a random offset through a swept
 * biquad) and tone() (swept oscillator), the out() positional gain/pan chain, the master +
 * compressor, and the gun / foley / hit recipes.
 * HINGE adds: shift_then / shift_now / deny recipes (design doc 4.2 / 4.4), two ambience beds
 * that always run and swap gains with a 25 ms equal-power crossfade, and duck() on the beds
 * (BVS ducks its music; HINGE has no music bank yet, so the beds take the duck).
 * BVS music, core hum and wave stingers were stripped.
 */
const LEVEL = 0.6;

export class Audio {
  constructor() {
    this.ctx = null; this.listener = { x: 0, z: 0, yaw: 0 }; this.muted = false; this.held = false;
    this.timeline = 'then';
    this.stats = { shifts: 0, denies: 0 };
  }

  unlock(gesture = false) {
    if (!gesture && navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const c = (this.ctx = new AC({ latencyHint: 'interactive' }));
      const comp = c.createDynamicsCompressor();
      comp.connect(c.destination);
      this.master = c.createGain();
      this.master.gain.value = this.level();
      this.master.connect(comp);
      this.noise = c.createBuffer(1, c.sampleRate * 2, c.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      this.ambience();
    }
    this.resume();
  }

  level() { return this.muted || this.held ? 0 : LEVEL; }
  toggleMute() { this.muted = !this.muted; if (this.master) this.master.gain.value = this.level(); }
  hold(on) { this.held = on; if (this.master) this.master.gain.value = this.level(); }
  suspend() { this.ctx?.suspend().catch(() => {}); }
  resume() {
    if (this.ctx && !document.hidden && this.ctx.state !== 'running' && this.ctx.state !== 'closed') this.ctx.resume().catch(() => {});
  }
  get live() { return !!this.ctx && this.ctx.state === 'running'; }

  out(pos, vol, dest = this.master) {
    const c = this.ctx;
    let pan = 0;
    if (pos) {
      const dx = pos.x - this.listener.x, dz = pos.z - this.listener.z, d = Math.hypot(dx, dz);
      vol *= 1 / (1 + (d / 11) ** 1.6);
      if (d > 0.5) pan = clamp((dx * Math.cos(this.listener.yaw) - dz * Math.sin(this.listener.yaw)) / d, -1, 1) * 0.8;
    }
    const g = c.createGain(); g.gain.value = vol;
    const p = c.createStereoPanner(); p.pan.value = pan;
    g.connect(p).connect(dest);
    return g;
  }

  burst(dest, { type = 'lowpass', f0 = 2000, f1 = 200, dur = 0.2, gain = 1, q = 0.8, delay = 0 }) {
    const c = this.ctx, t = c.currentTime + delay;
    const s = c.createBufferSource(); s.buffer = this.noise;
    const f = c.createBiquadFilter(); f.type = type; f.Q.value = q;
    f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(Math.max(30, f1), t + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    s.connect(f).connect(g).connect(dest);
    s.start(t, rand(0, 1.2), dur + 0.05);
  }

  tone(dest, { type = 'sine', f0 = 440, f1 = f0, dur = 0.15, gain = 0.5, delay = 0, attack = 0 }) {
    const c = this.ctx, t = c.currentTime + delay;
    const o = c.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = c.createGain();
    if (attack > 0) { g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(gain, t + attack); }
    else g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(dest);
    o.start(t); o.stop(t + dur + 0.02);
  }

  play(name, pos = null, vol = 1) {
    if (!this.live) return;
    const o = this.out(pos, vol);
    switch (name) {
      case 'rifle':
        this.burst(o, { type: 'highpass', f0: 4800, f1: 2400, dur: 0.022, gain: 1.15 });
        this.burst(o, { f0: 10000, f1: 500, dur: 0.1, gain: 1.05 });
        this.burst(o, { type: 'bandpass', f0: 1100, f1: 220, dur: 0.2, gain: 0.65 });
        this.tone(o, { type: 'triangle', f0: 230, f1: 44, dur: 0.11, gain: 1.15 });
        this.tone(o, { f0: 110, f1: 38, dur: 0.17, gain: 0.95 });
        this.tone(o, { f0: 62, f1: 31, dur: 0.14, gain: 0.5 });
        // the tail is the room: THEN rings longer and brighter off sandstone, NOW is dead ash
        if (this.timeline === 'then') {
          this.burst(o, { f0: 1800, f1: 110, dur: 0.7, gain: 0.22, delay: 0.03 });
          this.burst(o, { type: 'bandpass', f0: 900, f1: 260, dur: 0.32, gain: 0.15, delay: 0.14 });
        } else {
          this.burst(o, { f0: 900, f1: 70, dur: 0.45, gain: 0.2, delay: 0.03 });
        }
        break;
      case 'hit': this.tone(o, { type: 'square', f0: 2300, f1: 1700, dur: 0.045, gain: 0.22 }); this.burst(o, { type: 'highpass', f0: 5000, f1: 4000, dur: 0.025, gain: 0.25 }); break;
      case 'headshot':
        this.burst(o, { type: 'highpass', f0: 7000, f1: 5000, dur: 0.016, gain: 1.0 });
        this.tone(o, { type: 'square', f0: 2600, f1: 1500, dur: 0.022, gain: 0.35 });
        this.burst(o, { type: 'bandpass', f0: 2800, f1: 1300, dur: 0.065, gain: 1.4, q: 2.5, delay: 0.028 });
        this.tone(o, { type: 'triangle', f0: 3350, f1: 3280, dur: 0.15, gain: 0.48, delay: 0.028 });
        this.tone(o, { f0: 5020, f1: 4960, dur: 0.11, gain: 0.26, delay: 0.028 });
        this.tone(o, { type: 'triangle', f0: 560, f1: 180, dur: 0.08, gain: 0.6, delay: 0.028 });
        break;
      case 'kill': this.tone(o, { type: 'triangle', f0: 880, f1: 860, dur: 0.07, gain: 0.35, delay: 0.05 }); this.tone(o, { type: 'triangle', f0: 1320, f1: 1280, dur: 0.14, gain: 0.35, delay: 0.12 }); break;
      case 'topple':
        this.burst(o, { type: 'bandpass', f0: 1400, f1: 200, dur: 0.3, gain: 0.6, q: 2 });
        this.burst(o, { f0: 500, f1: 70, dur: 0.25, gain: 0.8, delay: 0.42 });
        break;
      case 'respawn': this.tone(o, { type: 'triangle', f0: 330, f1: 660, dur: 0.18, gain: 0.25 }); break;
      case 'slide': this.burst(o, { f0: 1600, f1: 250, dur: 0.6, gain: 0.45 }); break;
      case 'land': this.burst(o, { f0: 520, f1: 80, dur: 0.16, gain: 0.7 }); this.tone(o, { f0: 90, f1: 40, dur: 0.12, gain: 0.5 }); break;
      case 'magout': this.burst(o, { type: 'bandpass', f0: 1700, f1: 1200, dur: 0.06, gain: 0.9, q: 6 }); this.burst(o, { type: 'bandpass', f0: 700, f1: 400, dur: 0.1, gain: 0.5, q: 3, delay: 0.07 }); break;
      case 'magin': this.burst(o, { type: 'bandpass', f0: 900, f1: 700, dur: 0.08, gain: 1.1, q: 4 }); this.burst(o, { type: 'bandpass', f0: 2600, f1: 2000, dur: 0.05, gain: 0.9, q: 7, delay: 0.06 }); break;
      case 'charge':
        this.burst(o, { type: 'bandpass', f0: 1500, f1: 2600, dur: 0.1, gain: 0.7, q: 5 });
        this.burst(o, { type: 'bandpass', f0: 3000, f1: 1300, dur: 0.08, gain: 1.2, q: 4, delay: 0.12 });
        this.tone(o, { type: 'triangle', f0: 240, f1: 90, dur: 0.07, gain: 0.5, delay: 0.12 });
        break;
      case 'clank': this.burst(o, { type: 'bandpass', f0: 3200, f1: 2200, dur: 0.07, gain: 0.7, q: 8 }); break;
      case 'ricochet': this.burst(o, { type: 'highpass', f0: 2500, f1: 5000, dur: 0.06, gain: 0.35 }); break;
      case 'empty': this.burst(o, { type: 'bandpass', f0: 2600, f1: 2000, dur: 0.04, gain: 0.5, q: 9 }); break;
      case 'step':
        // footsteps carry the timeline too: hard stone in THEN, gritty ash in NOW
        if (this.timeline === 'then') this.burst(o, { f0: rand(600, 900), f1: 140, dur: 0.07, gain: 0.27 });
        else { this.burst(o, { f0: rand(380, 560), f1: 90, dur: 0.09, gain: 0.25 }); this.burst(o, { type: 'highpass', f0: 3500, f1: 2500, dur: 0.05, gain: 0.05 }); }
        break;
    }
  }

  /**
   * The shift, design doc 4.2 audio rows. Everything is scheduled at ctx.currentTime with no
   * delay. `to` is the arrival timeline; the tail is a short lowpassed snapshot of the one left.
   */
  shift(to) {
    if (!this.live) return;
    this.stats.shifts++;
    const o = this.out(null, 1);
    // transient: highpass noise 6 -> 3 kHz, 15 ms
    this.burst(o, { type: 'highpass', f0: 6000, f1: 3000, dur: 0.015, gain: 0.9 });
    // tone: THEN = E5 up (659 -> 698), NOW = A4 down (466 -> 440). A 3 ms attack keeps it click-free.
    if (to === 'then') {
      this.tone(o, { f0: 659.25, f1: 698.46, dur: 0.14, gain: 0.32, attack: 0.003 });
      this.tone(o, { type: 'triangle', f0: 1318.5, f1: 1396.9, dur: 0.09, gain: 0.06, attack: 0.003 });
    } else {
      this.tone(o, { f0: 466.16, f1: 440, dur: 0.14, gain: 0.34, attack: 0.003 });
      this.tone(o, { type: 'triangle', f0: 233.08, f1: 220, dur: 0.1, gain: 0.08, attack: 0.003 });
    }
    // sub: 80 -> 40 Hz thump, 90 ms
    this.tone(o, { f0: 80, f1: 40, dur: 0.09, gain: 0.7 });
    // tail: 250 ms lowpassed snapshot of the timeline you LEFT (its ambience colour)
    if (to === 'then') this.burst(o, { f0: 520, f1: 120, dur: 0.25, gain: 0.22, q: 1.2 }); // left NOW: cold low ash
    else this.burst(o, { type: 'bandpass', f0: 1400, f1: 500, dur: 0.25, gain: 0.16, q: 0.9 }); // left THEN: warm air
    this.setBeds(to);
    this.duck(0.15);
  }

  /** Denial (4.4): dry buzz, square 110 Hz for 120 ms, plus a bandpass click. */
  deny() {
    if (!this.live) return;
    this.stats.denies++;
    const o = this.out(null, 1);
    this.tone(o, { type: 'square', f0: 110, f1: 108, dur: 0.12, gain: 0.3 });
    this.tone(o, { type: 'square', f0: 55, f1: 54, dur: 0.12, gain: 0.12 });
    this.burst(o, { type: 'bandpass', f0: 2400, f1: 1800, dur: 0.03, gain: 0.9, q: 7 });
  }

  /** Two beds that always run; only their gains move. */
  ambience() {
    const c = this.ctx;
    this.ambBus = c.createGain(); this.ambBus.gain.value = 1;
    this.ambBus.connect(this.master);
    const src = (loop = true) => { const s = c.createBufferSource(); s.buffer = this.noise; s.loop = loop; return s; };
    // THEN: warm open air. Mid band wind that breathes, and a soft high shimmer.
    const thenG = c.createGain();
    {
      const s = src(), f = c.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 700; f.Q.value = 0.6;
      const g = c.createGain(); g.gain.value = 0.11;
      const lfo = c.createOscillator(); lfo.frequency.value = 0.13; const lg = c.createGain(); lg.gain.value = 0.05;
      lfo.connect(lg).connect(g.gain); lfo.start();
      s.connect(f).connect(g).connect(thenG); s.start(0, 0.3);
      const s2 = src(), f2 = c.createBiquadFilter(); f2.type = 'highpass'; f2.frequency.value = 6000;
      const g2 = c.createGain(); g2.gain.value = 0.012;
      s2.connect(f2).connect(g2).connect(thenG); s2.start(0, 1.1);
      const pad = c.createOscillator(); pad.type = 'triangle'; pad.frequency.value = 164.81; // E3, the THEN colour
      const pg = c.createGain(); pg.gain.value = 0.012;
      pad.connect(pg).connect(thenG); pad.start();
    }
    // NOW: dense cold ash. Low rumble, a sub drone on A1, gritty hiss.
    const nowG = c.createGain();
    {
      const s = src(), f = c.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 200;
      const g = c.createGain(); g.gain.value = 0.2;
      s.connect(f).connect(g).connect(nowG); s.start(0, 0.7);
      const drone = c.createOscillator(); drone.type = 'sawtooth'; drone.frequency.value = 55;
      const df = c.createBiquadFilter(); df.type = 'lowpass'; df.frequency.value = 160;
      const dg = c.createGain(); dg.gain.value = 0.05;
      drone.connect(df).connect(dg).connect(nowG); drone.start();
      const s2 = src(), f2 = c.createBiquadFilter(); f2.type = 'bandpass'; f2.frequency.value = 4200; f2.Q.value = 1.5;
      const g2 = c.createGain(); g2.gain.value = 0.02;
      s2.connect(f2).connect(g2).connect(nowG); s2.start(0, 1.5);
    }
    thenG.connect(this.ambBus); nowG.connect(this.ambBus);
    this.beds = { then: thenG, now: nowG };
    thenG.gain.value = this.timeline === 'then' ? 1 : 0;
    nowG.gain.value = this.timeline === 'now' ? 1 : 0;
  }

  /** 25 ms equal-power crossfade between the beds. */
  setBeds(to) {
    this.timeline = to;
    if (!this.beds) return;
    const t = this.ctx.currentTime, N = 16;
    for (const [name, g] of Object.entries(this.beds)) {
      const from = g.gain.value, target = name === to ? 1 : 0;
      const curve = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        const x = i / (N - 1);
        curve[i] = Math.sqrt(from * from * (1 - x) + target * target * x); // constant summed power
      }
      try { g.gain.cancelScheduledValues(t); g.gain.setValueCurveAtTime(curve, t, 0.025); }
      catch { g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(target, t); }
    }
  }

  /** Same shape as BVS music.duck(): 12 ms attack, release at +140 ms with a 220 ms constant. */
  duck(amount) {
    if (!this.ambBus) return;
    const g = this.ambBus.gain, t = this.ctx.currentTime;
    g.cancelScheduledValues(t);
    g.setTargetAtTime(1 - 0.55 * Math.min(1, amount), t, 0.012);
    g.setTargetAtTime(1, t + 0.14, 0.22);
  }

  update(dt, listener) { Object.assign(this.listener, listener); }
}
