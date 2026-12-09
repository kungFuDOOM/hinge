import * as THREE from 'three';
import { Builder, rbox, cyl, sphere, torus } from './builder.js';
import { loadRifleAssets, buildRifle } from './rifle.js';
import { loadVaughnArms } from './vaughnArms.js';
import { STRIP } from './escapement.js';
import { damp, rand, clamp, lerp } from '../core/utils.js';
import { RELOAD } from '../entities/player.js';

export { STRIP };

/*
 * Viewmodel: separate scene + camera drawn after a depth clear, look sway, figure-eight walk
 * bob, idle breathing, fire kick (+0.75, decay 13) + trigger finger curl, land dip + slide
 * tilt, Hinge kick / deny jolt, falling spent mag, and muzzleWorld().
 *
 * Arms & animations: public/models/vaughn-arms.glb loaded via src/render/vaughnArms.js with
 * 6 Blender-authored 30 fps clips (hold, idle, ads, sprint, reload_tactical, reload_empty),
 * rifle parts attached to weapon/mag/charge/bolt_release bones, and the Escapement wrist
 * device driven by src/render/escapement.js. If vaughn-arms.glb fails to load, falls back
 * cleanly to gun-only mode.
 */
const HIP_FALLBACK = new THREE.Vector3(0.18, -0.147, -0.67);
const HIP_ROT_FALLBACK = [0, 0.055, 0];
const HIP_ANIM = new THREE.Vector3(0.170, -0.068, -0.54);
const SIGHT = new THREE.Vector3(0, -0.0975, -0.34);
const MAG_AT = new THREE.Vector3(0, -0.09, -0.075);

const _pivot = new THREE.Vector3();
const _procT = new THREE.Vector3();
const _procR = new THREE.Euler();
const _v = new THREE.Vector3();
const _ms = new THREE.Vector3();

/* Viewmodel light rig per timeline: key (upper left, front), fill (low right), rim (behind right). */
export const LOOK = {
  then: { sky: 0xe6d0a6, ground: 0x4e3622, hemi: 0.52, key: 0xffc885, keyI: 2.2, fill: 0x9c8a74, fillI: 0.48, rim: 0xffe0b0, rimI: 1.5, env: 0.55 },
  now: { sky: 0x6c9799, ground: 0x182120, hemi: 0.52, key: 0xc4e8e4, keyI: 1.65, fill: 0x4f8186, fillI: 0.58, rim: 0x4fe0d0, rimI: 2.5, env: 0.5 },
};

const RIFLE_ENV = {
  Metal: 0.75,
  Steel: 0.85,
  Optic: 0.85,
  Bronze: 0.85,
  Brass: 0.9,
  Glass: 0.9,
  Polymer: 0.45,
  MagPoly: 0.45,
  Grip: 0.35,
  Rubber: 0.25,
  Accent: 0,
};

function placeholderMaterials() {
  const std = (color, metalness, roughness) => new THREE.MeshStandardMaterial({ color, metalness, roughness, vertexColors: true });
  return {
    gunMetal: std(0x2b2d31, 0.7, 0.42),
    gunPoly: std(0x3d3a35, 0.1, 0.7),
    brass: std(0xb08a4a, 0.85, 0.35),
    cedar: std(0x4e2a18, 0.05, 0.6),
    bronze: std(0x9a6a34, 0.9, 0.38),
  };
}

export class Viewmodel {
  constructor(envMap, glowTex, { low = false } = {}) {
    const M = placeholderMaterials();
    this.low = low;
    this.shadowEnabled = !low;
    this.scene = new THREE.Scene();
    this.scene.environment = envMap;
    this.scene.environmentIntensity = 0.7;
    this.camera = new THREE.PerspectiveCamera(55, 1, 0.01, 10);

    // Own light rig, retinted per timeline in applyLook()
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x000000, 1);
    this.key = new THREE.DirectionalLight(0xffffff, 1); this.key.position.set(-1.3, 2.2, 0.9);
    this.key.castShadow = this.shadowEnabled;
    if (this.shadowEnabled) {
      this.key.shadow.mapSize.set(512, 512);
      this.key.shadow.bias = -0.0005;
      this.key.shadow.normalBias = 0.003;
      const sc = this.key.shadow.camera;
      sc.left = -0.6; sc.right = 0.6; sc.top = 0.6; sc.bottom = -0.6;
      sc.near = 1.5; sc.far = 4.5;
      this.key.target.position.set(0.05, -0.08, -0.45);
      this.scene.add(this.key.target);
    }
    this.fill = new THREE.DirectionalLight(0xffffff, 1); this.fill.position.set(1.6, -0.4, 1.2);
    this.rim = new THREE.DirectionalLight(0xffffff, 1); this.rim.position.set(1.7, 0.9, -1.6);
    this.scene.add(this.hemi, this.key, this.fill, this.rim);
    this.look = null;
    this.looks = LOOK;

    // Outer gun group carries all procedural layers (sway, bob, kick, slide, dip, hinge, deny)
    const gun = (this.gun = new THREE.Group());
    const b = new Builder();
    const D = M.gunMetal, P = M.gunPoly;
    b.add(D, rbox(0.072, 0.092, 0.27, 0.012), 0, 0, 0);
    b.add(P, rbox(0.076, 0.045, 0.2, 0.012), 0, -0.052, 0.02);
    for (let i = 0; i < 24; i++) b.add(D, rbox(0.036, 0.012, 0.011, 0.002, 1), 0, 0.053, 0.12 - i * 0.022);
    b.add(P, rbox(0.006, 0.032, 0.085, 0.002, 1), 0.037, 0.008, -0.02);
    for (const z of [0.09, -0.1]) b.add(M.brass, cyl(0.008, 0.008, 0.08, 8), 0, -0.012, z, 0, 0, Math.PI / 2);
    b.add(M.cedar, rbox(0.064, 0.072, 0.25, 0.022), 0, -0.002, -0.265);
    for (const z of [-0.15, -0.38]) b.add(M.bronze, rbox(0.068, 0.076, 0.012, 0.004, 1), 0, -0.002, z);
    b.add(D, rbox(0.03, 0.012, 0.25, 0.003, 1), 0, 0.042, -0.265);
    b.add(D, cyl(0.013, 0.013, 0.2, 12), 0, 0.008, -0.48, Math.PI / 2, 0, 0);
    b.add(D, cyl(0.023, 0.023, 0.07, 12), 0, 0.008, -0.595, Math.PI / 2, 0, 0);
    for (let i = 0; i < 3; i++) b.add(M.brass, torus(0.0235, 0.002, 4, 16), 0, 0.008, -0.575 - i * 0.02);
    b.add(D, rbox(0.014, 0.065, 0.018, 0.003, 1), 0, 0.055, -0.375);
    b.add(P, rbox(0.042, 0.13, 0.055, 0.016), 0, -0.118, 0.118, -0.34, 0, 0);
    for (let i = 0; i < 3; i++) b.add(P, rbox(0.044, 0.006, 0.012, 0.003, 1), 0, -0.1 - i * 0.026, 0.087 + i * 0.009, -0.34, 0, 0);
    b.add(D, rbox(0.006, 0.026, 0.008, 0.003, 1), 0, -0.084, 0.044, -0.25, 0, 0);
    b.add(D, torus(0.032, 0.005, 6, 18), 0, -0.078, 0.035, 0, Math.PI / 2, 0);
    b.add(D, cyl(0.016, 0.016, 0.13, 10), 0, -0.008, 0.195, Math.PI / 2, 0, 0);
    b.add(M.cedar, rbox(0.04, 0.052, 0.11, 0.014), 0, -0.022, 0.25);
    b.add(M.cedar, rbox(0.044, 0.095, 0.028, 0.01), 0, -0.038, 0.315);
    b.add(D, rbox(0.036, 0.026, 0.08, 0.006), 0, 0.07, 0.0);
    for (const s of [-1, 1]) b.add(D, rbox(0.006, 0.048, 0.036, 0.002, 1), s * 0.025, 0.11, 0);
    b.add(D, rbox(0.056, 0.007, 0.036, 0.002, 1), 0, 0.136, 0);
    b.add(D, rbox(0.056, 0.01, 0.036, 0.002, 1), 0, 0.085, 0);

    const mb = new Builder();
    for (let i = 0; i < 4; i++) mb.add(D, rbox(0.046, 0.055, 0.075, 0.008), 0, -i * 0.043, -i * i * 0.006, 0.09 * i, 0, 0);
    mb.add(M.brass, rbox(0.022, 0.012, 0.05, 0.004, 1), 0, 0.031, 0);
    this.mag = mb.build(new THREE.Group());
    this.mag.position.copy(MAG_AT);

    const cb = new Builder();
    cb.add(D, rbox(0.03, 0.016, 0.022, 0.004, 1), -0.047, 0.026, 0.085);
    cb.add(M.brass, rbox(0.01, 0.02, 0.026, 0.003, 1), -0.062, 0.026, 0.085);
    this.charge = cb.build(new THREE.Group());

    b.build(gun);
    this.procGun = [...gun.children];
    gun.add(this.mag, this.charge);
    gun.traverse((m) => { m.castShadow = false; m.receiveShadow = false; });

    this.dropped = this.mag.clone();
    this.dropped.visible = false;
    this.dropV = new THREE.Vector3();
    this.scene.add(this.dropped);

    const lens = new THREE.Mesh(
      new THREE.PlaneGeometry(0.046, 0.044),
      new THREE.MeshBasicMaterial({ color: 0x66aacc, transparent: true, opacity: 0.09, depthWrite: false }),
    );
    lens.position.set(0, 0.112, -0.015);
    const dot = new THREE.Mesh(sphere(0.0018, 8, 6), new THREE.MeshBasicMaterial({ color: new THREE.Color(8, 0.5, 0.2) }));
    dot.position.set(0, 0.113, -0.015);
    gun.add(lens, dot);
    this.lens = lens;
    this.dot = dot;

    const flashMat = new THREE.SpriteMaterial({
      map: glowTex,
      color: new THREE.Color(7, 3.6, 1.1),
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: true,
    });
    this.flash = new THREE.Group();
    const core = new THREE.Sprite(flashMat);
    core.scale.setScalar(0.15);
    this.flash.add(core);
    const petal = new THREE.MeshBasicMaterial({
      map: glowTex,
      color: new THREE.Color(6, 2.8, 0.7),
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: true,
      side: THREE.DoubleSide,
    });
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

    this.flashT = 0;
    this.kick = 0;
    this.fireCurl = 0;
    this.roll = 0;
    this.swayX = 0;
    this.swayY = 0;
    this.sprint = 0;
    this.lastReload = 0;
    this.hinge = 0;
    this.hingeFlash = 0;
    this.denyT = 9;
    this.timeline = 'then';
    this.lockFrac = 0;
    this.arms = null;
    this.rig = null;
    this.rifle = null;
    this.magMesh = null;
    this.magNewMesh = null;
    this.applyLook('then');
  }

  /** Retint the viewmodel light rig for a timeline (THEN warm gold, NOW teal). */
  applyLook(tl) {
    const L = this.looks[tl] || this.looks.then;
    this.hemi.color.setHex(L.sky); this.hemi.groundColor.setHex(L.ground); this.hemi.intensity = L.hemi;
    this.key.color.setHex(L.key); this.key.intensity = L.keyI;
    this.fill.color.setHex(L.fill); this.fill.intensity = L.fillI;
    this.rim.color.setHex(L.rim); this.rim.intensity = L.rimI;
    this.scene.environmentIntensity = L.env;
    this.look = tl;
  }

  fire() {
    this.flashT = 0.05;
    this.kick = Math.min(1.5, this.kick + 0.75);
    this.fireCurl = 1;
    this.roll = rand(-1, 1);
    this.flash.rotation.z = rand(6.3);
    this.flash.scale.setScalar(rand(0.8, 1.3));
  }

  /** Shift: Escapement sweep jumps one mark (30 deg) + ring flashes arrival colour; gun kicks. */
  hingeKick(to) {
    this.timeline = to;
    this.hinge = Math.min(1, this.hinge + 0.4);
    this.hingeFlash = 1;
    this.arms?.escapement.hingeKick(to);
  }

  /** Refused shift: sideways jolt and Escapement ring turns red. */
  denyJolt() {
    this.denyT = 0;
    this.hingeFlash = 1;
    this.arms?.escapement.denyJolt();
  }

  /** Swap the box placeholder for the detailed rifle (public/models/rifle.glb). */
  async loadRifle(baseUrl) {
    try {
      const R = buildRifle(await loadRifleAssets(baseUrl));
      const { parts: P, points: Q } = R;
      for (const o of this.procGun) o.visible = false;
      for (const o of [...this.mag.children, ...this.charge.children]) o.visible = false;

      MAG_AT.copy(Q.MagAt);
      SIGHT.y = -Q.Sight.y;
      this.muzzleLocal.copy(Q.Muzzle);
      this.flash.position.copy(Q.Muzzle).z -= 0.02;
      this.light.position.copy(Q.Muzzle).y += 0.06;
      this.lens.visible = false;
      this.dot.position.copy(Q.Sight).z -= 0.004;
      this.dot.scale.setScalar(0.75);
      this.accentMat = R.materials.Accent;
      this.boltRelease = P.BoltRelease;
      this.trigger = P.Trigger;
      this.magMesh = P.Mag;
      this.magNewMesh = P.Mag.clone();
      this.magNewMesh.visible = false;

      this.scene.remove(this.dropped);
      this.dropped = P.Mag.clone();
      this.dropped.visible = false;
      this.scene.add(this.dropped);

      this.rifle = R;
      for (const [k, m] of Object.entries(R.materials)) {
        if (k in RIFLE_ENV) m.envMapIntensity = RIFLE_ENV[k];
      }
      for (const part of [P.Body, P.Mag, P.Charge, P.BoltRelease, P.Trigger, this.magNewMesh]) {
        part.traverse((o) => {
          if (o.isMesh && o.material !== R.materials.Accent && o.material !== R.materials.Glass) {
            o.castShadow = this.shadowEnabled;
            o.receiveShadow = this.shadowEnabled;
          }
        });
      }
      this._attachParts();
      return true;
    } catch (err) {
      console.warn('Rifle model failed to load, using the placeholder:', err);
      return false;
    }
  }

  /** Load Vaughn's animated arms & Escapement (public/models/vaughn-arms.glb); falls back to gun-only on failure. */
  async loadArms(baseUrl) {
    try {
      const arms = await loadVaughnArms(baseUrl, { shadow: this.shadowEnabled });
      this.arms = arms;
      this.rig = arms;
      arms.escapement.timeline = this.timeline;
      this.gun.add(arms.root);
      this.camera.fov = arms.fov;
      this.camera.updateProjectionMatrix();
      this._attachParts();
      arms.update(0, { ads: 0, sprint: 0, reloading: false, lockFrac: this.lockFrac });
      return true;
    } catch (err) {
      console.warn('Vaughn arms failed to load, using gun-only fallback:', err);
      return false;
    }
  }

  /** Attach rifle parts (and flash/light/dot) to Armature bones when arms are present, or gun group in fallback. */
  _attachParts() {
    if (!this.rifle) return;
    const { parts: P } = this.rifle;
    if (this.arms) {
      const B = this.arms.bones;
      for (const part of [P.Body, P.Trigger, P.Lens, this.flash, this.light, this.dot]) {
        B.weapon.add(part);
      }
      P.Body.position.set(0, 0, 0); P.Body.quaternion.identity();
      P.Trigger.position.set(0, 0, 0); P.Trigger.quaternion.identity();
      P.Lens.position.set(0, 0, 0); P.Lens.quaternion.identity();

      P.Mag.position.set(0, 0, 0); P.Mag.quaternion.identity();
      B.mag.add(P.Mag);

      this.magNewMesh.position.set(0, 0, 0); this.magNewMesh.quaternion.identity();
      B.mag_new.add(this.magNewMesh);

      P.Charge.position.set(0, 0, 0); P.Charge.quaternion.identity();
      B.charge.add(P.Charge);

      P.BoltRelease.position.set(0, 0, 0); P.BoltRelease.quaternion.identity();
      B.bolt_release.add(P.BoltRelease);
    } else {
      for (const part of [P.Body, P.BoltRelease, P.Trigger, P.Lens, this.flash, this.light, this.dot]) {
        this.gun.add(part);
      }
      P.Mag.position.set(0, 0, 0);
      this.mag.position.copy(MAG_AT);
      this.mag.add(P.Mag);
      this.charge.add(P.Charge);
    }
  }

  muzzleWorld(mainCamera, local = this.muzzleLocal, out = new THREE.Vector3()) {
    const space = this.arms ? this.arms.bones.weapon : this.gun;
    space.updateMatrixWorld(true);
    const p = space.localToWorld(out.copy(local));
    const k = Math.tan((mainCamera.fov * Math.PI) / 360) / Math.tan((this.camera.fov * Math.PI) / 360);
    p.x *= k;
    p.y *= k;
    return p.applyMatrix4(mainCamera.matrixWorld);
  }

  /** Update mag visibility, falling spent-mag prop, and fallback gun-only reload motion. */
  _updateReloadProps(player, dt) {
    const r = player.reloadProgress;
    const prev = this.lastReload;
    this.lastReload = r;

    if (this.arms) {
      const R = RELOAD[player.reloadKind] || RELOAD.tactical;
      const empty = player.reloadKind === 'empty';
      if (player.reloading) {
        if (empty && prev < R.out && r >= R.out && this.magMesh) {
          this.arms.bones.mag.updateWorldMatrix(true, false);
          this.arms.bones.mag.matrixWorld.decompose(this.dropped.position, this.dropped.quaternion, _ms);
          this.dropped.visible = true;
          this.dropV.set(-0.08, -0.55, 0.08);
        }
        if (this.magMesh) {
          this.magMesh.visible = empty ? (r < R.out || r >= R.in) : (r < 0.28 || r >= R.in);
        }
        if (this.magNewMesh) {
          this.magNewMesh.visible = empty ? (r >= 0.28 && r < R.in) : (r >= 0.36 && r < R.in);
        }
      } else {
        // Reset mag visibility immediately once filled (or once cancel blend completes) so well is never empty
        if (this.magMesh) {
          this.magMesh.visible = player.seated || player.ammo > 0 || this.arms.reloadWeight <= 0.01;
        }
        if (this.magNewMesh) this.magNewMesh.visible = false;
      }
    } else {
      // Gun-only fallback reload
      this.mag.position.copy(MAG_AT);
      this.mag.quaternion.identity();
      this.mag.visible = true;
      this.charge.position.z = 0;
      if (player.reloading) {
        const R = RELOAD[player.reloadKind];
        this.mag.visible = r < R.out || r >= R.in;
        if (prev < R.out && r >= R.out) {
          this.gun.updateMatrixWorld(true);
          this.gun.localToWorld(this.dropped.position.copy(MAG_AT));
          this.dropped.quaternion.copy(this.gun.quaternion);
          this.dropped.visible = true;
          this.dropV.set(-0.12, -0.25, 0.05);
        }
        if (player.reloadKind === 'empty' && r > R.in && r < R.charge + 0.04) {
          const pull = clamp((r - (R.charge - 0.1)) / 0.075, 0, 1);
          this.charge.position.z = (r < R.charge ? pull : Math.max(0, 1 - (r - R.charge) / 0.025)) * 0.06;
        }
      }
    }

    if (this.dropped.visible) {
      this.dropV.y -= 3.6 * dt;
      this.dropped.position.addScaledVector(this.dropV, dt);
      this.dropped.rotation.x += dt * 4;
      this.dropped.rotation.z += dt * 2.5;
      if (this.dropped.position.y < -1.2) this.dropped.visible = false;
    }
  }

  update(dt, player, cmd, time, lockFrac = this.lockFrac) {
    this.lockFrac = lockFrac;
    const lx = (cmd?.lookX || 0) + (cmd?.padX || 0), ly = (cmd?.lookY || 0) + (cmd?.padY || 0);
    this.swayX = damp(this.swayX, clamp(-lx * 1.2, -0.05, 0.05), 11, dt);
    this.swayY = damp(this.swayY, clamp(ly * 1.2, -0.045, 0.045), 11, dt);
    this.kick = damp(this.kick, 0, 13, dt);
    this.fireCurl = damp(this.fireCurl, 0, 22, dt);
    this.hinge = damp(this.hinge, 0, 18, dt);
    this.hingeFlash = damp(this.hingeFlash, 0, 9, dt);
    this.denyT += dt;
    this.sprint = damp(this.sprint, player.sprinting ? 1 : 0, player.sprinting ? 10 : 19, dt);

    const a = player.ads;
    const free = 1 - a * 0.88;
    const sp = this.sprint;
    const sl = player.slide;
    const bob = player.moveAmount * free * (1 + sp * 1.1);
    const k = this.kick;
    const h = this.hinge;
    const deny = this.denyT < 0.4 ? Math.sin(this.denyT * 58) * Math.exp(-this.denyT * 11) : 0;

    if (this.look !== this.timeline) this.applyLook(this.timeline);

    const g = this.gun;
    _procT.set(
      Math.cos(player.bobPhase) * lerp(0.011, 0.028, sp) * bob + this.swayX * free - sl * 0.03 * free - h * 0.012 * free + deny * 0.045,
      -Math.abs(Math.sin(player.bobPhase)) * lerp(0.015, 0.026, sp) * bob + this.swayY * free + Math.sin(time * 1.7) * 0.0025 * free
        - player.dipView * 0.05 * free + k * 0.006 * free - sl * 0.025 * free + h * 0.01 * free,
      k * lerp(0.062, 0.032, a) + h * 0.012,
    );
    _procR.set(
      k * lerp(0.085, 0.012, a) + this.swayY * 0.8 * free - player.dipView * 0.08 * free + h * 0.05 * free,
      this.swayX * 1.2 * free + this.roll * k * 0.012 + deny * 0.06,
      this.swayX * 0.8 * free + this.roll * k * lerp(0.05, 0.012, a) + sl * 0.3 * free + h * 0.09 * free - deny * 0.05,
    );

    if (this.arms) {
      // Pivot procedural rotations around the current gun center while AnimationMixer drives base/ADS/sprint/reload
      _pivot.lerpVectors(HIP_ANIM, SIGHT, a);
      g.rotation.copy(_procR);
      g.position.copy(_pivot).add(_procT).sub(_v.copy(_pivot).applyEuler(_procR));

      this.arms.update(dt, {
        ads: a,
        sprint: sp,
        reloading: player.reloading,
        reloadKind: player.reloadKind,
        reloadProgress: player.reloadProgress,
        fireCurl: this.fireCurl,
        lockFrac,
      });
    } else {
      // Gun-only fallback
      g.position.lerpVectors(HIP_FALLBACK, SIGHT, a).add(_procT);
      g.position.x -= sp * 0.075;
      g.position.y -= sp * 0.05;
      g.rotation.set(
        HIP_ROT_FALLBACK[0] * (1 - a) + _procR.x - sp * 0.3,
        HIP_ROT_FALLBACK[1] * (1 - a) + _procR.y + sp * 0.82,
        HIP_ROT_FALLBACK[2] * (1 - a) + _procR.z + sp * 0.34,
      );
    }

    this._updateReloadProps(player, dt);

    const denying = this.denyT < 0.4;
    if (this.accentMat) {
      this.accentMat.color.copy(denying ? STRIP.deny : STRIP[this.timeline]).multiplyScalar(1.1 + this.hingeFlash * 4);
    }
    if (this.trigger) this.trigger.position.z = Math.min(1, this.kick) * 0.004;

    this.flashT -= dt;
    this.flash.visible = this.flashT > 0;
    this.light.intensity = this.flashT > 0 ? 3.2 : 0;
  }
}
