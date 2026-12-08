import * as THREE from 'three';
import { clamp, retain } from '../core/utils.js';

/*
 * Ported from BVS src/ui/hud.js: the dynamic crosshair (gap = real spread via --gap), the
 * three-tier hitmarker with the restart trick and the "kill is never downgraded" rule,
 * projected damage numbers, the ammo block and the reload prompt with its --p progress bar,
 * and the cached set()/setVar() writers. Minimap, compass, kill feed, teammate tags,
 * decryption bars and blood vignette were stripped.
 * HINGE adds: the timeline pip at the crosshair centre (THEN = filled gold dot, NOW = hollow
 * teal ring), the lockout ring (--lock), the timeline tag, and toasts.
 */
const $ = (id) => document.getElementById(id);
const _v = new THREE.Vector3();
const _screen = [0, 0];

export class HUD {
  constructor() {
    this.el = $('hud');
    this.cache = {};
    this.vars = {};
    this.numbers = [];
    this.markT = 0; this.denyT = 0; this.pushT = 0;
  }

  set(id, value, prop = 'textContent') {
    const cache = (this.cache[prop] ||= {});
    if (cache[id] === value) return;
    cache[id] = value;
    if (prop === 'textContent' || prop === 'innerHTML' || prop === 'className') $(id)[prop] = value;
    else $(id).style[prop] = value;
  }

  setVar(id, name, value) {
    const key = `${id}:${name}`;
    if (this.vars[key] === value) return;
    this.vars[key] = value;
    $(id).style.setProperty(name, value);
  }

  toast(text) {
    const d = document.createElement('div');
    d.className = 'toast'; d.textContent = text;
    const list = $('toasts');
    list.appendChild(d);
    while (list.children.length > 3) list.firstChild.remove();
    setTimeout(() => d.remove(), 2600);
  }

  hitmarker(kill, head) {
    const m = $('hitmarker');
    if (this.markT > 0.2 && m.classList.contains('kill') && !kill) return;
    m.className = '';
    void m.offsetWidth;
    m.className = [kill && 'kill', head && 'head'].filter(Boolean).join(' ') || 'body';
    this.markT = kill ? 0.45 : head ? 0.24 : 0.14;
    this.set('hitmarker', '1', 'opacity');
  }

  damageNumber(point, amount, head) {
    const el = document.createElement('span');
    el.textContent = amount; if (head) el.className = 'head';
    $('numbers').appendChild(el);
    this.numbers.push({ el, p: point.clone(), t: 0.75, dx: (Math.random() - 0.5) * 30 });
    if (this.numbers.length > 24) this.numbers.shift().el.remove();
  }

  /** The timeline pip flips on the swap frame (hard cut), the tag and body class with it. */
  setTimeline(tl) {
    this.set('pip', tl, 'className');
    this.set('tl-tag', tl === 'then' ? 'THEN' : 'NOW');
    this.set('tl-tag', tl, 'className');
    this.el.dataset.timeline = tl;
  }

  shift(to, push) {
    this.setTimeline(to);
    const ring = $('lockring');
    ring.classList.remove('deny', 'pop');
    void ring.offsetWidth;
    ring.classList.add('pop');
    if (push > 0.01) { this.pushT = 0.6; this.set('clear-note', `CLEARANCE ${push.toFixed(2)} m`); }
  }

  deny(to) {
    const ring = $('lockring');
    ring.classList.remove('pop');
    ring.classList.add('deny');
    this.denyT = 0.6;
    this.set('clear-note', `BLOCKED IN ${to.toUpperCase()}`);
    const p = $('pip');
    p.classList.remove('shake'); void p.offsetWidth; p.classList.add('shake');
  }

  project(p, camera) {
    _v.copy(p).project(camera);
    if (_v.z > 1 || Math.abs(_v.x) > 1.1 || Math.abs(_v.y) > 1.1) return null;
    _screen[0] = (_v.x * 0.5 + 0.5) * innerWidth; _screen[1] = (-_v.y * 0.5 + 0.5) * innerHeight;
    return _screen;
  }

  update(game, dt) {
    const p = game.player, s = game.shift;
    this.set('ammo-mag', String(p.ammo));
    this.set('ammo-res', String(p.reserve));
    const low = p.ammo <= 8;
    $('ammo').classList.toggle('low', low);
    const warn = p.reloading ? 'RELOADING' : low && p.reserve > 0 ? 'PRESS R TO RELOAD' : '';
    this.set('reload-prompt', warn);
    this.set('reload-prompt', p.reloading ? 'busy' : warn ? 'flash' : '', 'className');
    this.setVar('reload-prompt', '--p', p.reloadProgress.toFixed(3));

    const gap = 5 + Math.max(0, p.spread) * 18 + p.bloom * 20;
    this.setVar('crosshair', '--gap', `${gap.toFixed(1)}px`);
    this.set('crosshair', String(clamp(1 - p.ads * 1.6, 0, 1) * (p.sprinting ? 0.25 : 1)), 'opacity');
    // the pip stays visible down the sights, smaller, so the timeline always reads at the aim point
    this.setVar('pip', '--s', (1 - p.ads * 0.45).toFixed(2));
    this.setVar('lockring', '--lock', s.lockFrac.toFixed(3));
    this.markT -= dt;
    this.set('hitmarker', this.markT > 0 ? '1' : '0', 'opacity');
    this.denyT -= dt; this.pushT -= dt;
    if (this.denyT <= 0 && this.pushT <= 0) this.set('clear-note', '');

    retain(this.numbers, (n) => {
      n.t -= dt;
      const sc = this.project(n.p, game.camera);
      if (sc) n.el.style.transform = `translate(${sc[0] + n.dx}px, ${sc[1] - (0.75 - n.t) * 60}px)`;
      n.el.style.opacity = sc ? clamp(n.t * 2.5, 0, 1) : 0;
      if (n.t <= 0) { n.el.remove(); return false; }
      return true;
    });
  }
}
