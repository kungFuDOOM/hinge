import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { loopSubdivide } from './subdivide.js';
import { gloveMaterial } from './gloveMaterial.js';

/*
 * Skinned first-person arms. The forearms and the skeleton are the two arms cut from the
 * Quaternius Universal Base Characters pack (CC0, see README), with one level of Loop
 * subdivision at load (subdivide.js). v8 replaces the stock hands with a self-made gloved hand
 * (public/models/hands-v8.bin, built by tools/build-hands-v8.mjs): tapered fingers with knuckle
 * and pad forms, skinned to the same bones, mirrored for the right hand. The stock hand and the
 * lower gauntlet are trimmed (TRIM_AT) where that mesh takes over. One procedural material
 * (gloveMaterial.js) shades both: a tactical glove with suede palm, rubber knuckle guard and a
 * strapped gauntlet, under a twill field-shirt sleeve whose hem sits SLEEVE_AT up the forearm.
 * Region masks are painted from the bind pose (paintMasks). The arms cast and receive the
 * viewmodel's sun shadow.
 *
 * Nothing is keyframed. Every frame the bones are driven from the Viewmodel rig:
 *   hand bone     <- the hand frame (wrist, fingers, palm)
 *   lowerarm bone <- wrist position + elbow direction, clamped to a natural wrist bend
 *   upperarm bone <- from the elbow toward a fixed off-screen shoulder
 *   finger bones  <- grip pose: per-bone curl (toward the palm) and splay, in radians
 * Both arms are drawn at the same scale.
 */
const _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _s = new THREE.Vector3(), _q2v = new THREE.Vector3();
const _wrist = new THREE.Vector3(), _elbow = new THREE.Vector3(), _up = new THREE.Vector3(), _upPos = new THREE.Vector3();
const _handQ = new THREE.Quaternion(), _lowerQ = new THREE.Quaternion(), _upperQ = new THREE.Quaternion();
const Y = new THREE.Vector3(0, 1, 0);
let _sc = 1;
const DIGITS = ['index', 'middle', 'ring', 'pinky', 'thumb'];
/** Sleeve hem sits this far up the forearm from the wrist (the glove gauntlet runs under it). */
const SLEEVE_AT = 0.062, SLEEVE_BLEND = 0.004;
/** Stock forearm triangles entirely below this (m up from the wrist) are dropped: the v8 hands cover them. */
const TRIM_AT = 0.047;
/** Max bend away from the bind-pose (straight) wrist. About 25 degrees. */
const MAX_WRIST = 0.44;
/** v8: the stock hand is ~22 cm wrist to fingertip; drawn at 93% it sits in proportion with the rifle. */
export const HAND_SCALE = 0.93;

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
  const [gltf, hands] = await Promise.all([
    new GLTFLoader().loadAsync(`${baseUrl}pilot-arms.glb`),
    fetch(`${baseUrl}hands-v8.bin`).then((r) => { if (!r.ok) throw new Error(`hands-v8.bin: ${r.status}`); return r.arrayBuffer(); }),
  ]);
  return { gltf, hands };
}

/**
 * v8 gloved hands (tools/build-hands-v8.mjs): the baked left hand plus its mirror image as one
 * indexed geometry skinned to `skeleton`.
 */
export function handsGeometry(buf, skeleton) {
  const dv = new DataView(buf), hb = dv.getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hb)));
  const n = head.vertexCount, m = head.indexCount;
  let o = 4 + hb;
  const P = new Float32Array(buf, o, n * 3); o += n * 12;
  const N = new Int16Array(buf, o, n * 3); o += n * 6; o += (4 - (o % 4)) % 4;
  const SI = new Uint8Array(buf, o, n * 4); o += n * 4;
  const SW = new Uint8Array(buf, o, n * 4); o += n * 4;
  const I = new Uint32Array(buf, o, m);
  const boneIx = (name) => { const i = skeleton.bones.findIndex((b) => b.name === name); if (i < 0) throw new Error(`hands-v8: missing bone ${name}`); return i; };
  const mapL = head.bones.map(boneIx), mapR = head.bones.map((b) => boneIx(b.replace(/_l$/, '_r')));
  const pos = new Float32Array(n * 6), nrm = new Float32Array(n * 6), si = new Uint16Array(n * 8), sw = new Float32Array(n * 8), idx = new Uint32Array(m * 2);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      pos[i * 3 + c] = P[i * 3 + c]; nrm[i * 3 + c] = N[i * 3 + c] / 32767;
      const r = (n + i) * 3 + c, mir = c === 0 ? -1 : 1; // mirror x
      pos[r] = P[i * 3 + c] * mir; nrm[r] = (N[i * 3 + c] / 32767) * mir;
    }
    for (let c = 0; c < 4; c++) {
      si[i * 4 + c] = mapL[SI[i * 4 + c]]; sw[i * 4 + c] = SW[i * 4 + c] / 255;
      si[(n + i) * 4 + c] = mapR[SI[i * 4 + c]]; sw[(n + i) * 4 + c] = SW[i * 4 + c] / 255;
    }
  }
  for (let t = 0; t < m; t += 3) {
    idx[t] = I[t]; idx[t + 1] = I[t + 1]; idx[t + 2] = I[t + 2];
    idx[m + t] = n + I[t]; idx[m + t + 1] = n + I[t + 2]; idx[m + t + 2] = n + I[t + 1]; // mirrored winding
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  g.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
  g.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeBoundingSphere();
  return g;
}

export class RigArms {
  constructor(assets) {
    const { gltf, hands } = assets;
    this.root = gltf.scene;
    this.root.scale.setScalar(ARM_SCALE);
    this.root.updateMatrixWorld(true);
    let mesh = null;
    this.root.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
    if (!mesh) throw new Error('pilot-arms: no skinned mesh');
    this.mesh = mesh;
    // v7: one level of Loop subdivision (4.6k -> 18k triangles) for round fingers and a clean silhouette
    const coarse = mesh.geometry;
    mesh.geometry = loopSubdivide(coarse);
    mesh.geometry.computeBoundingSphere();
    coarse.dispose();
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
      side.frameInv = frame(hp.toArray(), fingers.toArray(), palm.toArray(), new THREE.Matrix4()).invert();
      const thumbIn = new THREE.Vector3().setFromMatrixPosition(bind(bone(`thumb_01_${s}`))).applyMatrix4(side.frameInv);
      side.flipX = thumbIn.x < 0 ? -1 : 1; // hand-frame x mirrored so the thumb side is +x on both arms
      side.knuckles = ['index', 'middle', 'ring', 'pinky'].map((d) => new THREE.Vector3().setFromMatrixPosition(bind(bone(`${d}_01_${s}`))).applyMatrix4(side.frameInv));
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
    this.paintMasks(mesh.geometry);
    // v8: the stock hands are replaced by the baked gloved hands; their gauntlet runs up under
    // the sleeve hem and blends back into the stock forearm, which is trimmed below TRIM_AT
    this.hands = new THREE.SkinnedMesh(handsGeometry(hands, skel), null);
    this.paintMasks(this.hands.geometry);
    this.trimStockHands();
    mesh.parent.add(this.hands);
    this.hands.position.copy(mesh.position); this.hands.quaternion.copy(mesh.quaternion); this.hands.scale.copy(mesh.scale);
    this.hands.updateMatrixWorld(true);
    this.hands.bind(skel, mesh.bindMatrix);
    const nrm = mesh.material?.normalMap || null;
    if (nrm) nrm.colorSpace = THREE.NoColorSpace;
    const prev = mesh.material;
    mesh.material = gloveMaterial(nrm);
    const U = mesh.material.userData.u, kn = this.sides.l.knuckles;
    U.uSleeveAt.value = SLEEVE_AT;
    U.uKnuckle.value = kn.reduce((a, v) => a + v.y, 0) / kn.length;
    U.uHandW.value = Math.max(...kn.map((v) => Math.abs(v.x * this.sides.l.flipX - 0.004))) + 0.008;
    if (prev && prev !== mesh.material) { prev.normalMap = null; prev.dispose(); }
    // the hands share the glove shader without the stock normal map (their forms are modelled)
    this.hands.material = gloveMaterial(null);
    Object.assign(this.hands.material.userData.u, { uSleeveAt: U.uSleeveAt, uKnuckle: U.uKnuckle, uHandW: U.uHandW });
    for (const o of [mesh, this.hands]) { o.frustumCulled = false; o.castShadow = o.receiveShadow = true; }
  }

  /**
   * Bind-pose masks for the glove material (positions are not moved):
   *   aSleeve 0 on the glove, 1 on the sleeve; aHand hand-frame position (thumb side +x);
   *   aMask   (bone-axis height the palm/back seam runs through, fingertip-bone weight, proximal-phalanx weight).
   */
  paintMasks(geo) {
    const pos = geo.attributes.position;
    const SI = geo.attributes.skinIndex, SW = geo.attributes.skinWeight, bones = this.mesh.skeleton.bones;
    const tipBone = bones.map((b) => /(_03|_04_leaf)_[lr]$/.test(b.name));
    const proxBone = bones.map((b) => /^(index|middle|ring|pinky)_01_[lr]$/.test(b.name));
    const thumbBone = bones.map((b) => /^thumb_0[2-4]/.test(b.name));
    const rootInv = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const toModel = rootInv.clone().multiply(this.mesh.matrixWorld);
    for (const sd of Object.values(this.sides)) {
      sd.thumbAxis = ['thumb_01', 'thumb_02', 'thumb_03', 'thumb_04_leaf'].map((nm) => {
        const b = this.mesh.skeleton.getBoneByName(`${nm}_${sd.s}`);
        const v = new THREE.Vector3().setFromMatrixPosition(_m.multiplyMatrices(rootInv, b.matrixWorld)).applyMatrix4(sd.frameInv);
        v.x *= sd.flipX;
        return v;
      });
    }
    // each bone's bind-pose axis height (hand-frame z): the palm/back split runs through it
    const boneZ = bones.map((b) => {
      const sd = b.name.endsWith('_r') ? this.sides.r : this.sides.l;
      if (/^(hand|lowerarm|upperarm)_/.test(b.name)) return -0.006;
      return _v.setFromMatrixPosition(_m.multiplyMatrices(rootInv, b.matrixWorld)).applyMatrix4(sd.frameInv).z;
    });
    const n = pos.count, thumbW = new Float32Array(n), sleeve = new Float32Array(n), hand = new Float32Array(n * 3), mask = new Float32Array(n * 3);
    const ss = THREE.MathUtils.smoothstep;
    for (let i = 0; i < n; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
      const sd = _v.x >= 0 ? this.sides.l : this.sides.r;
      const along = -_s.copy(_v).sub(sd.wristModel).dot(sd.fingersModel);
      sleeve[i] = ss(along, SLEEVE_AT, SLEEVE_AT + SLEEVE_BLEND);
      _v.applyMatrix4(sd.frameInv);
      hand[i * 3] = _v.x * sd.flipX; hand[i * 3 + 1] = _v.y; hand[i * 3 + 2] = _v.z;
      let tip = 0, prox = 0, zc = 0;
      thumbW[i] = 0;
      for (let c = 0; c < 4; c++) {
        const b = SI.getComponent(i, c), w = SW.getComponent(i, c);
        if (thumbBone[b]) thumbW[i] += w;
        if (tipBone[b]) tip += w;
        if (proxBone[b]) prox += w;
        zc += w * boneZ[b];
      }
      // signed distance to the palm/back seam (+ on the back): a plane through the bone axis,
      // facing +z on the hand and fingers, and the thumb nail's way on the thumb
      let d = hand[i * 3 + 2] - zc;
      if (thumbW[i] > 0.5) {
        const T = sd.thumbAxis;
        _v.set(hand[i * 3], hand[i * 3 + 1], hand[i * 3 + 2]);
        let best = 1e9;
        for (let k = 0; k < T.length - 1; k++) {
          const a = T[k], b = T[k + 1];
          _v2.subVectors(b, a);
          const t = THREE.MathUtils.clamp(_s.subVectors(_v, a).dot(_v2) / _v2.lengthSq(), 0, 1);
          const p = _s.copy(a).addScaledVector(_v2, t), dist = p.distanceTo(_v);
          if (dist < best) { best = dist; _v2.normalize(); const nd = _q2v.set(0.75, 0, 0.66); nd.addScaledVector(_v2, -nd.dot(_v2)).normalize(); d = _v.clone().sub(p).dot(nd); }
        }
        d = THREE.MathUtils.lerp(hand[i * 3 + 2] - zc, d, ss(thumbW[i], 0.5, 0.8));
      }
      mask[i * 3] = d; mask[i * 3 + 1] = tip; mask[i * 3 + 2] = prox;
    }
    geo.setAttribute('aSleeve', new THREE.BufferAttribute(sleeve, 1));
    geo.setAttribute('aHand', new THREE.BufferAttribute(hand, 3));
    geo.setAttribute('aMask', new THREE.BufferAttribute(mask, 3));
  }

  /** Drop the stock triangles below TRIM_AT up the forearm (the hands and the lower gauntlet). */
  trimStockHands() {
    const geo = this.mesh.geometry, S = geo.attributes.aHand, idx = geo.index.array, keep = [];
    const below = (i) => -S.getY(i) < TRIM_AT;
    for (let t = 0; t < idx.length; t += 3) if (!(below(idx[t]) && below(idx[t + 1]) && below(idx[t + 2]))) keep.push(idx[t], idx[t + 1], idx[t + 2]);
    geo.setIndex(keep);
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
    // bounding-box centre (the vertex mean leans toward the densely meshed side)
    const lo = new THREE.Vector3(1e9, 0, 1e9), hi = new THREE.Vector3(-1e9, 0, -1e9);
    for (const p of pts) { lo.x = Math.min(lo.x, p.x); lo.z = Math.min(lo.z, p.z); hi.x = Math.max(hi.x, p.x); hi.z = Math.max(hi.z, p.z); }
    return { cx: (lo.x + hi.x) / 2, cz: (lo.z + hi.z) / 2, rx: (hi.x - lo.x) / 2, rz: (hi.z - lo.z) / 2 };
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
    _sc = k * HAND_SCALE;
    this.setWorld(sd.hand, _wrist, _handQ);
    _sc = k;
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
