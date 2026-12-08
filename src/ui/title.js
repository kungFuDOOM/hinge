/**
 * SECOND HAND title wordmark motion (markup in index.html, styles in style.css).
 *  - The O is a watch dial. On each reveal its second hand sweeps from 12 to the real current
 *    second, then ticks once a second with a small quartz-style overshoot.
 *  - The 60-mark scale under the wordmark lights the current second: gold for 0-29 (THEN),
 *    teal for 30-59 (NOW). The lit mark fades back as the next one lights.
 *  - The intro (letters settle, scale draws out) replays each time the title screen appears.
 * It only runs while the title is visible and does nothing to gameplay.
 */
const SVG = 'http://www.w3.org/2000/svg';

export class TitleFx {
  constructor(root) {
    this.root = root;
    this.hand = root.querySelector('.dial .hand');
    root.querySelectorAll('.logo .l').forEach((el, i) => el.style.setProperty('--i', i));

    const ticks = root.querySelector('.dial .ticks');
    for (let h = 0; h < 12; h++) {
      const quarter = h % 3 === 0, a = (h / 12) * Math.PI * 2;
      const r0 = quarter ? 27 : 30, r1 = 34;
      const line = document.createElementNS(SVG, 'line');
      line.setAttribute('x1', (Math.sin(a) * r0).toFixed(2)); line.setAttribute('y1', (-Math.cos(a) * r0).toFixed(2));
      line.setAttribute('x2', (Math.sin(a) * r1).toFixed(2)); line.setAttribute('y2', (-Math.cos(a) * r1).toFixed(2));
      if (quarter) line.classList.add('q');
      ticks.appendChild(line);
    }

    const scale = root.querySelector('.scale');
    this.marks = [];
    for (let s = 0; s < 60; s++) {
      const m = document.createElement('i');
      if (s % 5 === 0) m.classList.add('five');
      scale.appendChild(m);
      this.marks.push(m);
    }

    this.visible = false;
    this.timer = 0;
    this.turns = 0;  // whole minutes already swept, so 59 -> 0 keeps turning clockwise
    this.lastSec = -1;
  }

  show(on) {
    if (on === this.visible) return;
    this.visible = on;
    clearTimeout(this.timer);
    if (!on) { this.root.classList.remove('intro'); return; }

    // replay the intro: drop the class, force a style flush, add it back
    this.root.classList.remove('intro');
    void this.root.offsetWidth;
    this.root.classList.add('intro');

    // sweep from 12 to the current second, then start ticking
    this.hand.classList.remove('spin');
    this.turns = 0; this.lastSec = -1;
    this.hand.style.setProperty('--a', '0deg');
    void this.hand.getBoundingClientRect();
    this.hand.classList.add('spin');
    this.tick();
    this.timer = setTimeout(() => { this.hand.classList.remove('spin'); this.loop(); }, 1500);
  }

  loop() {
    if (!this.visible) return;
    this.tick();
    this.timer = setTimeout(() => this.loop(), 1000 - (Date.now() % 1000) + 4);
  }

  tick() {
    const sec = new Date().getSeconds();
    if (sec === this.lastSec) return;
    if (this.lastSec >= 0 && sec < this.lastSec) this.turns++;
    this.lastSec = sec;
    this.hand.style.setProperty('--a', `${this.turns * 360 + sec * 6}deg`);
    this.marks.forEach((m, i) => {
      const on = i === sec;
      m.classList.toggle('on', on);
      m.classList.toggle('now', on && sec >= 30);
    });
  }
}
