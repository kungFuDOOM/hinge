import * as THREE from 'three';
import { clamp, damp } from '../core/utils.js';

export const STRIP = {
  then: new THREE.Color(1.0, 0.72, 0.22),
  now: new THREE.Color(0.25, 0.9, 0.82),
  deny: new THREE.Color(1.0, 0.12, 0.08),
};

const MARK_RAD = Math.PI / 6; // 30 degrees per dial mark (clockwise = negative Z)
const SETTLE_TIME = 0.04;

/**
 * Runtime controller for the left-forearm Escapement wrist device inside vaughn-arms.glb.
 * Drives escapement_sweep (30-deg mark jump with 40 ms overshoot settle) and escapement_ring
 * (timeline colour, shift/deny flash, and lockout arc/brightness via uniform writes only).
 */
export class Escapement {
  constructor(root) {
    this.sweep = root.getObjectByName('escapement_sweep') || null;
    this.ring = root.getObjectByName('escapement_ring') || null;
    this.dial = root.getObjectByName('escapement_dial') || null;
    this.housing = root.getObjectByName('escapement_housing') || null;

    this.timeline = 'then';
    this.targetAngle = 0;
    this.kickT = 1;
    this.flash = 0;
    this.denyT = 9;
    this.uniforms = {
      uLockFrac: { value: 0 },
      uGlowBoost: { value: 1 },
    };

    if (this.ring?.material) {
      const m = this.ring.material;
      m.fog = false;
      m.color.setHex(0xffffff);
      m.emissive.copy(STRIP.then);
      m.emissiveIntensity = 0.85;
      m.userData.escapementUniforms = this.uniforms;
      m.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, this.uniforms);
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vEscRingPos;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvEscRingPos = position;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', `#include <common>
uniform float uLockFrac;
uniform float uGlowBoost;
varying vec3 vEscRingPos;`)
          .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
float escAng = mod(atan(vEscRingPos.x, vEscRingPos.y), 6.2831853);
float escFrac = escAng / 6.2831853;
float escArc = 1.0 - smoothstep(uLockFrac - 0.02, uLockFrac + 0.02, escFrac);
float escLockMul = mix(1.0, mix(0.22, 1.45, escArc), step(0.001, uLockFrac));
totalEmissiveRadiance *= escLockMul * uGlowBoost;`);
      };
      m.customProgramCacheKey = () => 'hinge-escapement-ring-v1';
      m.needsUpdate = true;
    }
  }

  /** Shift accepted: advance sweep one mark (-30 deg) with a 40 ms overshoot settle and flash ring. */
  hingeKick(to) {
    this.timeline = to || this.timeline;
    this.targetAngle -= MARK_RAD;
    this.kickT = 0;
    this.flash = 1;
  }

  /** Refused shift: turn ring red and flash bright. */
  denyJolt() {
    this.denyT = 0;
    this.flash = 1;
  }

  /** Update sweep rotation and ring uniforms/colour (no new materials or shaders). */
  update(dt, lockFrac = 0) {
    this.kickT += dt;
    this.denyT += dt;
    this.flash = damp(this.flash, 0, 9, dt);

    if (this.sweep) {
      let over = 0;
      if (this.kickT < SETTLE_TIME + 0.01) {
        const t = this.kickT;
        over = -0.095 * Math.exp(-t / 0.013) * Math.cos((t * Math.PI) / 0.025);
      }
      this.sweep.rotation.z = this.targetAngle + over;
    }

    const lf = clamp(lockFrac || 0, 0, 1);
    this.uniforms.uLockFrac.value = lf;
    this.uniforms.uGlowBoost.value = 1.0 + this.flash * 5.2 + lf * 0.45;

    if (this.ring?.material) {
      const denying = this.denyT < 0.4;
      const col = denying ? STRIP.deny : (STRIP[this.timeline] || STRIP.then);
      this.ring.material.emissive.copy(col);
      this.ring.material.emissiveIntensity = denying ? 1.25 : 0.85;
    }
  }
}
