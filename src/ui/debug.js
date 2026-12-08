/*
 * Debug overlay (F1 gate instrumentation): FPS, frame interval and CPU work time, timeline,
 * shift / denial / buffered counts, and input-to-swap latency in FRAMES (must read 0 for an
 * unbuffered press: the swap lands on the tick the input was read). Also a spam test that
 * drives N synthetic presses through the real input path and reports frame-time spikes on
 * shift frames against the baseline median (gate: no spike > 2 ms above baseline).
 * F3 toggles the overlay.
 */
const $ = (id) => document.getElementById(id);

export class Debug {
  constructor(game, input) {
    this.game = game; this.input = input;
    this.el = $('debug');
    this.frames = 0; this.acc = 0; this.fps = 0;
    this.work = new Float32Array(240); this.wi = 0; this.workMax = 0; this.intervalMax = 0;
    this.show = true;
    this.spam = null;
    this.textT = 0;
    addEventListener('keydown', (e) => { if (e.code === 'F3') { e.preventDefault(); this.show = !this.show; this.el.classList.toggle('hidden', !this.show); } });
  }

  /** Synthetic presses through the same path as a key press. */
  spamTest(count = 100, seconds = 60) {
    return new Promise((done) => {
      this.spam = { left: count, every: seconds / count, t: 0, shiftWork: [], baseWork: [], intervals: [], done, startCount: this.game.shift.count, startDeny: this.game.shift.denies };
    });
  }

  /** Before the tick: maybe inject a press. */
  beforeTick(dt) {
    const s = this.spam;
    if (!s) return;
    s.t += dt;
    if (s.left > 0 && s.t >= s.every) {
      s.t -= s.every; s.left--;
      this.input.shiftAt = performance.now();
      this.input.pressed.add('Shift');
    }
  }

  /** After render: record this frame. `work` = CPU ms for tick + render, `interval` = rAF delta ms. */
  record(work, interval, shifted) {
    this.work[this.wi++ % this.work.length] = work;
    this.frames++; this.acc += interval / 1000;
    this.workMax = Math.max(this.workMax, work); this.intervalMax = Math.max(this.intervalMax, interval);
    const s = this.spam;
    if (s) {
      (shifted ? s.shiftWork : s.baseWork).push(work);
      s.intervals.push({ interval, shifted });
      if (s.left === 0 && s.t > 0.5) {
        const med = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
        const base = med(s.baseWork), shiftMax = Math.max(0, ...s.shiftWork);
        const baseI = med(s.intervals.filter((i) => !i.shifted).map((i) => i.interval));
        const shiftI = Math.max(0, ...s.intervals.filter((i) => i.shifted).map((i) => i.interval));
        const result = {
          shifts: this.game.shift.count - s.startCount, denials: this.game.shift.denies - s.startDeny,
          baselineWorkMs: +base.toFixed(2), worstShiftFrameWorkMs: +shiftMax.toFixed(2), spikeMs: +(shiftMax - base).toFixed(2),
          baselineIntervalMs: +baseI.toFixed(2), worstShiftFrameIntervalMs: +shiftI.toFixed(2),
          maxUnbufferedLatencyFrames: this.game.shift.maxUnbufferedFrames,
          pass: shiftMax - base <= 2 && this.game.shift.maxUnbufferedFrames === 0,
        };
        this.lastSpam = result;
        this.spam = null;
        s.done(result);
      }
    }
  }

  update(dt) {
    this.textT -= dt;
    if (this.acc >= 0.5) { this.fps = this.frames / this.acc; this.frames = 0; this.acc = 0; this.intervalShown = this.intervalMax; this.workShown = this.workMax; this.workMax = 0; this.intervalMax = 0; }
    if (!this.show || this.textT > 0) return;
    this.textT = 0.1;
    const g = this.game, s = g.shift, p = g.player, L = s.last;
    let avg = 0; const n = Math.min(this.wi, this.work.length);
    for (let i = 0; i < n; i++) avg += this.work[i];
    avg /= n || 1;
    const lat = s.count ? `${L.frames} frame${L.frames === 1 ? '' : 's'}${L.buffered ? ' (buffered)' : ''}` : '—';
    const tl = g.timeline.toUpperCase();
    this.el.innerHTML =
      `<b>${this.fps.toFixed(0)}</b> fps · frame ${(1000 / Math.max(1, this.fps)).toFixed(1)} ms (max ${(this.intervalShown || 0).toFixed(1)})<br>` +
      `cpu ${avg.toFixed(2)} ms (max ${(this.workShown || 0).toFixed(2)})<br>` +
      `timeline <b class="${g.timeline}">${tl}</b> · shifts ${s.count} · denied ${s.denies} · buffered ${s.buffered} · cleared ${s.pushes}<br>` +
      `input→swap <b class="${L.frames === 0 || L.buffered ? 'ok' : 'bad'}">${lat}</b> · ${s.count ? L.ms.toFixed(1) : '—'} ms since event · worst unbuffered ${s.maxUnbufferedFrames}f<br>` +
      `lock ${(s.lock * 1000).toFixed(0)} ms · buf ${(s.buffer * 1000).toFixed(0)} ms<br>` +
      `pos ${p.pos.x.toFixed(1)} ${p.pos.y.toFixed(1)} ${p.pos.z.toFixed(1)} · v ${Math.hypot(p.vel.x, p.vel.z).toFixed(1)} vy ${p.vy.toFixed(1)}` +
      `${p.slideT > 0 ? ' · SLIDE' : p.sprinting ? ' · SPRINT' : ''}${p.adsT > 0 ? ` · ADS ${(p.ads * 100).toFixed(0)}%` : ''}` +
      (this.lastSpam ? `<br>spam: ${this.lastSpam.shifts} shifts, spike ${this.lastSpam.spikeMs} ms ${this.lastSpam.pass ? 'PASS' : 'FAIL'}` : '');
  }
}
