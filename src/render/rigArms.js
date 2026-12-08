import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/*
 * Skinned first-person arms (public/models/pilot-arms.glb): the two arms cut from the
 * Quaternius Universal Base Characters pack (CC0, see README). Stock mesh and skeleton,
 * no resculpt. One material: a basic skin tone on the hands and a plain sleeve up the arm,
 * blended a few centimetres above the wrist so the wrist stays bare skin. The model's own
 * sculpted normal map is kept on the skin and faded out on the sleeve.
 *
 * Nothing is keyframed. Every frame the bones are driven from the Viewmodel rig:
 *   hand bone     <- the hand frame (wrist, fingers, palm)
 *   lowerarm bone <- wrist position + elbow direction, clamped to a natural wrist bend
 *   upperarm bone <- from the elbow toward a fixed off-screen shoulder
 *   finger bones  <- grip pose: per-bone curl (toward the palm) and splay, in radians
 * Both arms are drawn at the same scale.
 */
const _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _s = new THREE.Vector3();
const _wrist = new THREE.Vector3(), _elbow = new THREE.Vector3(), _up = new THREE.Vector3(), _upPos = new THREE.Vector3();
const _handQ = new THREE.Quaternion(), _lowerQ = new THREE.Quaternion(), _upperQ = new THREE.Quaternion();
const Y = new THREE.Vector3(0, 1, 0);
let _sc = 1;
const DIGITS = ['index', 'middle', 'ring', 'pinky', 'thumb'];
/** Sleeve starts this far up the forearm from the wrist, then blends over BLEND metres. */
const SLEEVE_AT = 0.048, SLEEVE_BLEND = 0.022;
/** Max bend away from the bind-pose (straight) wrist. About 25 degrees. */
const MAX_WRIST = 0.44;

export const ARM_SCALE = 1.0;

/** Frame matrix from wrist position, finger direction and palm direction. */
export function frame(wrist, fingers, palm, out = new THREE.Matrix4()) {
  const y = _v.set(fingers[0], fingers[1], fingers[2]).normalize();
  const z = _v2.set(-palm[0], -palm[1], -palm[2]);
  z.addScaledVector(y, -z.dot(y)).normalize();
  const x = _s.crossVectors(y, z);
  return out.makeBasis(x, y, z).setPosition(wrist[0], wrist[1], wrist[2]);
}

/** Tiling tangent-space normal map from a periodic height function h(u, v) on [0,1)^2. */
export function detailNormal(size, h, strength) {
  const H = new Float32Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) H[y * size + x] = h(x / size, y / size);
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const at = (i, j) => H[((j + size) % size) * size + ((i + size) % size)];
    const dx = (at(x + 1, y) - at(x - 1, y)) * strength, dy = (at(x, y + 1) - at(x, y - 1)) * strength;
    const l = Math.hypot(dx, dy, 1), k = (y * size + x) * 4;
    data[k] = (-dx / l * 0.5 + 0.5) * 255; data[k + 1] = (-dy / l * 0.5 + 0.5) * 255; data[k + 2] = (1 / l * 0.5 + 0.5) * 255; data[k + 3] = 255;
  }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
  t.anisotropy = 8; t.colorSpace = THREE.NoColorSpace; t.needsUpdate = true;
  return t;
}

const TAU = Math.PI * 2;
function hash2(x, y) { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); }
export function vnoise(u, v, n) { // periodic value noise, n cells per tile
  const x = u * n, y = v * n, i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
  const w = (a) => a * a * (3 - 2 * a), c = (a, b) => hash2(((a % n) + n) % n, ((b % n) + n) % n);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(c(i, j), c(i + 1, j), w(fx)), THREE.MathUtils.lerp(c(i, j + 1), c(i + 1, j + 1), w(fx)), w(fy));
}

export async function loadArmsAssets(baseUrl) {
  const gltf = await new GLTFLoader().loadAsync(`${baseUrl}pilot-arms.glb`);
  return { gltf };
}

/**
 * One standard material. aSleeve is 0 on skin and 1 on the sleeve (painted from the bind pose).
 * The stock normal map stays on the skin and drops out across the cuff.
 */
function plainArmMaterial(normalMap) {
  const u = {
    uSkin: { value: new THREE.Color(0xc48a6a) },
    uSleeve: { value: new THREE.Color(0x3a4250) },
  };
  const m = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.7, metalness: 0, fog: false,
    normalMap: normalMap || null,
    normalScale: normalMap ? new THREE.Vector2(0.55, 0.55) : undefined,
  });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aSleeve;\nvarying float vSleeve;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSleeve = aSleeve;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uSkin; uniform vec3 uSleeve; varying float vSleeve;')
      .replace('#include <color_fragment>', `#include <color_fragment>
diffuseColor.rgb *= mix(uSkin, uSleeve, vSleeve);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = mix(0.62, 0.94, vSleeve);`)
      .replace('#include <normal_fragment_maps>', `vec3 geoN = normalize(normal);
#include <normal_fragment_maps>
normal = normalize(mix(normal, geoN, vSleeve));`);
  };
  m.customProgramCacheKey = () => 'hinge-arms-v6-plain';
  return m;
}

export class RigArms {
  constructor(assets) {
    const { gltf } = assets;
    this.root = gltf.scene;
    this.root.scale.setScalar(ARM_SCALE);
    this.root.updateMatrixWorld(true);
    let mesh = null;
    this.root.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
    if (!mesh) throw new Error('pilot-arms: no skinned mesh');
    this.mesh = mesh;
    const skel = mesh.skeleton;
    const bone = (n) => {
      const b = skel.getBoneByName(n);
      if (!b) throw new Error(`pilot-arms: missing bone ${n}`);
      return b;
    };
    const rootInv = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const bind = (b) => new THREE.Matrix4().multiplyMatrices(rootInv, b.matrixWorld);
    this.sides = {};
    // both arms share one scale; perspective is left alone
    this.scale = { l: 1, r: 1 };
    for (const s of ['l', 'r']) {
      const side = { s, upper: bone(`upperarm_${s}`), lower: bone(`lowerarm_${s}`), hand: bone(`hand_${s}`), digits: {} };
      const HB = bind(side.hand), LB = bind(side.lower), UB = bind(side.upper);
      const hp = new THREE.Vector3().setFromMatrixPosition(HB);
      const knuckle = new THREE.Vector3().setFromMatrixPosition(bind(bone(`middle_01_${s}`)));
      const across = new THREE.Vector3().setFromMatrixPosition(bind(bone(`index_01_${s}`))).sub(new THREE.Vector3().setFromMatrixPosition(bind(bone(`pinky_01_${s}`))));
      const fingers = knuckle.clone().sub(hp).normalize();
      const palm = new THREE.Vector3().crossVectors(fingers, across).normalize().multiplyScalar(s === 'l' ? 1 : -1);
      side.wristModel = hp.clone();
      side.fingersModel = fingers.clone();
      side.handInFrame = frame(hp.toArray(), fingers.toArray(), palm.toArray(), new THREE.Matrix4()).invert().multiply(HB);
      side.lowerLen = new THREE.Vector3().setFromMatrixPosition(LB).distanceTo(hp);
      side.upperLen = new THREE.Vector3().setFromMatrixPosition(UB).distanceTo(new THREE.Vector3().setFromMatrixPosition(LB));
      const rot = (M) => new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(M));
      side.handInLowerInv = rot(LB).invert().multiply(rot(HB)).invert();
      side.lowerInUpperInv = rot(UB).invert().multiply(rot(LB)).invert();
      side.bindLowerInv = LB.clone().invert();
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
    this.paintSleeve();
    const nrm = mesh.material?.normalMap || null;
    if (nrm) nrm.colorSpace = THREE.NoColorSpace;
    const prev = mesh.material;
    mesh.material = plainArmMaterial(nrm);
    if (prev && prev !== mesh.material) { prev.normalMap = null; prev.dispose(); }
    mesh.frustumCulled = false;
    mesh.castShadow = mesh.receiveShadow = false;
  }

  /** Bind-pose sleeve mask: 0 at the hand and wrist, 1 up the forearm. Positions are not moved. */
  paintSleeve() {
    const geo = this.mesh.geometry, pos = geo.attributes.position;
    const toModel = new THREE.Matrix4().copy(this.root.matrixWorld).invert().multiply(this.mesh.matrixWorld);
    const sleeve = new Float32Array(pos.count);
    const ss = THREE.MathUtils.smoothstep;
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
      const sd = _v.x >= 0 ? this.sides.l : this.sides.r;
      const along = -_s.copy(_v).sub(sd.wristModel).dot(sd.fingersModel);
      sleeve[i] = ss(along, SLEEVE_AT, SLEEVE_AT + SLEEVE_BLEND);
    }
    geo.setAttribute('aSleeve', new THREE.BufferAttribute(sleeve, 1));
  }

  /** Forearm cross-section `d` metres up from the wrist, in lowerarm bone space. */
  section(s, d) {
    const sd = this.sides[s], pos = this.mesh.geometry.attributes.position;
    const toModel = new THREE.Matrix4().copy(this.root.matrixWorld).invert().multiply(this.mesh.matrixWorld);
    const pts = [];
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
      if ((_v.x > 0) !== (s === 'l')) continue;
      _v.applyMatrix4(sd.bindLowerInv);
      if (Math.abs(_v.y - (sd.lowerLen - d)) < 0.012) pts.push(_v.clone());
    }
    if (!pts.length) return { cx: 0, cz: 0, rx: 0.04, rz: 0.04 };
    const c = pts.reduce((a, p) => a.add(p), new THREE.Vector3()).divideScalar(pts.length);
    let rx = 0, rz = 0;
    for (const p of pts) { rx = Math.max(rx, Math.abs(p.x - c.x)); rz = Math.max(rz, Math.abs(p.z - c.z)); }
    return { cx: c.x, cz: c.z, rx, rz };
  }

  /**
   * Pose one arm. handTarget: world matrix of the (wrist, fingers, palm) frame. elbowDir: world
   * unit vector from the wrist toward the elbow. shoulder: world point. pose: finger angles.
   * The wrist bend is clamped so the forearm cannot kink off the hand.
   */
  driveArm(s, handTarget, elbowDir, shoulder, pose) {
    const sd = this.sides[s], k = this.scale[s] * ARM_SCALE;
    _sc = k;
    const handW = _m.copy(handTarget).multiply(sd.handInFrame);
    _wrist.setFromMatrixPosition(handW);
    _handQ.setFromRotationMatrix(_m2.extractRotation(handW));
    // forearm: swing the straight-wrist rotation toward the elbow, but only up to MAX_WRIST
    _lowerQ.copy(_handQ).multiply(sd.handInLowerInv);
    _v.copy(Y).applyQuaternion(_lowerQ);
    _v2.copy(elbowDir);
    if (_v2.lengthSq() < 1e-8) _v2.set(0, -1, 0.2);
    _v2.negate().normalize();
    _q.setFromUnitVectors(_v, _v2);
    const ang = 2 * Math.acos(THREE.MathUtils.clamp(_q.w, -1, 1));
    if (ang > MAX_WRIST) _q.copy(_q2.identity().slerp(_q, MAX_WRIST / ang));
    _lowerQ.premultiply(_q);
    _v.copy(Y).applyQuaternion(_lowerQ);
    _elbow.copy(_wrist).addScaledVector(_v, -sd.lowerLen * k);
    _up.copy(_elbow).sub(shoulder).normalize();
    _upperQ.copy(_lowerQ).multiply(sd.lowerInUpperInv);
    _v.copy(Y).applyQuaternion(_upperQ);
    _upperQ.premultiply(_q.setFromUnitVectors(_v, _up));
    _upPos.copy(_elbow).addScaledVector(_up, -sd.upperLen * k);
    this.setWorld(sd.upper, _upPos, _upperQ);
    this.setWorld(sd.lower, _elbow, _lowerQ);
    this.setWorld(sd.hand, _wrist, _handQ);
    for (const d of DIGITS) {
      const p = pose[d], js = sd.digits[d];
      for (let i = 0; i < 3; i++) {
        const j = js[i], pi = p[i];
        const curl = pi ? pi[0] || 0 : 0, splay = pi ? pi[1] || 0 : 0;
        j.b.quaternion.copy(j.rest);
        if (splay) j.b.quaternion.multiply(_q.setFromAxisAngle(j.splayAxis, splay * (s === 'l' ? 1 : -1)));
        if (curl) j.b.quaternion.multiply(_q.setFromAxisAngle(j.curlAxis, curl));
      }
    }
    sd.upper.updateMatrixWorld(true);
  }

  setWorld(bone, pos, quat) {
    const parent = bone.parent;
    parent.updateWorldMatrix(true, false);
    _m2.compose(pos, quat, _s.setScalar(_sc));
    _m2.premultiply(_m.copy(parent.matrixWorld).invert());
    _m2.decompose(bone.position, bone.quaternion, bone.scale);
    bone.updateMatrixWorld(true);
  }
}
