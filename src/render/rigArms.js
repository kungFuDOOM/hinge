import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/*
 * Skinned first-person arms v3 (public/models/pilot-arms.glb, built by tools/build-arms-v3.py
 * from the CC0 Quaternius Universal Base Characters arms, see README credits):
 *   glove   high-poly hand (Catmull-Clark x2), half-finger cuts on thumb / index / middle with a
 *           hem down to bare fingertips, moulded knuckle guard, proximal finger pads
 *   strap   webbing wrist strap with a velcro tab
 *   sleeve  flight-suit sleeve tube: compression folds, sag, rolled cuff, inward hem
 * One primitive per material slot (Glove, Skin, Armour, Strap, Sleeve, SleeveIn), one shared
 * 65-joint skeleton. Maps: the base model's sculpted normal map (knuckles, tendons, nails) on
 * uv0 for glove + skin, a baked AO atlas on uv1 for everything, procedural tiling detail normals
 * (twill for the sleeve, webbing for the strap) generated here.
 *
 * Nothing is keyframed. Every frame the bones are driven from the Viewmodel's procedural rig:
 *   hand bone     <- the hand frame (wrist, fingers, palm)
 *   lowerarm bone <- wrist position + elbow direction
 *   upperarm bone <- from the elbow toward a fixed off-screen shoulder
 *   finger bones  <- grip pose: per-bone curl (toward the palm) and splay, in radians
 */
const _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _q = new THREE.Quaternion();
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _s = new THREE.Vector3();
const _wrist = new THREE.Vector3(), _elbow = new THREE.Vector3(), _up = new THREE.Vector3(), _upPos = new THREE.Vector3();
const _handQ = new THREE.Quaternion(), _lowerQ = new THREE.Quaternion(), _upperQ = new THREE.Quaternion();
const Y = new THREE.Vector3(0, 1, 0);
const DIGITS = ['index', 'middle', 'ring', 'pinky', 'thumb'];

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
function detailNormal(size, h, strength) {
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
function vnoise(u, v, n) { // periodic value noise, n cells per tile
  const x = u * n, y = v * n, i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
  const w = (a) => a * a * (3 - 2 * a), c = (a, b) => hash2(((a % n) + n) % n, ((b % n) + n) % n);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(c(i, j), c(i + 1, j), w(fx)), THREE.MathUtils.lerp(c(i, j + 1), c(i + 1, j + 1), w(fx)), w(fy));
}

/** Twill: diagonal ribs (4 per tile), visible thread crossings, slub noise. 1 tile = 1 cm. */
const twill = () => detailNormal(256, (u, v) => {
  const rib = Math.abs(Math.sin(Math.PI * 4 * (u + v)));
  const thread = 0.25 * Math.sin(TAU * 32 * u) * Math.sin(TAU * 32 * v);
  return rib * 0.8 + thread + 0.35 * vnoise(u, v, 8) + 0.15 * vnoise(u, v, 32);
}, 2.2);
/** Webbing: tight ribs running around the wrist, with a woven edge band. */
const webbing = () => detailNormal(128, (u, v) => {
  const rib = Math.abs(Math.sin(Math.PI * 6 * v)) ** 0.7;
  return rib + 0.2 * Math.sin(TAU * 16 * u) * Math.sin(TAU * 6 * v) + 0.2 * vnoise(u, v, 8);
}, 2.5);

export async function loadArmsAssets(baseUrl) {
  const tl = new THREE.TextureLoader();
  const [gltf, ao, nrm] = await Promise.all([
    new GLTFLoader().loadAsync(`${baseUrl}pilot-arms.glb`),
    tl.loadAsync(`${baseUrl}pilot-arms-ao.jpg`),
    tl.loadAsync(`${baseUrl}pilot-arms-normal.jpg`),
  ]);
  for (const t of [ao, nrm]) { t.flipY = false; t.colorSpace = THREE.NoColorSpace; t.anisotropy = 8; }
  ao.channel = 1;
  return { gltf, ao, nrm };
}

/** Physical materials per slot. Viewmodel materials skip fog so the timeline never washes them out. */
export function armMaterials({ ao, nrm }) {
  const tw = twill(), web = webbing();
  const base = { aoMap: ao, aoMapIntensity: 1, fog: false, metalness: 0 };
  const glove = new THREE.MeshPhysicalMaterial({
    ...base, color: 0x2a2b2e, roughness: 0.52, normalMap: nrm, normalScale: new THREE.Vector2(0.85, 0.85),
    sheen: 0.35, sheenColor: new THREE.Color(0x6a6660), sheenRoughness: 0.6, specularIntensity: 0.6,
  });
  // palm side (vertex colour R) is a dark tan suede: lighter, rougher, more sheen
  glove.userData.palm = { value: new THREE.Color(0x4d463d) };
  glove.onBeforeCompile = (sh) => {
    sh.uniforms.uPalm = glove.userData.palm;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 color;\nvarying float vPalm;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPalm = color.r;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uPalm;\nvarying float vPalm;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = mix(diffuseColor.rgb, uPalm, vPalm);')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.86, vPalm);');
  };
  glove.customProgramCacheKey = () => 'hinge-glove-v3';
  return {
    Glove: glove,
    // bare fingertips: warm albedo, red-tinted sheen as a cheap subsurface rim
    Skin: new THREE.MeshPhysicalMaterial({
      ...base, color: 0xa47660, roughness: 0.52, normalMap: nrm, normalScale: new THREE.Vector2(0.7, 0.7),
      sheen: 0.4, sheenColor: new THREE.Color(0xb8553e), sheenRoughness: 0.45, specularIntensity: 0.4,
    }),
    // moulded knuckle guard + finger pads: matte-satin polymer with a light clearcoat
    Armour: new THREE.MeshPhysicalMaterial({ ...base, color: 0x3a3c3e, roughness: 0.48, clearcoat: 0.45, clearcoatRoughness: 0.32 }),
    Strap: new THREE.MeshPhysicalMaterial({
      ...base, color: 0x5c5040, roughness: 0.85, normalMap: web, normalScale: new THREE.Vector2(0.6, 0.6),
      sheen: 0.5, sheenColor: new THREE.Color(0x8c7e66), sheenRoughness: 0.7,
    }),
    Sleeve: new THREE.MeshPhysicalMaterial({
      ...base, color: 0x36412c, roughness: 0.9, normalMap: (() => { tw.repeat.set(30, 25); return tw; })(), normalScale: new THREE.Vector2(0.55, 0.55),
      sheen: 0.8, sheenColor: new THREE.Color(0x7d8c6c), sheenRoughness: 0.55,
    }),
    SleeveIn: new THREE.MeshPhysicalMaterial({ ...base, color: 0x1a1d16, roughness: 1 }),
  };
}

export class RigArms {
  constructor(assets) {
    const { gltf } = assets;
    this.root = gltf.scene;
    this.root.scale.setScalar(ARM_SCALE);
    this.root.updateMatrixWorld(true);
    this.meshes = [];
    this.root.traverse((o) => { if (o.isSkinnedMesh) this.meshes.push(o); });
    if (!this.meshes.length) throw new Error('pilot-arms: no skinned mesh');
    this.materials = armMaterials(assets);
    for (const m of this.meshes) {
      const mat = this.materials[m.material.name];
      if (!mat) throw new Error(`pilot-arms: unknown material ${m.material.name}`);
      m.material.dispose();
      m.material = mat;
      m.frustumCulled = false;
      m.castShadow = m.receiveShadow = false;
    }
    this.glove = this.meshes.find((m) => m.material === this.materials.Glove);
    const skel = this.meshes[0].skeleton;
    const bone = (n) => {
      const b = skel.getBoneByName(n);
      if (!b) throw new Error(`pilot-arms: missing bone ${n}`);
      return b;
    };
    const rootInv = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const bind = (b) => new THREE.Matrix4().multiplyMatrices(rootInv, b.matrixWorld); // model space
    this.sides = {};
    for (const s of ['l', 'r']) {
      const side = { s, upper: bone(`upperarm_${s}`), lower: bone(`lowerarm_${s}`), hand: bone(`hand_${s}`), digits: {} };
      const HB = bind(side.hand), LB = bind(side.lower), UB = bind(side.upper);
      const hp = new THREE.Vector3().setFromMatrixPosition(HB);
      const knuckle = new THREE.Vector3().setFromMatrixPosition(bind(bone(`middle_01_${s}`)));
      const across = new THREE.Vector3().setFromMatrixPosition(bind(bone(`index_01_${s}`))).sub(new THREE.Vector3().setFromMatrixPosition(bind(bone(`pinky_01_${s}`))));
      const fingers = knuckle.clone().sub(hp).normalize();
      const palm = new THREE.Vector3().crossVectors(fingers, across).normalize().multiplyScalar(s === 'l' ? 1 : -1);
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
  }

  /** Forearm cross-section of the glove `d` metres up from the wrist, in lowerarm bone space. */
  section(s, d) {
    const sd = this.sides[s], pos = this.glove.geometry.attributes.position;
    const toModel = new THREE.Matrix4().copy(this.root.matrixWorld).invert().multiply(this.glove.matrixWorld);
    const pts = [];
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
      if ((_v.x > 0) !== (s === 'l')) continue;
      _v.applyMatrix4(sd.bindLowerInv);
      if (Math.abs(_v.y - (sd.lowerLen - d)) < 0.012) pts.push(_v.clone());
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
    const handW = _m.copy(handTarget).multiply(sd.handInFrame);
    _wrist.setFromMatrixPosition(handW);
    _handQ.setFromRotationMatrix(_m2.extractRotation(handW));
    // forearm: minimal-twist swing of the 'unbent wrist' rotation onto the forearm direction
    _lowerQ.copy(_handQ).multiply(sd.handInLowerInv);
    _v.copy(Y).applyQuaternion(_lowerQ);
    _lowerQ.premultiply(_q.setFromUnitVectors(_v, _v2.copy(elbowDir).negate()));
    _elbow.copy(_wrist).addScaledVector(elbowDir, sd.lowerLen * ARM_SCALE);
    _up.copy(_elbow).sub(shoulder).normalize();
    _upperQ.copy(_lowerQ).multiply(sd.lowerInUpperInv);
    _v.copy(Y).applyQuaternion(_upperQ);
    _upperQ.premultiply(_q.setFromUnitVectors(_v, _up));
    _upPos.copy(_elbow).addScaledVector(_up, -sd.upperLen * ARM_SCALE);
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
    _m2.compose(pos, quat, _s.setScalar(ARM_SCALE));
    _m2.premultiply(_m.copy(parent.matrixWorld).invert());
    _m2.decompose(bone.position, bone.quaternion, bone.scale);
    bone.updateMatrixWorld(true);
  }
}
