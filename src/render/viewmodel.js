import * as THREE from 'three';
import { Builder, rbox, cyl, sphere, torus, limb } from './builder.js';
import { damp, rand, clamp, lerp } from '../core/utils.js';
import { RELOAD } from '../entities/player.js';

/*
 * Ported from BVS src/render/viewmodel.js: separate scene + 55 deg camera drawn after a depth
 * clear, look sway, figure-eight walk bob, idle breathing, sprint pose (in 10 / out 19), fire
 * kick (+0.75, decay 13), land dip + slide tilt, the code-only procedural reload (mag out,
 * hand dips for a fresh mag, charging-handle snap) with the falling spent mag, the arms that
 * always leave by the bottom edge, and muzzleWorld().
 *
 * HINGE changes: placeholder materials (no BVS textures or coin gloves), linen sleeves, no
 * overcharge aura. Added: the Hinge, a bronze cuff on the left (support) wrist with a woven
 * light strip in the timeline colour; hingeKick() (+0.4, decay 18, strip flash) on every
 * shift, and denyJolt() (sideways shudder, strip goes red) on a refused shift.
 * The viewmodel is identical in both timelines: it is the player's constant across the seam.
 */
const HIP = new THREE.Vector3(0.18, -0.147, -0.67);
const SIGHT = new THREE.Vector3(0, -0.113, -0.34);
const MAG_AT = new THREE.Vector3(0, -0.09, -0.075);
const AT_MAG = new THREE.Vector3(0.01, -0.12, 0.17);
const BELOW = new THREE.Vector3(-0.1, -0.36, 0.22);
const AT_CHARGE = new THREE.Vector3(-0.02, 0.085, 0.33);
const SUPPORT_ELBOW = new THREE.Vector3(-0.2, -0.8, 0.56).normalize();
const TRIGGER_ELBOW = new THREE.Vector3(0.16, -0.85, 0.5).normalize();
const FORWARD = new THREE.Vector3(0, 0, 1);
const REST = new THREE.Vector3();
const _undo = new THREE.Quaternion();
export const STRIP = { then: new THREE.Color(1.0, 0.72, 0.22), now: new THREE.Color(0.25, 0.9, 0.82), deny: new THREE.Color(1.0, 0.12, 0.08) };

const ramp = (v, a, b) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

function materials() {
  const std = (color, metalness, roughness) => new THREE.MeshStandardMaterial({ color, metalness, roughness, vertexColors: true });
  return {
    gunMetal: std(0x2b2d31, 0.7, 0.42),
    gunPoly: std(0x3d3a35, 0.1, 0.7),
    brass: std(0xb08a4a, 0.85, 0.35),
    cedar: std(0x4e2a18, 0.05, 0.6),
    paint: std(0xffffff, 0.1, 0.6),
    glove: std(0x4a3b2c, 0.0, 0.85),
    sleeve: std(0x39404c, 0.0, 0.92), // charcoal-indigo: reads against both timelines
    bronze: std(0x9a6a34, 0.9, 0.38),
    ceramic: std(0xe6e1d6, 0.0, 0.3),
  };
}

export class Viewmodel {
  constructor(envMap, glowTex) {
    const M = materials();
    this.scene = new THREE.Scene();
    this.scene.environment = envMap;
    this.scene.environmentIntensity = 0.7;
    this.camera = new THREE.PerspectiveCamera(55, 1, 0.01, 10);
    this.scene.add(new THREE.HemisphereLight(0xb4c0da, 0x503a28, 1.15));
    const key = new THREE.DirectionalLight(0xffac66, 2.4); key.position.set(-1.5, 2, 1);
    const rim = new THREE.DirectionalLight(0x6cb0ec, 1.5); rim.position.set(2, 0.5, -1);
    this.scene.add(key, rim);

    const gun = (this.gun = new THREE.Group());
    const b = new Builder();
    const D = M.gunMetal, P = M.gunPoly;
    b.add(D, rbox(0.072, 0.092, 0.27, 0.012), 0, 0, 0);
    b.add(P, rbox(0.076, 0.045, 0.2, 0.012), 0, -0.052, 0.02);
    for (let i = 0; i < 24; i++) b.add(D, rbox(0.036, 0.012, 0.011, 0.002, 1), 0, 0.053, 0.12 - i * 0.022);
    b.add(P, rbox(0.006, 0.032, 0.085, 0.002, 1), 0.037, 0.008, -0.02);
    for (const z of [0.09, -0.1]) b.add(M.brass, cyl(0.008, 0.008, 0.08, 8), 0, -0.012, z, 0, 0, Math.PI / 2);
    // cedar handguard with bronze bands (art direction: cedar and bronze furniture)
    b.add(M.cedar, rbox(0.064, 0.072, 0.25, 0.022), 0, -0.002, -0.265);
    for (const z of [-0.15, -0.38]) b.add(M.bronze, rbox(0.068, 0.076, 0.012, 0.004, 1), 0, -0.002, z);
    b.add(D, rbox(0.03, 0.012, 0.25, 0.003, 1), 0, 0.042, -0.265);
    b.add(D, cyl(0.013, 0.013, 0.2, 12), 0, 0.008, -0.48, Math.PI / 2, 0, 0);
    b.add(D, cyl(0.023, 0.023, 0.07, 12), 0, 0.008, -0.595, Math.PI / 2, 0, 0);
    for (let i = 0; i < 3; i++) b.add(M.brass, torus(0.0235, 0.002, 4, 16), 0, 0.008, -0.575 - i * 0.02);
    b.add(D, rbox(0.014, 0.065, 0.018, 0.003, 1), 0, 0.055, -0.375);
    const mb = new Builder();
    for (let i = 0; i < 4; i++) mb.add(D, rbox(0.046, 0.055, 0.075, 0.008), 0, -i * 0.043, -i * i * 0.006, 0.09 * i, 0, 0);
    mb.add(M.brass, rbox(0.022, 0.012, 0.05, 0.004, 1), 0, 0.031, 0);
    this.mag = mb.build(new THREE.Group());
    this.mag.position.copy(MAG_AT);
    const cb = new Builder();
    cb.add(D, rbox(0.03, 0.016, 0.022, 0.004, 1), -0.047, 0.026, 0.085);
    cb.add(M.brass, rbox(0.01, 0.02, 0.026, 0.003, 1), -0.062, 0.026, 0.085);
    this.charge = cb.build(new THREE.Group());
    b.add(P, rbox(0.042, 0.13, 0.055, 0.016), 0, -0.115, 0.095, 0.34, 0, 0);
    b.add(D, torus(0.032, 0.005, 6, 18), 0, -0.078, 0.035, 0, Math.PI / 2, 0);
    b.add(D, cyl(0.016, 0.016, 0.13, 10), 0, -0.008, 0.195, Math.PI / 2, 0, 0);
    b.add(M.cedar, rbox(0.04, 0.052, 0.11, 0.014), 0, -0.022, 0.25);
    b.add(M.cedar, rbox(0.044, 0.095, 0.028, 0.01), 0, -0.038, 0.315);
    b.add(D, rbox(0.036, 0.026, 0.08, 0.006), 0, 0.07, 0.0);
    for (const s of [-1, 1]) b.add(D, rbox(0.006, 0.048, 0.036, 0.002, 1), s * 0.025, 0.11, 0);
    b.add(D, rbox(0.056, 0.007, 0.036, 0.002, 1), 0, 0.136, 0);
    b.add(D, rbox(0.056, 0.01, 0.036, 0.002, 1), 0, 0.085, 0);

    const G = M.glove;
    const finger = (to, pts, r) => {
      for (let i = 0; i < pts.length - 1; i++) limb(to, G, pts[i], pts[i + 1], r);
      for (const p of pts) to.add(G, sphere(r, 10, 8), ...p);
    };
    const arm = (wrist) => {
      const a = new Builder();
      a.add(G, sphere(0.029, 14, 10), 0, 0, 0);
      limb(a, G, [0, 0, 0], [0, 0, 0.082], 0.029, 0.039);
      limb(a, M.sleeve, [0, 0, 0.09], [0, 0, 0.45], 0.036, 0.046);
      const group = a.build(new THREE.Group());
      group.position.set(...wrist);
      return group;
    };
    const lb = new Builder();
    lb.add(G, sphere(0.043, 16, 12), -0.027, -0.058, -0.255, 0, 0, 0.5, 1, 0.82, 1.35);
    for (let i = 0; i < 4; i++) {
      const z = -0.304 + i * 0.032;
      finger(lb, [[-0.025, -0.064, z], [-0.05, -0.034, z], [-0.044, 0.008, z]], 0.0145);
      finger(lb, [[-0.02, -0.062, z], [0.024, -0.05, z]], 0.0135);
    }
    finger(lb, [[-0.045, -0.045, -0.215], [-0.043, 0.0, -0.225], [-0.033, 0.034, -0.25]], 0.016);
    this.support = lb.build(new THREE.Group());
    this.supportArm = arm([-0.044, -0.078, -0.24]);
    this.support.add(this.supportArm);
    // the Hinge: bronze and ceramic wrist cuff with a woven light strip, on the left wrist
    const hb = new Builder();
    hb.add(M.bronze, cyl(0.047, 0.05, 0.075, 18, true), 0, 0, 0.115, Math.PI / 2, 0, 0);
    hb.add(M.ceramic, torus(0.049, 0.007, 6, 22), 0, 0, 0.078);
    hb.add(M.ceramic, torus(0.051, 0.007, 6, 22), 0, 0, 0.152);
    for (let i = 0; i < 3; i++) hb.add(M.bronze, rbox(0.022, 0.012, 0.02, 0.003, 1), 0, 0.05, 0.095 + i * 0.022);
    hb.build(this.supportArm);
    this.stripMat = new THREE.MeshBasicMaterial({ color: STRIP.then.clone().multiplyScalar(2.2) });
    const strip = new THREE.Mesh(new THREE.TorusGeometry(0.0515, 0.0035, 4, 28), this.stripMat);
    strip.position.z = 0.115;
    this.supportArm.add(strip);
    const stripB = new THREE.Mesh(new THREE.BoxGeometry(0.006, 0.004, 0.06), this.stripMat);
    stripB.position.set(0, 0.0575, 0.117);
    this.supportArm.add(stripB);

    b.add(G, sphere(0.043, 16, 12), 0.012, -0.108, 0.128, 0.34, 0, 0, 1.05, 1.25, 1.05);
    b.add(G, sphere(0.033, 14, 10), -0.022, -0.09, 0.127, 0.34, 0, 0, 0.9, 1.1, 1.15);
    for (let i = 0; i < 3; i++) {
      const y = -0.104 - i * 0.027, z = 0.058 + i * 0.01;
      finger(b, [[0.032, y, z + 0.035], [0.006, y - 0.002, z - 0.012], [-0.031, y, z + 0.002], [-0.038, y + 0.003, z + 0.032]], 0.0138);
    }
    finger(b, [[0.028, -0.074, 0.105], [0.03, -0.064, 0.055], [0.006, -0.07, 0.024]], 0.0125);
    finger(b, [[-0.012, -0.067, 0.138], [-0.044, -0.054, 0.105], [-0.044, -0.05, 0.064]], 0.0155);
    b.build(gun);
    this.triggerArm = arm([0.022, -0.14, 0.158]);
    gun.add(this.mag, this.charge, this.support, this.triggerArm);
    gun.traverse((m) => { m.castShadow = false; m.receiveShadow = false; });
    this.dropped = this.mag.clone();
    this.dropped.visible = false;
    this.dropV = new THREE.Vector3();
    this.scene.add(this.dropped);

    const lens = new THREE.Mesh(new THREE.PlaneGeometry(0.046, 0.044), new THREE.MeshBasicMaterial({ color: 0x66aacc, transparent: true, opacity: 0.09, depthWrite: false }));
    lens.position.set(0, 0.112, -0.015);
    const dot = new THREE.Mesh(sphere(0.0018, 8, 6), new THREE.MeshBasicMaterial({ color: new THREE.Color(8, 0.5, 0.2) }));
    dot.position.set(0, 0.113, -0.015);
    gun.add(lens, dot);

    const flashMat = new THREE.SpriteMaterial({ map: glowTex, color: new THREE.Color(7, 3.6, 1.1), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true });
    this.flash = new THREE.Group();
    const core = new THREE.Sprite(flashMat);
    core.scale.setScalar(0.15);
    this.flash.add(core);
    const petal = new THREE.MeshBasicMaterial({ map: glowTex, color: new THREE.Color(6, 2.8, 0.7), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, side: THREE.DoubleSide });
    for (let i = 0; i < 4; i++) {
      const p = new THREE.Mesh(new THREE.PlaneGeometry(0.26, 0.035), petal);
      p.rotation.z = (i * Math.PI) / 4;
      this.flash.add(p);
    }
    this.flash.position.set(0, 0.008, -0.66);
    this.flash.visible = false;
    gun.add(this.flash);
    this.light = new THREE.PointLight(0xffa040, 0, 3, 1.5);
    this.light.position.set(0.05, 0.08, -0.62);
    gun.add(this.light);
    this.muzzleLocal = new THREE.Vector3(0, 0.008, -0.64);
    this.scene.add(gun);
    this.flashT = 0; this.kick = 0; this.roll = 0; this.swayX = 0; this.swayY = 0; this.sprint = 0; this.lastReload = 0;
    this.hinge = 0; this.hingeFlash = 0; this.denyT = 9; this.timeline = 'then';
  }

  fire() {
    this.flashT = 0.05;
    this.kick = Math.min(1.5, this.kick + 0.75);
    this.roll = rand(-1, 1);
    this.flash.rotation.z = rand(6.3);
    this.flash.scale.setScalar(rand(0.8, 1.3));
  }

  /** Shift: the left-hand Hinge kicks (+0.4, decays at 18) and its strip flashes the arrival colour. */
  hingeKick(to) {
    this.timeline = to;
    this.hinge = Math.min(1, this.hinge + 0.4);
    this.hingeFlash = 1;
  }

  /** Refused shift: a sideways jolt, strip red. */
  denyJolt() { this.denyT = 0; this.hingeFlash = 1; }

  aimArms() {
    const undo = _undo.copy(this.gun.quaternion).invert();
    this.supportArm.quaternion.setFromUnitVectors(FORWARD, SUPPORT_ELBOW).premultiply(undo);
    this.triggerArm.quaternion.setFromUnitVectors(FORWARD, TRIGGER_ELBOW).premultiply(undo);
  }

  muzzleWorld(mainCamera, local = this.muzzleLocal, out = new THREE.Vector3()) {
    this.gun.updateMatrixWorld(true);
    const p = this.gun.localToWorld(out.copy(local));
    const k = Math.tan((mainCamera.fov * Math.PI) / 360) / Math.tan((this.camera.fov * Math.PI) / 360);
    p.x *= k; p.y *= k;
    return p.applyMatrix4(mainCamera.matrixWorld);
  }

  reload(player, dt) {
    const hand = this.support.position.set(0, 0, 0);
    const mag = this.mag.position.copy(MAG_AT);
    this.mag.visible = true;
    this.charge.position.z = 0;
    const r = player.reloadProgress;
    const out = (this.pose ||= { tilt: 0, jolt: 0, rack: 0 });
    out.tilt = out.jolt = out.rack = 0;
    if (player.reloading) {
      const R = RELOAD[player.reloadKind], empty = player.reloadKind === 'empty';
      out.tilt = ramp(r, 0, 0.14) * (1 - ramp(r, empty ? 0.86 : 0.82, 1));
      const bump = (at, w) => Math.max(0, 1 - Math.abs(r - at) / w);
      out.jolt = bump(R.in + 0.025, 0.05) - bump(R.out, 0.05) * 0.4;
      const grab = ramp(r, 0.02, R.out), fetch = ramp(r, R.out, R.out + 0.16), seat = ramp(r, R.out + 0.2, R.in);
      if (r < R.out) {
        hand.lerpVectors(hand, AT_MAG, grab);
        mag.y -= ramp(r, R.out - 0.06, R.out) * 0.04;
      } else if (r < R.in) {
        hand.lerpVectors(AT_MAG, BELOW, fetch).lerp(AT_MAG, seat);
        this.mag.visible = r > R.out + 0.16;
        mag.add(hand).sub(AT_MAG);
        mag.y -= (1 - seat) * 0.05;
      } else if (empty) {
        const reach = ramp(r, R.in + 0.06, R.charge - 0.1), pull = ramp(r, R.charge - 0.1, R.charge - 0.025), back = ramp(r, R.charge + 0.04, 0.97);
        hand.lerpVectors(AT_MAG, AT_CHARGE, reach);
        hand.z += pull * 0.06;
        const snap = r < R.charge ? pull : Math.max(0, 1 - (r - R.charge) / 0.025);
        this.charge.position.z = snap * 0.06;
        hand.lerp(REST, back);
        out.rack = reach * (1 - back);
        out.jolt += bump(R.charge + 0.02, 0.05) * 1.2;
      } else hand.lerpVectors(AT_MAG, REST, ramp(r, R.in + 0.05, R.in + 0.26));
      if (this.lastReload < R.out && r >= R.out) {
        this.gun.updateMatrixWorld(true);
        this.gun.localToWorld(this.dropped.position.copy(MAG_AT));
        this.dropped.quaternion.copy(this.gun.quaternion);
        this.dropped.visible = true;
        this.dropV.set(-0.12, -0.25, 0.05);
      }
    }
    this.lastReload = r;
    if (this.dropped.visible) {
      this.dropV.y -= 3.6 * dt;
      this.dropped.position.addScaledVector(this.dropV, dt);
      this.dropped.rotation.x += dt * 4; this.dropped.rotation.z += dt * 2.5;
      if (this.dropped.position.y < -1.2) this.dropped.visible = false;
    }
    return out;
  }

  update(dt, player, cmd, time) {
    const lx = (cmd?.lookX || 0) + (cmd?.padX || 0), ly = (cmd?.lookY || 0) + (cmd?.padY || 0);
    this.swayX = damp(this.swayX, clamp(-lx * 1.2, -0.05, 0.05), 11, dt);
    this.swayY = damp(this.swayY, clamp(ly * 1.2, -0.045, 0.045), 11, dt);
    this.kick = damp(this.kick, 0, 13, dt);
    this.hinge = damp(this.hinge, 0, 18, dt);
    this.hingeFlash = damp(this.hingeFlash, 0, 9, dt);
    this.denyT += dt;
    this.sprint = damp(this.sprint, player.sprinting ? 1 : 0, player.sprinting ? 10 : 19, dt);
    const a = player.ads, free = 1 - a * 0.88, sp = this.sprint, sl = player.slide;
    const bob = player.moveAmount * free * (1 + sp * 1.1);
    const rl = this.reload(player, dt);
    const k = this.kick, h = this.hinge;
    // denial: a damped sideways shudder over ~0.3 s
    const deny = this.denyT < 0.4 ? Math.sin(this.denyT * 58) * Math.exp(-this.denyT * 11) : 0;
    const g = this.gun;
    g.position.lerpVectors(HIP, SIGHT, a);
    g.position.x += Math.cos(player.bobPhase) * lerp(0.011, 0.028, sp) * bob + this.swayX * free - sp * 0.075 - rl.tilt * 0.045 - sl * 0.03 * free
      - h * 0.012 * free + deny * 0.045;
    g.position.y += -Math.abs(Math.sin(player.bobPhase)) * lerp(0.015, 0.026, sp) * bob + this.swayY * free + Math.sin(time * 1.7) * 0.0025 * free
      - sp * 0.05 + rl.tilt * 0.02 + rl.jolt * 0.018 - player.dipView * 0.05 * free + k * 0.006 * free - sl * 0.025 * free + h * 0.01 * free;
    g.position.z += k * lerp(0.062, 0.032, a) + rl.jolt * 0.008 + h * 0.012;
    g.rotation.set(
      k * lerp(0.085, 0.012, a) + this.swayY * 0.8 * free + rl.tilt * 0.2 + rl.jolt * 0.06 - sp * 0.3 - player.dipView * 0.08 * free + h * 0.05 * free,
      0.055 * (1 - a) + this.swayX * 1.2 * free + sp * 0.82 + rl.tilt * 0.12 - rl.rack * 0.1 + this.roll * k * 0.012 + deny * 0.06,
      rl.tilt * 0.5 - rl.rack * 0.62 + sp * 0.34 + this.swayX * 0.8 * free + this.roll * k * lerp(0.05, 0.012, a) + sl * 0.3 * free + h * 0.09 * free - deny * 0.05,
    );
    // the Hinge hand itself snaps up and twists as it fires
    this.support.position.y += h * 0.035;
    this.support.position.x -= h * 0.01;
    this.support.rotation.set(0, 0, -h * 0.25);
    const denying = this.denyT < 0.4;
    this.stripMat.color.copy(denying ? STRIP.deny : STRIP[this.timeline]).multiplyScalar(2.2 + this.hingeFlash * 7);
    this.aimArms();
    this.flashT -= dt;
    this.flash.visible = this.flashT > 0;
    this.light.intensity = this.flashT > 0 ? 3.2 : 0;
  }
}
