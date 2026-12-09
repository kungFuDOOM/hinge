import * as THREE from 'three';

/*
 * Arms v7 material: a tactical glove and a field-shirt sleeve, all procedural (no image textures
 * beyond the stock CC0 normal map, which stays on the glove at low strength for the knuckle and
 * tendon forms).
 *
 * Per-vertex masks are painted from the bind pose by RigArms.paintMasks():
 *   aHand  bind position in that side's hand frame, metres: x across (thumb side +), y wrist ->
 *          knuckles, z out of the back of the hand. -y is "up the forearm".
 *   aMask  x signed distance to the palm / back seam (+ back), y fingertip bone weight,
 *          z proximal-phalanx weight
 *
 * Regions, by position along the arm (along = -aHand.y):
 *   glove    synthetic leather back (fine pebble grain), suede palm + fingertip panels joined by
 *            stitched seams, moulded rubber knuckle guard and finger pads on the back
 *   gauntlet hook-and-loop strap with a stitched border, 0..uSleeveAt
 *   sleeve   twill weave, loose bunched folds near the cuff (real displacement + matching bump),
 *            a rolled hem that shades the glove beneath it, fabric sheen
 * Heights are in metres and turned into normals with derivative bump mapping (Mikkelsen's
 * surface-gradient method, unnormalised so the slopes are true to scale). Every pattern fades out
 * as its frequency approaches the pixel footprint, so nothing shimmers in motion.
 */
const GLSL_COMMON = /* glsl */ `
varying vec3 vHand; varying vec3 vMask; varying float vSleeve;
uniform float uSleeveAt;
float vmHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float vmNoise(vec3 x) {
  vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(vmHash(i), vmHash(i + vec3(1, 0, 0)), f.x), mix(vmHash(i + vec3(0, 1, 0)), vmHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(vmHash(i + vec3(0, 0, 1)), vmHash(i + vec3(1, 0, 1)), f.x), mix(vmHash(i + vec3(0, 1, 1)), vmHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
/* sleeve bunching: 0..1, strongest just above the cuff, gone by ~30 cm up the forearm */
float vmFold(vec3 h) {
  float along = -h.y - uSleeveAt;
  float ang = atan(h.x, h.z);
  float env = smoothstep(0.0, 0.025, along) * (1.0 - smoothstep(0.12, 0.3, along));
  float wob = 0.012 * sin(ang * 2.0 + 1.3) + 0.008 * sin(ang * 3.0 - along * 30.0) + 0.01 * (vmNoise(h * 30.0) - 0.5);
  float f = 0.5 + 0.5 * sin((along + wob) * 6.2831853 / 0.034);
  return env * f * f;
}
`;

export function gloveMaterial(normalMap) {
  const u = {
    uSleeveAt: { value: 0.062 },
    uKnuckle: { value: 0.09 },
    uHandW: { value: 0.04 },
    uGlove: { value: new THREE.Color(0x372e24) }, // coyote brown synthetic leather
    uSuede: { value: new THREE.Color(0x4f4436) }, // palm / fingertip suede
    uRubber: { value: new THREE.Color(0x1f1f1e) }, // knuckle guard TPR
    uStrap: { value: new THREE.Color(0x2c2a26) }, // hook-and-loop strap
    uSleeve: { value: new THREE.Color(0x3b4034) }, // ranger-green twill
    uSheen: { value: new THREE.Color(0x5d6455) },
  };
  const m = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, roughness: 0.7, metalness: 0, fog: false,
    sheen: 1, sheenRoughness: 0.55, sheenColor: 0xffffff,
    specularIntensity: 0.6,
    normalMap: normalMap || null,
    normalScale: new THREE.Vector2(normalMap ? 0.3 : 1, normalMap ? 0.3 : 1),
  });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\nattribute vec3 aHand; attribute vec3 aMask; attribute float aSleeve;\n${GLSL_COMMON}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vHand = aHand; vMask = aMask; vSleeve = aSleeve;
// cloth stands off the skin and bunches near the cuff; the glove adds a millimetre
transformed += normal * (aSleeve * (0.0032 + 0.0042 * vmFold(aHand)) + (1.0 - aSleeve) * 0.0007);`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
${GLSL_COMMON}
uniform float uKnuckle, uHandW;
uniform vec3 uGlove, uSuede, uRubber, uStrap, uSleeve, uSheen;
float vmRough, vmH; vec3 vmSheen;
/* fade a pattern of f cycles per metre as it nears the pixel footprint w (metres per pixel) */
float vmAA(float f, float w) { return clamp(1.0 - (w * f - 0.2) / 0.3, 0.0, 1.0); }
float vmLine(float m) { float d = abs(m - 0.5) / max(fwidth(m), 1e-4); return 1.0 - smoothstep(0.6, 1.8, d); }
vec3 vmBump(vec3 sp, vec3 sn, float H, float fd) {
  vec3 sx = dFdx(sp), sy = dFdy(sp);
  vec3 r1 = cross(sy, sn), r2 = cross(sn, sx);
  float det = dot(sx, r1) * fd;
  vec3 g = sign(det) * (dFdx(H) * r1 + dFdy(H) * r2);
  return normalize(abs(det) * sn - g);
}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
{
  vec3 h = vHand;
  float along = -h.y, sl = vSleeve;
  float w = max(length(fwidth(h)), 1e-5);
  float palm = smoothstep(0.0015, -0.0015, vMask.x), tipW = smoothstep(0.5, 0.7, vMask.y);
  float onHand = 1.0 - smoothstep(-0.012, 0.004, along);
  // panels
  float suede = max(palm, tipW) * onHand;
  float back = (1.0 - palm) * (1.0 - tipW) * onHand;
  float kRow = smoothstep(uKnuckle - 0.026, uKnuckle - 0.018, h.y) * (1.0 - smoothstep(uKnuckle + 0.004, uKnuckle + 0.01, h.y));
  float kSide = 1.0 - smoothstep(uHandW - 0.006, uHandW + 0.002, abs(h.x - 0.004));
  float rubber = back * max(kRow * kSide, smoothstep(0.6, 0.8, vMask.z) * (1.0 - smoothstep(0.15, 0.3, vMask.y)));
  float gaunt = smoothstep(-0.006, 0.004, along) * (1.0 - sl);
  float strap = gaunt * smoothstep(0.014, 0.017, along) * (1.0 - smoothstep(0.043, 0.046, along));
  // glove body: synthetic leather with a pebble grain and a little tonal variation
  float lo = vmNoise(h * 60.0);
  vec3 col = uGlove * (0.86 + 0.28 * lo);
  float rough = 0.5 + 0.16 * vmNoise(h * 140.0);
  float H = (vmNoise(h * 1500.0) * 0.6 + vmNoise(h * 3100.0) * 0.4) * 0.00006 * vmAA(3100.0, w);
  // suede palm and fingertips: lighter, matte, fine nap
  col = mix(col, uSuede * (0.9 + 0.2 * vmNoise(h * 220.0)), suede);
  rough = mix(rough, 0.88 + 0.08 * vmNoise(h * 400.0), suede);
  H = mix(H, vmNoise(h * 2600.0) * 0.00004 * vmAA(2600.0, w), suede);
  // moulded knuckle guard and finger pads: raised, ribbed, satin
  float rib = 0.5 + 0.5 * sin(h.y * 6.2831853 / 0.0045);
  col = mix(col, uRubber * (0.9 + 0.2 * lo), rubber);
  rough = mix(rough, 0.4 + 0.1 * rib, rubber);
  H += rubber * (0.0007 + 0.00012 * rib * vmAA(220.0, w));
  // gauntlet + strap (hook-and-loop: fuzzy, very rough, stitched border)
  col = mix(col, uStrap * (0.85 + 0.3 * vmNoise(h * 900.0)), strap);
  rough = mix(rough, 0.97, strap);
  H += strap * (0.0006 + vmNoise(h * 2000.0) * 0.00008 * vmAA(2000.0, w));
  // stitched seams on every panel border
  float seam = max(max(vmLine(suede), vmLine(rubber)), vmLine(strap)) * (1.0 - sl);
  float stitch = step(0.45, fract((h.x * 0.7 + h.y + h.z * 0.5) / 0.0032));
  col *= 1.0 - seam * 0.35;
  col = mix(col, uSuede * 1.2, seam * stitch * 0.35 * vmAA(310.0, w));
  H -= seam * 0.00025;
  // sleeve: twill weave + bunched folds + rolled hem
  float sa = along - uSleeveAt;
  float ang = atan(h.x, h.z);
  float uu = ang * 0.042, vv = along;
  float tw = 0.5 + 0.5 * sin((uu + vv * 0.6) * 6.2831853 / 0.0019);
  float cross_ = 0.5 + 0.5 * sin((uu * 0.6 - vv) * 6.2831853 / 0.0019);
  float weave = (tw * 0.7 + tw * cross_ * 0.3) * vmAA(530.0, w);
  float fold = vmFold(h);
  float hem = smoothstep(0.0, 0.003, sa) * (1.0 - smoothstep(0.009, 0.013, sa));
  vec3 scol = uSleeve * (0.82 + 0.25 * vmNoise(h * 18.0) + 0.06 * weave) * (1.0 - 0.18 * (1.0 - fold) * smoothstep(0.0, 0.02, sa) * smoothstep(0.3, 0.1, sa));
  scol *= 1.0 + 0.12 * hem;
  float sH = weave * 0.00007 + fold * 0.0042 + 0.0035 * sin(clamp(sa / 0.012, 0.0, 1.0) * 3.14159) * hem + vmNoise(h * 9.0) * 0.002;
  col = mix(col, scol, sl);
  rough = mix(rough, 0.86 + 0.08 * (1.0 - weave), sl);
  H = mix(H, sH, sl);
  // contact shadow under the hem, cavity between the knuckle pads
  col *= 1.0 - 0.45 * (1.0 - sl) * smoothstep(-0.016, 0.0, sa);
  vmRough = rough; vmH = H;
  vmSheen = uSheen * sl + uSuede * 0.35 * suede;
  diffuseColor.rgb = col;
}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = vmRough;`)
      .replace('#include <normal_fragment_maps>', `vec3 geoN = normalize(normal);
#include <normal_fragment_maps>
normal = normalize(mix(normal, geoN, vSleeve));
normal = vmBump(-vViewPosition, normal, vmH, faceDirection);`)
      .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>
material.sheenColor = vmSheen;
material.specularColor *= mix(1.0, 0.45, vSleeve);`);
  };
  // the forearm keeps the stock normal map; the v8 hands do not, and that changes the shader
  m.customProgramCacheKey = () => `hinge-arms-v7-glove-${normalMap ? 'nrm' : 'flat'}`;
  return m;
}
