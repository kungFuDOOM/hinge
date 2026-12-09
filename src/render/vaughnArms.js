import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clamp, damp, lerp } from '../core/utils.js';
import { Escapement } from './escapement.js';

const CANCEL_BLEND_TIME = 0.15;
const _xAxis = new THREE.Vector3(1, 0, 0);
const _zAxis = new THREE.Vector3(0, 0, 1);
const _q = new THREE.Quaternion();

const ARM_ENV = {
  mat_skin: 0.3,
  mat_sleeve: 0.3,
  mat_glove: 0.6,
  mat_armour: 0.75,
  mat_escapement: 0.85,
  mat_escapement_ceramic: 0.55,
  mat_escapement_ring: 0.2,
};

/** Load public/models/vaughn-arms.glb (with external textures/*.webp and animation clips). */
export async function loadVaughnArms(baseUrl, opts) {
  const gltf = await new GLTFLoader().loadAsync(`${baseUrl}vaughn-arms.glb`);
  return new VaughnArms(gltf, opts);
}

/**
 * Skinned PBR arms + Escapement animation controller loaded from vaughn-arms.glb.
 * Drives hold+idle base, ADS/sprint blends, progress-sampled reloads with 0.15s cancel fade,
 * additive trigger-finger curl on fire, and Escapement feedback.
 */
export class VaughnArms {
  constructor(gltf, { shadow = false } = {}) {
    this.root = gltf.scene;
    this.fov = 62;
    this.meshes = [];
    this.mesh = null;

    this.root.traverse((o) => {
      if (o.isMesh) {
        o.frustumCulled = false;
        const isRing = o.name === 'escapement_ring';
        const isFace = o.name === 'escapement_dial' || o.name === 'escapement_sweep';
        o.castShadow = shadow && !isRing && !isFace;
        o.receiveShadow = shadow && !isRing;
        if (o.material) {
          o.material.fog = false;
          if (o.material.name in ARM_ENV) o.material.envMapIntensity = ARM_ENV[o.material.name];
        }
        this.meshes.push(o);
        if (o.isSkinnedMesh && o.name === 'ArmSkin') this.mesh = o;
      }
    });
    if (!this.mesh) {
      this.root.traverse((o) => { if (o.isSkinnedMesh && !this.mesh) this.mesh = o; });
    }
    if (!this.mesh) throw new Error('vaughn-arms: no skinned mesh');

    const needBone = (name) => {
      const b = this.root.getObjectByName(name);
      if (!b) throw new Error(`vaughn-arms: missing bone ${name}`);
      return b;
    };
    this.bones = {
      root: needBone('root'),
      weapon: needBone('weapon'),
      mag: needBone('mag'),
      mag_new: needBone('mag_new'),
      charge: needBone('charge'),
      bolt_release: needBone('bolt_release'),
    };
    this.triggerFingers = [
      needBone('index_01_r'),
      needBone('index_02_r'),
      needBone('index_03_r'),
    ];

    this.escapement = new Escapement(this.root);

    this.mixer = new THREE.AnimationMixer(this.root);
    const clip = (name) => {
      const c = THREE.AnimationClip.findByName(gltf.animations, name);
      if (!c) throw new Error(`vaughn-arms: missing animation clip ${name}`);
      return c;
    };
    this.clips = {
      hold: clip('hold'),
      idle: clip('idle'),
      ads: clip('ads'),
      sprint: clip('sprint'),
      reload_tactical: clip('reload_tactical'),
      reload_empty: clip('reload_empty'),
    };
    this.actions = {
      hold: this.mixer.clipAction(this.clips.hold),
      idle: this.mixer.clipAction(this.clips.idle),
      ads: this.mixer.clipAction(this.clips.ads),
      sprint: this.mixer.clipAction(this.clips.sprint),
      tactical: this.mixer.clipAction(this.clips.reload_tactical),
      empty: this.mixer.clipAction(this.clips.reload_empty),
    };

    for (const [k, act] of Object.entries(this.actions)) {
      act.enabled = true;
      act.play();
      if (k === 'idle' || k === 'sprint') {
        act.setLoop(THREE.LoopRepeat, Infinity);
        act.paused = false;
      } else {
        act.setLoop(THREE.LoopOnce, 1);
        act.clampWhenFinished = true;
        act.paused = true;
        act.time = 0;
      }
    }

    this.reloadWeight = 0;
    this.wasReloading = false;
    this.lastKind = 'tactical';
    this.lastProgress = 0;
    this.lastSampleTime = 0;
    this.cancelTimer = 0;
    this.cancelStartWeight = 0;
  }

  /** Advance mixer, blend locomotion + progress-sampled reload, apply trigger curl & escapement. */
  update(dt, { ads = 0, sprint = 0, reloading = false, reloadKind = 'tactical', reloadProgress = 0, fireCurl = 0, lockFrac = 0 } = {}) {
    const kind = reloadKind === 'empty' ? 'empty' : 'tactical';

    if (reloading) {
      this.cancelTimer = 0;
      this.lastKind = kind;
      this.lastProgress = clamp(reloadProgress, 0, 1);
      // Fast ramp-in so switching from ADS into reload never snaps
      this.reloadWeight = !this.wasReloading ? (ads > 0.05 ? 0.35 : 1) : damp(this.reloadWeight, 1, 35, dt);
      const act = this.actions[kind];
      const other = this.actions[kind === 'empty' ? 'tactical' : 'empty'];
      this.lastSampleTime = this.lastProgress * act.getClip().duration;
      act.enabled = true;
      act.paused = true;
      act.time = this.lastSampleTime;
      act.setEffectiveWeight(this.reloadWeight);
      other.setEffectiveWeight(0);
    } else {
      if (this.wasReloading && this.lastProgress < 0.98 && this.reloadWeight > 0.01) {
        // Reload cancelled mid-way (e.g. sprint): blend out over ~0.15 s from last sampled time
        this.cancelTimer = CANCEL_BLEND_TIME;
        this.cancelStartWeight = this.reloadWeight;
      }
      if (this.cancelTimer > 0) {
        this.cancelTimer = Math.max(0, this.cancelTimer - dt);
        this.reloadWeight = this.cancelStartWeight * (this.cancelTimer / CANCEL_BLEND_TIME);
        const act = this.actions[this.lastKind];
        const other = this.actions[this.lastKind === 'empty' ? 'tactical' : 'empty'];
        act.enabled = true;
        act.paused = true;
        act.time = this.lastSampleTime;
        act.setEffectiveWeight(this.reloadWeight);
        other.setEffectiveWeight(0);
      } else {
        this.reloadWeight = 0;
        this.actions.tactical.setEffectiveWeight(0);
        this.actions.empty.setEffectiveWeight(0);
      }
    }
    this.wasReloading = reloading;

    const a = clamp(ads, 0, 1);
    const sp = clamp(sprint, 0, 1) * (1 - a);
    const locoRem = Math.max(0, 1 - a - sp);
    const idleFrac = lerp(0.85, 0.2, a);
    const baseScale = Math.max(0, 1 - this.reloadWeight);

    this.actions.hold.setEffectiveWeight(locoRem * (1 - idleFrac) * baseScale);
    this.actions.idle.setEffectiveWeight(locoRem * idleFrac * baseScale);
    this.actions.ads.setEffectiveWeight(a * baseScale);
    this.actions.sprint.setEffectiveWeight(sp * baseScale);

    this.mixer.update(dt);

    // Additive trigger-finger curl onto trigger blade when firing
    if (fireCurl > 0.001) {
      const f = clamp(fireCurl, 0, 1);
      const [b1, b2, b3] = this.triggerFingers;
      b1.quaternion.multiply(_q.setFromAxisAngle(_zAxis, THREE.MathUtils.degToRad(-8 * f)));
      b1.quaternion.multiply(_q.setFromAxisAngle(_xAxis, THREE.MathUtils.degToRad(-24 * f)));
      b2.quaternion.multiply(_q.setFromAxisAngle(_xAxis, THREE.MathUtils.degToRad(-42 * f)));
      b3.quaternion.multiply(_q.setFromAxisAngle(_xAxis, THREE.MathUtils.degToRad(-30 * f)));
    }

    this.root.updateMatrixWorld(true);
    this.escapement.update(dt, lockFrac);
  }
}
