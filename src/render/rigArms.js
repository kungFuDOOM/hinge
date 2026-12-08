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
let _sc = 1;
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

/**
 * Glove stitching and wear, computed in the skinned mesh's bind space (so it rides the fingers):
 * the bind-pose hand frame per side (wrist, finger axis, palm normal, knuckle distance) is
 * written into GLOVE_FRAME by RigArms. Seams: one along each side of every finger (where the
 * bind normal turns from the back of the hand to the palm), one across the back of the hand
 * below the knuckle panel and one round the wrist; each is a groove with a dashed raised
 * thread (bump from screen-space derivatives, faded by fwidth so it never shimmers). Wear:
 * value-noise scuffs on the palm (lighter, rougher suede) and polished fingertip pads.
 */
export const GLOVE_FRAME = {
  uWristL: { value: new THREE.Vector3() }, uWristR: { value: new THREE.Vector3() },
  uFingL: { value: new THREE.Vector3(0, 1, 0) }, uFingR: { value: new THREE.Vector3(0, 1, 0) },
  uPalmL: { value: new THREE.Vector3(0, 0, 1) }, uPalmR: { value: new THREE.Vector3(0, 0, 1) },
  uKnuck: { value: new THREE.Vector2(0.085, 0.085) },
};
function gloveDetail(m, key) {
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uPalm = m.userData.palm;
    Object.assign(sh.uniforms, GLOVE_FRAME);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 color;\nvarying float vPalm;\nvarying vec3 vBP;\nvarying vec3 vBN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPalm = color.r; vBP = position; vBN = normal;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
uniform vec3 uPalm; varying float vPalm; varying vec3 vBP; varying vec3 vBN;
uniform vec3 uWristL, uWristR, uFingL, uFingR, uPalmL, uPalmR; uniform vec2 uKnuck;
float gH; float gThread; float gScuff; float gGroove;
float h3(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float n3(vec3 p) { vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h3(i), h3(i + vec3(1,0,0)), f.x), mix(h3(i + vec3(0,1,0)), h3(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(h3(i + vec3(0,0,1)), h3(i + vec3(1,0,1)), f.x), mix(h3(i + vec3(0,1,1)), h3(i + vec3(1,1,1)), f.x), f.y), f.z); }
float seamLine(float d, float w) { float fw = max(fwidth(d), 1e-5); return 1.0 - smoothstep(w - fw, w + fw, abs(d)); }
void gloveSeams() {
  bool L = distance(vBP, uWristL) < distance(vBP, uWristR);
  vec3 W = L ? uWristL : uWristR, F = L ? uFingL : uFingR, P = L ? uPalmL : uPalmR; float kd = L ? uKnuck.x : uKnuck.y;
  vec3 n = normalize(vBN), rel = vBP - W; float along = dot(rel, F), pn = dot(n, P);
  vec3 A = normalize(cross(P, F)); float acr = dot(rel, A);
  float fingers = smoothstep(kd + 0.004, kd + 0.012, along);
  float side = fingers * seamLine(pn, 0.07) * smoothstep(0.3, 0.6, abs(dot(n, A)));
  float dorsal = smoothstep(-0.2, -0.45, pn);
  float panel = dorsal * seamLine(along - (kd - 0.021), 0.0009) * (1.0 - fingers);
  float wrist = seamLine(along + 0.006, 0.0009) * (1.0 - vPalm * 0.5);
  float dashA = 0.5 + 0.5 * sin(along * 1900.0), dashC = 0.5 + 0.5 * sin(acr * 1900.0);
  float fwA = fwidth(along * 1900.0), fwC = fwidth(acr * 1900.0);
  dashA = mix(smoothstep(0.35, 0.75, dashA), 0.5, clamp(fwA * 0.5, 0.0, 1.0));
  dashC = mix(smoothstep(0.35, 0.75, dashC), 0.5, clamp(fwC * 0.5, 0.0, 1.0));
  gGroove = max(side, max(panel, wrist));
  gThread = max(side * dashA, max(panel * dashC, wrist * dashC));
  gH = -gGroove * 0.6 + gThread * 0.9;
  float sc = n3(vBP * 180.0) * 0.6 + n3(vBP * 420.0) * 0.4;
  gScuff = smoothstep(0.55, 0.85, sc) * vPalm + smoothstep(0.6, 0.9, n3(vBP * 260.0)) * fingers * smoothstep(0.15, 0.5, pn) * 0.7;
}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
gloveSeams();
diffuseColor.rgb = mix(diffuseColor.rgb, uPalm, vPalm);
diffuseColor.rgb *= 1.0 - gGroove * 0.45;
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.32, 0.30, 0.27), gThread * 0.55);
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 1.55 + 0.02, gScuff * 0.6);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.86, vPalm);
roughnessFactor = mix(roughnessFactor, 0.95, gScuff * 0.7 + gThread * 0.3);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
{
  vec3 dpdx = dFdx(-vViewPosition), dpdy = dFdy(-vViewPosition);
  float dhx = dFdx(gH), dhy = dFdy(gH);
  vec3 r1 = cross(dpdy, normal), r2 = cross(normal, dpdx);
  float det = dot(dpdx, r1);
  vec3 grad = sign(det) * (dhx * r1 + dhy * r2);
  normal = normalize(abs(det) * normal - grad * 0.0006);
}`);
  };
  m.customProgramCacheKey = () => key;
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
  gloveDetail(glove, 'hinge-glove-v4');
  // full-finger glove: the v3 bare-fingertip slot now wears the same glove (the base normal map's
  // nails are faded out under the leather)
  const tip = glove.clone();
  tip.normalScale = new THREE.Vector2(0.22, 0.22);
  tip.userData.palm = glove.userData.palm;
  gloveDetail(tip, 'hinge-glove-tip-v4');
  return {
    Glove: glove,
    Skin: tip,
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
    // viewmodel cheat: the support arm is drawn slightly larger and the trigger arm slightly
    // smaller so both hands read at the same size despite the depth difference
    this.scale = { l: 1, r: 1 };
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
      // bind-space hand frame for the glove seams (geometry space of the skinned glove)
      const G = this.glove, bi = G.skeleton.boneInverses, bones = G.skeleton.bones;
      const geo = (b) => new THREE.Vector3().setFromMatrixPosition(new THREE.Matrix4().copy(G.bindMatrixInverse).multiply(bi[bones.indexOf(b)].clone().invert()));
      const w = geo(side.hand), k = geo(bone(`middle_01_${s}`)), ax = geo(bone(`index_01_${s}`)).sub(geo(bone(`pinky_01_${s}`)));
      const f = k.clone().sub(w), kd = f.length(); f.normalize();
      const pn = new THREE.Vector3().crossVectors(f, ax).normalize().multiplyScalar(s === 'l' ? 1 : -1);
      const U = s === 'l' ? 'L' : 'R';
      GLOVE_FRAME[`uWrist${U}`].value.copy(w); GLOVE_FRAME[`uFing${U}`].value.copy(f); GLOVE_FRAME[`uPalm${U}`].value.copy(pn);
      GLOVE_FRAME.uKnuck.value[s === 'l' ? 'x' : 'y'] = kd;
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
    const sd = this.sides[s], k = this.scale[s] * ARM_SCALE;
    _sc = k;
    const handW = _m.copy(handTarget).multiply(sd.handInFrame);
    _wrist.setFromMatrixPosition(handW);
    _handQ.setFromRotationMatrix(_m2.extractRotation(handW));
    // forearm: minimal-twist swing of the 'unbent wrist' rotation onto the forearm direction
    _lowerQ.copy(_handQ).multiply(sd.handInLowerInv);
    _v.copy(Y).applyQuaternion(_lowerQ);
    _lowerQ.premultiply(_q.setFromUnitVectors(_v, _v2.copy(elbowDir).negate()));
    _elbow.copy(_wrist).addScaledVector(elbowDir, sd.lowerLen * k);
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
