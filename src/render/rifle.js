import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { detailNormal, vnoise } from './textures.js';

/*
 * Viewmodel rifle v4: the "Sexton" carbine, an original design built by tools/build-rifle-v4.py
 * (public/models/rifle.glb + rifle-ao.jpg). Nodes: Body (static), Mag (origin at the magwell top),
 * Charge, BoltRelease, Trigger, Lens and the empties Muzzle / Sight / Eject / MagAt.
 *
 * Materials are made here (PBR, no image textures beyond the bake):
 *   bake (uv0)  R ambient occlusion -> aoMap, G edge-wear mask, B cavity
 *   Metal       graphite cerakote: orange-peel detail normal, edges wear through to bare alloy
 *   Steel       parkerised barrel / muzzle / pins: brushed detail normal, higher metalness
 *   Optic       hard-anodised housing with a clearcoat
 *   Polymer / MagPoly / Grip   glass-filled polymer; the grip has a deep stipple normal
 *   Rubber      butt pad and optic buttons
 *   Bronze / Brass             accents and the top round in the magazine
 *   Accent      emissive inlay, tinted with the timeline colour by the Viewmodel
 *   Glass       tinted reflex window
 * A shared onBeforeCompile hook reads the wear / cavity channels and a tiling smudge noise to
 * break up roughness, so no two panels catch light the same way.
 */

const peel = () => detailNormal(256, (u, v) => 0.6 * vnoise(u, v, 24) + 0.3 * vnoise(u, v, 48) + 0.1 * vnoise(u, v, 96), 1.2);
const brushed = () => detailNormal(256, (u, v) => 0.7 * vnoise(u * 0.02 + v, v, 128) + 0.3 * vnoise(u, v, 16), 1.0);
const grain = () => detailNormal(256, (u, v) => 0.5 * vnoise(u, v, 64) + 0.5 * vnoise(u, v, 128), 0.9);
/** Stipple: a jittered grid of round pyramids (hex-ish), 12 x 12 per tile. */
const stipple = () => detailNormal(256, (u, v) => {
  const n = 14, x = u * n, y = v * n + (Math.floor(u * n) % 2) * 0.5;
  const fx = x - Math.floor(x) - 0.5, fy = y - Math.floor(y) - 0.5;
  return Math.max(0, 1 - Math.hypot(fx, fy) * 2.4) ** 0.8 + 0.15 * vnoise(u, v, 32);
}, 3.0);
/** Smudge / roughness breakup (R) in one small tiling data texture. */
function smudge() {
  const s = 128, d = new Uint8Array(s * s * 4);
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    const u = x / s, v = y / s, k = (y * s + x) * 4;
    const n = 0.55 * vnoise(u, v, 4) + 0.3 * vnoise(u, v, 9) + 0.15 * vnoise(u, v, 23);
    d[k] = d[k + 1] = d[k + 2] = n * 255; d[k + 3] = 255;
  }
  const t = new THREE.DataTexture(d, s, s);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true; t.needsUpdate = true;
  return t;
}

export async function loadRifleAssets(baseUrl) {
  const [gltf, bake] = await Promise.all([
    new GLTFLoader().loadAsync(`${baseUrl}rifle.glb`),
    new THREE.TextureLoader().loadAsync(`${baseUrl}rifle-ao.jpg`),
  ]);
  bake.flipY = false; bake.colorSpace = THREE.NoColorSpace; bake.anisotropy = 8;
  return { gltf, bake };
}

function rifleMaterials(bake) {
  const sm = smudge();
  const tex = { peel: peel(), brushed: brushed(), grain: grain(), stipple: stipple() };
  /**
   * wear: [colour, metalness, roughness] that exposed edges move toward; amt scales the mask.
   * rough: roughness swing from the smudge noise.
   */
  const make = (name, opts, { detail, rep = 40, nscale = 0.35, wear = null, amt = 0, rough = 0.12, cav = 0.5 } = {}) => {
    const m = new THREE.MeshPhysicalMaterial({ aoMap: bake, aoMapIntensity: 1, fog: false, ...opts });
    if (detail) { const t = tex[detail].clone(); t.needsUpdate = true; t.repeat.set(rep, rep); m.normalMap = t; m.normalScale = new THREE.Vector2(nscale, nscale); }
    const U = { uBake: { value: bake }, uSmudge: { value: sm }, uWearCol: { value: new THREE.Color(wear ? wear[0] : 0x000000) },
      uWear: { value: new THREE.Vector3(amt, wear ? wear[1] : 0, wear ? wear[2] : 0) }, uRough: { value: rough }, uCav: { value: cav } };
    m.userData.u = U;
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
uniform sampler2D uBake; uniform sampler2D uSmudge; uniform vec3 uWearCol; uniform vec3 uWear; uniform float uRough; uniform float uCav;
float gWear; float gSm;`)
        .replace('#include <map_fragment>', `#include <map_fragment>
vec3 bk = texture2D(uBake, vAoMapUv).rgb;
gSm = texture2D(uSmudge, vAoMapUv * 6.0).r;
gWear = smoothstep(0.25, 0.75, bk.g * (0.55 + 0.9 * gSm)) * uWear.x;
diffuseColor.rgb *= mix(1.0, clamp(bk.b * 2.0, 0.55, 1.25), uCav);
diffuseColor.rgb = mix(diffuseColor.rgb, uWearCol, gWear);`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = clamp(roughnessFactor + (gSm - 0.5) * uRough * 2.0, 0.05, 1.0);
roughnessFactor = mix(roughnessFactor, uWear.z, gWear);`)
        .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
metalnessFactor = mix(metalnessFactor, uWear.y, gWear);`);
    };
    m.customProgramCacheKey = () => `hinge-rifle-${name}`;
    m.name = name;
    return m;
  };
  return {
    Metal: make('Metal', { color: 0x2e3033, metalness: 0.25, roughness: 0.5, specularIntensity: 0.7 },
      { detail: 'peel', rep: 30, nscale: 0.25, wear: [0x8d8c88, 1, 0.3], amt: 0.55 }),
    Steel: make('Steel', { color: 0x252628, metalness: 0.8, roughness: 0.4 }, { detail: 'brushed', rep: 24, nscale: 0.3, wear: [0x9a9894, 1, 0.22], amt: 0.7 }),
    Optic: make('Optic', { color: 0x1d1e21, metalness: 0.5, roughness: 0.38, clearcoat: 0.35, clearcoatRoughness: 0.3 },
      { detail: 'peel', rep: 50, nscale: 0.15, wear: [0x77777a, 1, 0.3], amt: 0.6 }),
    Polymer: make('Polymer', { color: 0x2b2a27, metalness: 0, roughness: 0.62, sheen: 0.2, sheenColor: new THREE.Color(0x4a4840) },
      { detail: 'grain', rep: 40, nscale: 0.3, wear: [0x4a4842, 0, 0.45], amt: 0.5 }),
    MagPoly: make('MagPoly', { color: 0x34322d, metalness: 0, roughness: 0.6, sheen: 0.2, sheenColor: new THREE.Color(0x504c44) },
      { detail: 'grain', rep: 40, nscale: 0.3, wear: [0x5a564e, 0, 0.42], amt: 0.6 }),
    Grip: make('Grip', { color: 0x2a2926, metalness: 0, roughness: 0.78 }, { detail: 'stipple', rep: 34, nscale: 0.9, wear: [0x45433e, 0, 0.6], amt: 0.4 }),
    Rubber: make('Rubber', { color: 0x161616, metalness: 0, roughness: 0.9 }, { detail: 'grain', rep: 60, nscale: 0.5, rough: 0.05 }),
    Bronze: make('Bronze', { color: 0xa0703a, metalness: 1, roughness: 0.34 }, { detail: 'brushed', rep: 30, nscale: 0.2, wear: [0xd8a868, 1, 0.2], amt: 0.8 }),
    Brass: make('Brass', { color: 0xc89a4a, metalness: 1, roughness: 0.25 }, { rough: 0.05, cav: 0 }),
    Accent: new THREE.MeshBasicMaterial({ color: 0xffb040, fog: false }),
    Glass: new THREE.MeshPhysicalMaterial({ color: 0x9fd8e0, metalness: 0, roughness: 0.05, transparent: true, opacity: 0.16, depthWrite: false, fog: false, specularIntensity: 1 }),
  };
}

/** Parse the loaded glb into named parts with PBR materials. Throws if a part is missing. */
export function buildRifle({ gltf, bake }) {
  const M = rifleMaterials(bake);
  const parts = {}, points = {};
  gltf.scene.traverse((o) => {
    if (o.isMesh) {
      const mat = M[o.material.name];
      if (!mat) throw new Error(`rifle: unknown material ${o.material.name}`);
      o.material.dispose();
      o.material = mat;
      o.castShadow = o.receiveShadow = false;
    }
  });
  for (const n of ['Body', 'Mag', 'Charge', 'BoltRelease', 'Trigger', 'Lens']) {
    const o = gltf.scene.getObjectByName(n);
    if (!o) throw new Error(`rifle: missing ${n}`);
    parts[n] = o;
  }
  for (const n of ['Muzzle', 'Sight', 'Eject', 'MagAt']) {
    const o = gltf.scene.getObjectByName(n);
    if (!o) throw new Error(`rifle: missing ${n}`);
    points[n] = o.position.clone();
  }
  return { parts, points, materials: M };
}
