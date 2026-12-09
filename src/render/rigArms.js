import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { skinDetailMaps, fabricWeaveMaps } from './textures.js';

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
/** Sleeve starts this far up the forearm from the wrist, then blends crisply at the cuff lip. */
const SLEEVE_AT = 0.048, SLEEVE_BLEND = 0.007;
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
 * PBR skin + tactical flight-suit sleeve material.
 * Combines the stock sculpted normal map with high-frequency procedural skin pores / fabric weave,
 * anatomical bind-pose zones (knuckles, fingertips/nails, crease AO, subcutaneous veins, cuff hem),
 * cloth sheen, and wrap/subsurface-scatter shading on skin.
 */
function plainArmMaterial(normalMap) {
  const skinTex = skinDetailMaps(512);
  const clothTex = fabricWeaveMaps(512);
  // Ensure a valid normal map is always bound so Three.js supplies the tangent frame `tbn`.
  const baseNormal = normalMap || skinTex.normalMap;
  baseNormal.colorSpace = THREE.NoColorSpace;
  baseNormal.anisotropy = 16;
  baseNormal.minFilter = THREE.LinearMipmapLinearFilter;
  baseNormal.magFilter = THREE.LinearFilter;
  baseNormal.generateMipmaps = true;
  baseNormal.needsUpdate = true;

  const u = {
    uSkin: { value: new THREE.Color(0xb17254) },
    uSleeve: { value: new THREE.Color(0x2a3139) },
    uCuff: { value: new THREE.Color(0x1f252b) },
    uSkinNorm: { value: skinTex.normalMap },
    uSkinDetail: { value: skinTex.detailMap },
    uClothNorm: { value: clothTex.normalMap },
    uClothDetail: { value: clothTex.detailMap },
    uKeyDirView: { value: new THREE.Vector3(-0.4, 0.75, 0.52).normalize() },
    uKeyCol: { value: new THREE.Color(0xffc885) },
  };
  const m = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 0.52,
    metalness: 0.0,
    specularIntensity: 0.72,
    specularColor: new THREE.Color(0xfff1e8),
    sheen: 1.0,
    sheenRoughness: 0.78,
    sheenColor: new THREE.Color(0x1a1e22),
    envMapIntensity: 1.0,
    fog: false,
    normalMap: baseNormal,
    normalScale: new THREE.Vector2(0.75, 0.75),
  });
  m.userData.u = u;
  m.userData.textures = [skinTex.normalMap, skinTex.detailMap, clothTex.normalMap, clothTex.detailMap];

  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
attribute float aSleeve;
attribute vec4 aArmCoord;
attribute vec4 aSkinZone;
attribute vec3 aBindPos;
attribute float aDorsal;
varying float vSleeve;
varying vec4 vArmCoord;
varying vec4 vSkinZone;
varying vec3 vBindPos;
varying float vDorsal;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vSleeve = aSleeve;
vArmCoord = aArmCoord;
vSkinZone = aSkinZone;
vBindPos = aBindPos;
vDorsal = aDorsal;`);

    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
uniform vec3 uSkin;
uniform vec3 uSleeve;
uniform vec3 uCuff;
uniform sampler2D uSkinNorm;
uniform sampler2D uSkinDetail;
uniform sampler2D uClothNorm;
uniform sampler2D uClothDetail;
uniform vec3 uKeyDirView;
uniform vec3 uKeyCol;
varying float vSleeve;
varying vec4 vArmCoord;
varying vec4 vSkinZone;
varying vec3 vBindPos;
varying float vDorsal;
float gArmAO;
float gSleeve;
float gCuff;
vec3 gSkinBase;

float hash31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float vnoise3(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash31(i + vec3(0,0,0)), hash31(i + vec3(1,0,0)), f.x),
        mix(hash31(i + vec3(0,1,0)), hash31(i + vec3(1,1,0)), f.x), f.y),
    mix(mix(hash31(i + vec3(0,0,1)), hash31(i + vec3(1,0,1)), f.x),
        mix(hash31(i + vec3(0,1,1)), hash31(i + vec3(1,1,1)), f.x), f.y), f.z);
}
vec3 armPerturb(vec3 pos, vec3 n, float h) {
  vec3 dpdx = dFdx(pos), dpdy = dFdy(pos);
  vec3 r1 = cross(dpdy, n), r2 = cross(n, dpdx);
  float det = dot(dpdx, r1);
  if (abs(det) < 1e-8) return n;
  vec3 surfGrad = sign(det) * (dFdx(h) * r1 + dFdy(h) * r2);
  return normalize(abs(det) * n - surfGrad);
}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
// Per-fragment crisp sleeve/cuff boundary from interpolated metric forearm coordinate
float along = vArmCoord.x;
gSleeve = smoothstep(0.0475, 0.051, along);
float gCuff = smoothstep(0.0475, 0.051, along) * (1.0 - smoothstep(0.070, 0.075, along));
float cuffWristAO = smoothstep(0.041, 0.048, along) * (1.0 - smoothstep(0.048, 0.051, along));

vec3 skinDet = texture2D(uSkinDetail, vNormalMapUv * 28.0).rgb;
vec3 clothDet = texture2D(uClothDetail, vNormalMapUv * 10.0).rgb;

// Seamless 3D bind-pose skin variation: subtle mottle, freckles, dorsal veins
float mottle3 = 0.6 * vnoise3(vBindPos * 42.0) + 0.4 * vnoise3(vBindPos * 105.0);
vec3 veinWarp = vec3(vnoise3(vBindPos * 32.0), vnoise3(vBindPos * 32.0 + 7.3), vnoise3(vBindPos * 32.0 + 19.1)) * 1.1;
float veinWave = vnoise3(vBindPos * vec3(58.0, 96.0, 74.0) + veinWarp);
float veinLine = smoothstep(0.055, 0.0, abs(veinWave - 0.5)) * vSkinZone.w;
float freckle = smoothstep(0.84, 0.94, vnoise3(vBindPos * 210.0)) * vSkinZone.w * 0.45;

vec3 skinCol = uSkin;
// Warm capillary variation & slight mottle
skinCol *= mix(vec3(0.93, 0.91, 0.90), vec3(1.06, 1.02, 0.98), skinDet.r * 0.6 + mottle3 * 0.4);
// Knuckle & joint ruddy warm flush
skinCol = mix(skinCol, skinCol * vec3(1.08, 0.80, 0.73), vSkinZone.x * 0.68);
// Fingertip & palm pad warm vascular tone, plus subtle paler dorsal nail keratin hint
float dorsalNail = clamp(vSkinZone.y * smoothstep(0.35, 0.78, vDorsal) * smoothstep(0.10, 0.135, -along), 0.0, 1.0);
skinCol = mix(skinCol, skinCol * vec3(1.10, 0.86, 0.80), vSkinZone.y * 0.46);
skinCol = mix(skinCol, vec3(0.84, 0.69, 0.63), dorsalNail * 0.36);
// Subcutaneous veins (cool muted blue-teal-violet tint) & faint freckles
skinCol = mix(skinCol, skinCol * vec3(0.70, 0.81, 0.88), veinLine * 0.34);
skinCol = mix(skinCol, skinCol * vec3(0.84, 0.72, 0.62), freckle);
// Warm deep-umber crevice shading in finger webs & palm creases
skinCol = mix(skinCol, skinCol * vec3(0.70, 0.54, 0.48), vSkinZone.z * 0.44);
gSkinBase = skinCol;

// Sleeve fabric color: deep tactical slate-charcoal weave, ribbed cuff, stitched seam
vec3 sleeveCol = mix(uSleeve, uCuff, gCuff * 0.88);
float ribVal = 0.5 + 0.5 * sin(vArmCoord.w * 44.0);
sleeveCol *= mix(1.0, mix(0.88, 1.12, ribVal), gCuff);
sleeveCol *= mix(0.78, 1.14, clothDet.r);
sleeveCol *= mix(0.93, 1.07, clothDet.g);
float seamDist = abs(abs(sin(vArmCoord.w)) - 0.02);
float seamBand = smoothstep(0.055, 0.015, seamDist) * step(0.075, along);
float stitchDash = smoothstep(0.25, 0.65, sin(along * 260.0));
sleeveCol = mix(sleeveCol, sleeveCol * 0.68, seamBand * 0.5);
sleeveCol = mix(sleeveCol, sleeveCol * 1.45 + vec3(0.025), seamBand * stitchDash * smoothstep(0.03, 0.01, seamDist) * 0.55);

// Cuff contact shadow on skin just below the sleeve lip + pore/crease AO
float skinAO = skinDet.g * (1.0 - vSkinZone.z * 0.32) * (1.0 - cuffWristAO * 0.30);
float clothAO = mix(0.72, 1.0, clothDet.r) * (1.0 - seamBand * 0.22);
gArmAO = mix(skinAO, clothAO, gSleeve);

diffuseColor.rgb *= mix(skinCol, sleeveCol, gSleeve);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
float dorsalNailR = clamp(vSkinZone.y * smoothstep(0.35, 0.78, vDorsal) * smoothstep(0.10, 0.135, -vArmCoord.x), 0.0, 1.0);
float skinRough = clamp(skinDet.b - vSkinZone.x * 0.14 - dorsalNailR * 0.18 + vSkinZone.z * 0.12, 0.24, 0.74);
float clothRough = clamp(clothDet.b + gCuff * 0.06, 0.72, 0.98);
roughnessFactor = mix(skinRough, clothRough, gSleeve);`)
      .replace('#include <normal_fragment_maps>', `vec3 geoN = normalize(normal);
#ifdef USE_NORMALMAP_TANGENTSPACE
  vec3 stockN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;
  stockN.xy *= normalScale * mix(0.85, 0.24, gSleeve);
  vec3 poreN = texture2D( uSkinNorm, vNormalMapUv * 28.0 ).xyz * 2.0 - 1.0;
  poreN.xy *= (0.95 + 0.42 * vSkinZone.x);
  vec3 weaveN = texture2D( uClothNorm, vNormalMapUv * 10.0 ).xyz * 2.0 - 1.0;
  weaveN.xy *= (0.85 + 0.20 * gCuff);
  vec3 detN = mix(poreN, weaveN, gSleeve);
  vec3 combN = normalize(vec3(stockN.xy + detN.xy, max(0.25, stockN.z)));
  normal = normalize(tbn * combN);
#endif
// Geometry-aligned bump for ribbed elasticated cuff, stitched sleeve seam, and cuff lip edge
float cuffRib = sin(vArmCoord.w * 44.0) * gCuff * 0.00105;
float cuffLip = smoothstep(0.0045, 0.0, abs(vArmCoord.x - 0.049)) * 0.0011;
float seamGroove = -smoothstep(0.04, 0.0, abs(abs(sin(vArmCoord.w)) - 0.02)) * step(0.075, vArmCoord.x) * 0.0004;
normal = armPerturb(-vViewPosition, normal, cuffRib + cuffLip + seamGroove);`)
      .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>
// Linear-space sheen: subtle warm epidermal fuzz on skin, muted dark tactical cloth sheen on sleeve
material.sheenColor = mix(vec3(0.026, 0.015, 0.011), vec3(0.042, 0.048, 0.054), gSleeve);
material.sheenRoughness = mix(0.68, 0.82, gSleeve);
material.specularF90 = mix(0.70, 0.18, gSleeve);
material.specularColor = mix(vec3(0.036, 0.031, 0.028), vec3(0.008), gSleeve);
material.specularColorBlended = material.specularColor;`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
// Subtle subsurface scatter on skin: warm blood-scatter across the light terminator + edge translucency
float sssMask = (1.0 - gSleeve);
float ndl = dot(geometryNormal, normalize(uKeyDirView));
float termScatter = smoothstep(-0.6, 0.22, ndl) * smoothstep(0.75, -0.15, ndl);
float edgeScatter = pow(1.0 - saturate(dot(geometryNormal, geometryViewDir)), 2.8) * smoothstep(-0.35, 0.7, ndl);
vec3 sssTint = vec3(0.48, 0.12, 0.055) * (termScatter * 0.56 + edgeScatter * 0.30);
reflectedLight.directDiffuse += gSkinBase * uKeyCol * sssTint * sssMask;
// Subtle warm ambient bounce in dark skin shadows so shadow side stays alive
reflectedLight.indirectDiffuse *= mix(vec3(1.0), vec3(1.05, 0.96, 0.93), sssMask * 0.55);`)
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>
reflectedLight.indirectDiffuse *= gArmAO;
reflectedLight.indirectSpecular *= computeSpecularOcclusion(saturate(dot(geometryNormal, geometryViewDir)), gArmAO, material.roughness);`);
  };
  m.customProgramCacheKey = () => 'hinge-arms-v7-pbr-sss';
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
      side.palmModel = palm.clone();
      side.acrossModel = across.clone().normalize();
      side.joints = {};
      for (const d of DIGITS) {
        const pts = [1, 2, 3].map((i) => new THREE.Vector3().setFromMatrixPosition(bind(bone(`${d}_0${i}_${s}`))));
        const leaf = skel.getBoneByName(`${d}_04_leaf_${s}`);
        pts.push(leaf ? new THREE.Vector3().setFromMatrixPosition(bind(leaf)) : pts[2].clone().addScaledVector(pts[2].clone().sub(pts[1]).normalize(), 0.02));
        side.joints[d] = pts;
      }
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
    mesh.castShadow = true;
    mesh.receiveShadow = true;
  }

  /**
   * Bind-pose sleeve mask and anatomical shading attributes (knuckles, fingertips, crease AO,
   * dorsal veins, cuff band, wrist shadow). Vertex positions are never modified.
   */
  paintSleeve() {
    const geo = this.mesh.geometry, pos = geo.attributes.position, nrm = geo.attributes.normal;
    const toModel = new THREE.Matrix4().copy(this.root.matrixWorld).invert().multiply(this.mesh.matrixWorld);
    const nrmMat = new THREE.Matrix3().getNormalMatrix(toModel);
    const count = pos.count;
    const sleeve = new Float32Array(count);
    const armCoord = new Float32Array(count * 4);
    const skinZone = new Float32Array(count * 4);
    const bindPos = new Float32Array(count * 3);
    const dorsalArr = new Float32Array(count);
    const ss = THREE.MathUtils.smoothstep;
    const gauss = (p, c, r) => {
      const dx = p.x - c.x, dy = p.y - c.y, dz = p.z - c.z;
      return Math.exp(-(dx * dx + dy * dy + dz * dz) / (r * r));
    };
    for (let i = 0; i < count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
      _v2.fromBufferAttribute(nrm, i).applyMatrix3(nrmMat).normalize();
      const sd = _v.x >= 0 ? this.sides.l : this.sides.r;
      const rel = _s.copy(_v).sub(sd.wristModel);
      const along = -rel.dot(sd.fingersModel);
      const dorsal = THREE.MathUtils.clamp(-_v2.dot(sd.palmModel), -1, 1);

      sleeve[i] = ss(along, SLEEVE_AT, SLEEVE_AT + SLEEVE_BLEND);
      const cuffBand = ss(along, SLEEVE_AT - 0.002, SLEEVE_AT + 0.003) * (1 - ss(along, SLEEVE_AT + 0.022, SLEEVE_AT + 0.029));
      const cuffShadow = ss(along, SLEEVE_AT - 0.016, SLEEVE_AT - 0.001) * (1 - ss(along, SLEEVE_AT + 0.001, SLEEVE_AT + 0.007));
      const armAngle = Math.atan2(rel.dot(sd.palmModel), rel.dot(sd.acrossModel));

      const j = sd.joints;
      const dorsalW = ss(dorsal, -0.15, 0.55);
      const palmarW = ss(-dorsal, -0.1, 0.5);

      let knuckle = 0;
      for (const d of ['index', 'middle', 'ring', 'pinky']) {
        knuckle = Math.max(knuckle, gauss(_v, j[d][0], 0.016) * 1.0);
        knuckle = Math.max(knuckle, gauss(_v, j[d][1], 0.0115) * 0.78);
        knuckle = Math.max(knuckle, gauss(_v, j[d][2], 0.0095) * 0.48);
      }
      knuckle = Math.max(knuckle, gauss(_v, j.thumb[1], 0.013) * 0.65);
      knuckle *= dorsalW;

      let tipPad = 0;
      for (const d of DIGITS) tipPad = Math.max(tipPad, gauss(_v, j[d][3], 0.014));
      // Thenar (thumb heel) and hypothenar (outer palm heel) flush on palm side
      const palmHeel = Math.max(gauss(_v, j.thumb[0], 0.026), gauss(_v, j.pinky[0].clone().lerp(sd.wristModel, 0.45), 0.024));
      tipPad = Math.max(tipPad, palmHeel * palmarW * 0.75);

      // Crease AO: finger webs between MCPs, flexor creases, palm hollow, wrist crease
      let webAO = 0;
      const webPairs = [['index', 'middle'], ['middle', 'ring'], ['ring', 'pinky']];
      for (const [a, b] of webPairs) {
        const mid = _up.copy(j[a][0]).lerp(j[b][0], 0.5).addScaledVector(sd.fingersModel, 0.008);
        webAO = Math.max(webAO, gauss(_v, mid, 0.013));
      }
      let flexCrease = 0;
      for (const d of DIGITS) flexCrease = Math.max(flexCrease, gauss(_v, j[d][1], 0.010), gauss(_v, j[d][2], 0.0085));
      flexCrease *= palmarW * 0.85;
      const palmMid = _up.copy(j.middle[0]).lerp(sd.wristModel, 0.55);
      const palmHollow = gauss(_v, palmMid, 0.028) * palmarW * 0.65;
      const wristCrease = Math.exp(-(along * along) / (0.012 * 0.012)) * palmarW * 0.55;
      const creaseAO = THREE.MathUtils.clamp(Math.max(webAO * 0.85, flexCrease, palmHollow, wristCrease), 0, 1);

      // Dorsal hand & wrist veins/tendons mask (strongest on back of hand and inner wrist)
      const handBack = ss(along, -0.095, -0.045) * (1 - ss(along, 0.015, 0.048));
      const wristInner = ss(along, -0.02, 0.005) * (1 - ss(along, 0.035, 0.048)) * ss(-dorsal, -0.2, 0.6);
      const dorsalVein = THREE.MathUtils.clamp(handBack * ss(dorsal, 0.05, 0.6) + wristInner * 0.75, 0, 1);

      const i4 = i * 4, i3 = i * 3;
      armCoord[i4] = along;
      armCoord[i4 + 1] = cuffBand;
      armCoord[i4 + 2] = cuffShadow;
      armCoord[i4 + 3] = armAngle;

      skinZone[i4] = knuckle;
      skinZone[i4 + 1] = tipPad;
      skinZone[i4 + 2] = creaseAO;
      skinZone[i4 + 3] = dorsalVein;

      bindPos[i3] = _v.x;
      bindPos[i3 + 1] = _v.y;
      bindPos[i3 + 2] = _v.z;
      dorsalArr[i] = dorsal;
    }
    geo.setAttribute('aSleeve', new THREE.BufferAttribute(sleeve, 1));
    geo.setAttribute('aArmCoord', new THREE.BufferAttribute(armCoord, 4));
    geo.setAttribute('aSkinZone', new THREE.BufferAttribute(skinZone, 4));
    geo.setAttribute('aBindPos', new THREE.BufferAttribute(bindPos, 3));
    geo.setAttribute('aDorsal', new THREE.BufferAttribute(dorsalArr, 1));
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
