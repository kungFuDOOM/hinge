import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/*
 * Skinned first-person arms: both arms (upper arm to fingertips) cut from Quaternius'
 * Universal Base Characters (CC0, see README credits) by hinge-run/assetprep/cut.py, with the
 * original 65-joint UE-style skeleton and full three-bone fingers.
 *
 * Nothing is keyframed. Every frame the bones are driven from the Viewmodel's existing
 * procedural rig, so recoil / sway / bob / sprint / dip / slide / the code-driven reload all
 * carry over unchanged:
 *   hand bone     <- the hand frame (wrist, fingers, palm) carried by `support` (left) or the gun (right)
 *   lowerarm bone <- wrist position + the forearm direction of supportArm / triggerArm (aimArms)
 *   upperarm bone <- from the elbow toward a fixed off-screen shoulder
 *   finger bones  <- grip pose: per-bone curl (toward the palm), splay and twist, in radians
 * The mesh is split into a glove (hand + gauntlet) and a sleeve (forearm up), the sleeve is
 * inflated a few mm so it stands proud of the glove, over a raised gauntlet strap.
 */
const _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _s = new THREE.Vector3();
const Y = new THREE.Vector3(0, 1, 0);
const DIGITS = ['index', 'middle', 'ring', 'pinky', 'thumb'];
const STRAP = [0.058, 0.078]; // gauntlet strap band, metres up the forearm from the wrist joint
const SLEEVE_PUFF = 0.0085;
// the left glove runs further up the forearm so the Hinge (6-12 cm) sits on glove, not sleeve
const SHIFT = { l: 0.075, r: 0 };

export const ARM_SCALE = 1.0;

/** Frame matrix from wrist position, finger direction and palm direction (same as arms.js handFrame). */
export function frame(wrist, fingers, palm) {
  const y = new THREE.Vector3(...fingers).normalize();
  const z = new THREE.Vector3(...palm).negate();
  z.addScaledVector(y, -z.dot(y)).normalize();
  const x = new THREE.Vector3().crossVectors(y, z);
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(...wrist);
}

export async function loadArmsGLTF(url) {
  return new GLTFLoader().loadAsync(url);
}

/**
 * One skinned material, zoned in the shader from per-vertex attributes so the boundaries are
 * clean lines rather than the triangle edges of the low-poly forearm:
 *   aZone.x = metres up the forearm from the wrist joint (glove < strap < sleeve)
 *   aZone.y = how much the bind normal faces the palm side (palm and finger pads)
 * The model's sculpted normal map (knuckles, tendons, creases) reads as a thin leather glove.
 */
export function armMaterial(normalMap) {
  const u = {
    uGlove: { value: new THREE.Color(0x1d1e21) }, // charcoal synthetic leather
    uPalm: { value: new THREE.Color(0x1c1b1a) }, // dark suede palm and finger pads
    uStrap: { value: new THREE.Color(0x1d1d1e) }, // gauntlet strap
    uSleeve: { value: new THREE.Color(0x33382a) }, // olive flight-suit sleeve
    uStrapAt: { value: new THREE.Vector2(...STRAP) },
  };
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, normalMap, normalScale: new THREE.Vector2(0.9, 0.9) });
  m.userData.uniforms = u;
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aZone;\nvarying vec2 vZone;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvZone = aZone;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
uniform vec3 uGlove, uPalm, uStrap, uSleeve; uniform vec2 uStrapAt; varying vec2 vZone;
float zStrap, zSleeve, zPalm;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
float aa = fwidth(vZone.x) * 0.75 + 1e-4;
zStrap = smoothstep(uStrapAt.x - aa, uStrapAt.x + aa, vZone.x);
zSleeve = smoothstep(uStrapAt.y - aa, uStrapAt.y + aa, vZone.x);
zPalm = smoothstep(0.15, 0.45, vZone.y) * (1.0 - zStrap);
vec3 col = mix(uGlove, uPalm, zPalm);
col = mix(col, uStrap, zStrap);
col = mix(col, uSleeve, zSleeve);
// seam shading where glove meets strap and strap meets sleeve
float seam = min(abs(vZone.x - uStrapAt.x), abs(vZone.x - uStrapAt.y));
col *= mix(0.55, 1.0, smoothstep(0.0, 0.004, seam));
diffuseColor.rgb *= col;`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = mix(mix(0.4, 0.82, zPalm), 0.55, zStrap);
roughnessFactor = mix(roughnessFactor, 0.92, zSleeve);`);
  };
  m.customProgramCacheKey = () => 'hinge-arms-zoned';
  return m;
}

export class RigArms {
  constructor(gltf) {
    this.root = gltf.scene;
    this.root.scale.setScalar(ARM_SCALE);
    this.root.updateMatrixWorld(true);
    let mesh;
    this.root.traverse((o) => { if (o.isSkinnedMesh) mesh = o; });
    if (!mesh) throw new Error('pilot-arms: no skinned mesh');
    this.mesh = mesh;
    const bone = (n) => {
      const b = mesh.skeleton.getBoneByName(n);
      if (!b) throw new Error(`pilot-arms: missing bone ${n}`);
      return b;
    };
    const rootInv = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const bind = (b) => new THREE.Matrix4().multiplyMatrices(rootInv, b.matrixWorld); // model space, unscaled
    this.material = armMaterial(mesh.material.normalMap);

    this.sides = {};
    for (const s of ['l', 'r']) {
      const side = { s, upper: bone(`upperarm_${s}`), lower: bone(`lowerarm_${s}`), hand: bone(`hand_${s}`), digits: {} };
      const HB = bind(side.hand), LB = bind(side.lower), UB = bind(side.upper);
      const hp = new THREE.Vector3().setFromMatrixPosition(HB);
      const knuckle = new THREE.Vector3().setFromMatrixPosition(bind(bone(`middle_01_${s}`)));
      const across = new THREE.Vector3().setFromMatrixPosition(bind(bone(`index_01_${s}`))).sub(new THREE.Vector3().setFromMatrixPosition(bind(bone(`pinky_01_${s}`))));
      const fingers = knuckle.clone().sub(hp).normalize();
      const palm = new THREE.Vector3().crossVectors(fingers, across).normalize().multiplyScalar(s === 'l' ? 1 : -1);
      side.palmModel = palm.clone();
      side.fingersModel = fingers.clone();
      side.wristModel = hp.clone();
      // hand bone relative to the (wrist, fingers, palm) frame, in model units
      side.handInFrame = new THREE.Matrix4().copy(frame(hp.toArray(), fingers.toArray(), palm.toArray())).invert().multiply(HB);
      side.lowerLen = new THREE.Vector3().setFromMatrixPosition(LB).distanceTo(hp);
      side.upperLen = new THREE.Vector3().setFromMatrixPosition(UB).distanceTo(new THREE.Vector3().setFromMatrixPosition(LB));
      const rot = (M) => new THREE.Quaternion().setFromRotationMatrix(_m.extractRotation(M));
      side.handInLower = rot(LB).invert().multiply(rot(HB));
      side.lowerInUpper = rot(UB).invert().multiply(rot(LB));
      for (const d of DIGITS) {
        side.digits[d] = [1, 2, 3].map((i) => {
          const b = bone(`${d}_0${i}_${s}`);
          const W = rot(bind(b)).invert();
          const dir = new THREE.Vector3(0, 1, 0).applyQuaternion(rot(bind(b)));
          const curlAxis = new THREE.Vector3().crossVectors(dir, palm).normalize().applyQuaternion(W);
          const splayAxis = palm.clone().applyQuaternion(W);
          return { b, rest: b.quaternion.clone(), curlAxis, splayAxis };
        });
      }
      this.sides[s] = side;
    }
    this.bindLower = { l: bind(this.sides.l.lower).invert(), r: bind(this.sides.r.lower).invert() };
    this.splitMaterials();
    mesh.frustumCulled = false;
    mesh.castShadow = mesh.receiveShadow = false;
  }

  /** Bake the zone attribute (see armMaterial) and puff the sleeve out a few mm over the glove. */
  splitMaterials() {
    const geo = this.mesh.geometry;
    const pos = geo.attributes.position, nrm = geo.attributes.normal;
    const toModel = new THREE.Matrix4().copy(this.root.matrixWorld).invert().multiply(this.mesh.matrixWorld);
    const toLocal = toModel.clone().invert();
    const nMat = new THREE.Matrix3().getNormalMatrix(toModel);
    const zone = new Float32Array(pos.count * 2);
    const ss = THREE.MathUtils.smoothstep;
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
      const sd = _v.x > 0 ? this.sides.l : this.sides.r;
      _v2.fromBufferAttribute(nrm, i).applyMatrix3(nMat).normalize();
      const d0 = -_s.copy(_v).sub(sd.wristModel).dot(sd.fingersModel), d = d0 - SHIFT[sd.s];
      zone[i * 2] = d;
      zone[i * 2 + 1] = _v2.dot(sd.palmModel) * (1 - ss(d0, -0.01, 0.02));
      const off = 0.0025 * ss(d0, 0.0, 0.05) + SLEEVE_PUFF * ss(d, STRAP[1] - 0.01, STRAP[1] + 0.03);
      if (off <= 0) continue;
      _v.addScaledVector(_v2, off).applyMatrix4(toLocal);
      pos.setXYZ(i, _v.x, _v.y, _v.z);
    }
    pos.needsUpdate = true;
    geo.setAttribute('aZone', new THREE.BufferAttribute(zone, 2));
    this.mesh.material = this.material;
  }

  /** Forearm cross-section `d` metres up from the wrist, in lowerarm bone space (model units). */
  section(s, d) {
    const sd = this.sides[s], pos = this.mesh.geometry.attributes.position;
    const rootInv = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const toModel = rootInv.clone().multiply(this.mesh.matrixWorld);
    // bind pose of the lowerarm bone (the skeleton is still in bind pose at construction)
    const LBinv = this.bindLower[s];
    const pts = [];
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
      if ((_v.x > 0) !== (s === 'l')) continue;
      _v.applyMatrix4(LBinv);
      if (Math.abs(_v.y - (sd.lowerLen - d)) < 0.03) pts.push(_v.clone());
    }
    const c = pts.reduce((a, p) => a.add(p), new THREE.Vector3()).divideScalar(pts.length);
    let rx = 0, rz = 0;
    for (const p of pts) { rx = Math.max(rx, Math.abs(p.x - c.x)); rz = Math.max(rz, Math.abs(p.z - c.z)); }
    return { cx: c.x, cz: c.z, rx, rz };
  }

  /**
   * Pose one arm. handTarget: world matrix of the (wrist, fingers, palm) frame. elbowDir: world
   * unit vector from the wrist toward the elbow. shoulder: world point. pose: finger angles.
   */
  driveArm(s, handTarget, elbowDir, shoulder, pose) {
    const sd = this.sides[s];
    // hand
    const handW = _m.copy(handTarget).multiply(_m2.makeScale(ARM_SCALE, ARM_SCALE, ARM_SCALE)).multiply(sd.handInFrame);
    const wrist = new THREE.Vector3().setFromMatrixPosition(handW);
    const handQ = new THREE.Quaternion().setFromRotationMatrix(_m2.extractRotation(handW));
    // forearm: minimal-twist swing of the 'unbent wrist' rotation onto the forearm direction
    const lowerQ = handQ.clone().multiply(_q.copy(sd.handInLower).invert());
    _v.copy(Y).applyQuaternion(lowerQ);
    lowerQ.premultiply(_q.setFromUnitVectors(_v, _v2.copy(elbowDir).negate()));
    const elbow = wrist.clone().addScaledVector(elbowDir, sd.lowerLen * ARM_SCALE);
    // upper arm: from the shoulder to the elbow
    const upDir = elbow.clone().sub(shoulder).normalize();
    const upperQ = lowerQ.clone().multiply(_q.copy(sd.lowerInUpper).invert());
    _v.copy(Y).applyQuaternion(upperQ);
    upperQ.premultiply(_q.setFromUnitVectors(_v, upDir));
    const upperPos = elbow.clone().addScaledVector(upDir, -sd.upperLen * ARM_SCALE);
    this.setWorld(sd.upper, upperPos, upperQ);
    this.setWorld(sd.lower, elbow, lowerQ);
    this.setWorld(sd.hand, wrist, handQ);
    // fingers
    for (const d of DIGITS) {
      const p = pose[d];
      sd.digits[d].forEach((j, i) => {
        const [curl = 0, splay = 0] = p[i] || [];
        j.b.quaternion.copy(j.rest);
        if (splay) j.b.quaternion.multiply(_q.setFromAxisAngle(j.splayAxis, splay * (s === 'l' ? 1 : -1)));
        if (curl) j.b.quaternion.multiply(_q.setFromAxisAngle(j.curlAxis, curl));
      });
    }
    sd.upper.updateMatrixWorld(true);
  }

  setWorld(bone, pos, quat) {
    const parent = bone.parent;
    parent.updateWorldMatrix(true, false);
    _m2.compose(pos, quat, _s.setScalar(ARM_SCALE));
    _m2.premultiply(_m.copy(parent.matrixWorld).invert());
    _m2.decompose(bone.position, bone.quaternion, bone.scale);
    bone.updateMatrixWorld(true);
  }
}
