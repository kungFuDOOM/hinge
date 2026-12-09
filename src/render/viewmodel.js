import * as THREE from 'three';
import { Builder, rbox, cyl, sphere, torus } from './builder.js';
import { armMaterials, handFrame, buildHand, buildForearm } from './arms.js';
import { RigArms, loadArmsAssets, frame, ARM_SCALE } from './rigArms.js';
import { loadRifleAssets, buildRifle } from './rifle.js';
import { damp, rand, clamp, lerp } from '../core/utils.js';
import { RELOAD } from '../entities/player.js';

/*
 * Ported from BVS src/render/viewmodel.js: separate scene + 55 deg camera drawn after a depth
 * clear, look sway, figure-eight walk bob, idle breathing, sprint pose (in 10 / out 19), fire
 * kick (+0.75, decay 13), land dip + slide tilt, the code-only procedural reload (mag out,
 * hand dips for a fresh mag, charging-handle snap) with the falling spent mag, the arms that
 * always leave by the bottom edge, and muzzleWorld().
 *
 * Arms: the stock Quaternius CC0 arms (src/render/rigArms.js) are loaded by loadArms() and
 * driven every frame by driveRig(). v7: subdivided mesh in a procedural tactical glove and twill
 * sleeve, both arms at the same scale, wrist bend clamped so the forearm stays continuous with
 * the hand. The support hand wraps the handguard (every finger curled round it). Lighting
 * matches the scene: updateLighting() turns the world sun into a view-space key that casts
 * shadows across gun and hands and dims when the player stands in a wall's shadow; the sky
 * light follows the world hemisphere. Motion: spring look sway with roll into the turn, eased
 * figure-eight walk bob with roll, strafe lean, idle breathing, and spring recoil (back, up,
 * random yaw / roll, a slight overshoot on return, tighter in ADS). RIG_POSE holds the hip placement, viewmodel FOV, both grips and the reload key poses;
 * the support hand blends between key poses (reach, pull, fetch, insert, seat, charge) during
 * a reload and carries the fresh mag rigidly. Every motion above (sway, bob, recoil, ADS,
 * sprint, dip, slide, Hinge kick) applies to them. The viewmodel scene has its own
 * timeline-aware light rig (LOOK: THEN warm gold key, NOW cold teal key + rim). If the model
 * fails to load, the procedural arms below stay visible.
 *
 * HINGE changes: placeholder gun materials, no overcharge aura, and human pilot arms
 * (src/render/arms.js: tactical gloves with knuckle padding and seams, olive flight-suit
 * sleeves) gripping the handguard and pistol grip. Added: the Hinge, a bronze cuff on the left (support) wrist with a woven
 * light strip in the timeline colour; hingeKick() (+0.4, decay 18, strip flash) on every
 * shift, and denyJolt() (sideways shudder, strip goes red) on a refused shift.
 * The viewmodel is identical in both timelines: it is the player's constant across the seam.
 */
const HIP = new THREE.Vector3(0.18, -0.147, -0.67);
const HIP_ROT = [0, 0.055, 0];
const _hip = new THREE.Vector3();
const SIGHT = new THREE.Vector3(0, -0.113, -0.34);
const MAG_AT = new THREE.Vector3(0, -0.09, -0.075);
const AT_MAG = new THREE.Vector3(0.01, -0.12, 0.17);
const BELOW = new THREE.Vector3(-0.1, -0.36, 0.22);
const AT_CHARGE = new THREE.Vector3(-0.02, 0.085, 0.33);
const SUPPORT_WRIST = new THREE.Vector3(-0.058, -0.057, -0.215);
const TRIGGER_WRIST = new THREE.Vector3(0.05, -0.068, 0.182);
const SUPPORT_ELBOW = new THREE.Vector3(-0.2, -0.8, 0.56).normalize();
const TRIGGER_ELBOW = new THREE.Vector3(0.16, -0.85, 0.5).normalize();
const FORWARD = new THREE.Vector3(0, 0, 1);
const REST = new THREE.Vector3();
const _undo = new THREE.Quaternion();
export const STRIP = { then: new THREE.Color(1.0, 0.72, 0.22), now: new THREE.Color(0.25, 0.9, 0.82), deny: new THREE.Color(1.0, 0.12, 0.08) };

const _hm = new THREE.Matrix4(), _fm = new THREE.Matrix4(), _fs = new THREE.Matrix4(), _dir = new THREE.Vector3(), _sh = new THREE.Vector3();
const _mt = new THREE.Matrix4(), _ms = new THREE.Vector3(), _eul = new THREE.Euler();

/* Viewmodel light rig per timeline: key (upper left, front), fill (low right), rim (behind right). */
export const LOOK = {
  then: { sky: 0xe6d0a6, ground: 0x4e3622, hemi: 0.5, key: 0xffc885, keyI: 2.2, fill: 0x9c8a74, fillI: 0.45, rim: 0xffe0b0, rimI: 1.0, env: 0.4 },
  now: { sky: 0x6c9799, ground: 0x182120, hemi: 0.45, key: 0xc4e8e4, keyI: 1.4, fill: 0x4f8186, fillI: 0.5, rim: 0x4fe0d0, rimI: 1.5, env: 0.35 },
};

const DIG = ['index', 'middle', 'ring', 'pinky', 'thumb'];
function makePose() {
  const pose = {};
  for (const d of DIG) pose[d] = [[0, 0], [0, 0], [0, 0]];
  return { wrist: [0, 0, 0], fingers: [0, 0, 0], palm: [0, 0, 0], elbow: [0, 0, 0], pose };
}
/** dst = lerp(a, b, t) for hand key poses (vectors lerp; frame() re-orthonormalises). */
function lerpPose(dst, a, b, t) {
  for (const k of ['wrist', 'fingers', 'palm', 'elbow']) for (let i = 0; i < 3; i++) dst[k][i] = a[k][i] + (b[k][i] - a[k][i]) * t;
  for (const d of DIG) for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) {
    const x = a.pose[d][i]?.[j] || 0, y = b.pose[d][i]?.[j] || 0;
    dst.pose[d][i][j] = x + (y - x) * t;
  }
  return dst;
}
/*
 * Skinned-arm rig (gun space unless noted). hip / hipRot / fov: hip-fire placement of the gun
 * and the viewmodel camera FOV while the skinned arms are loaded. Hand key poses: wrist,
 * fingers (wrist -> knuckles) and palm (direction the palm faces) place the hand (see
 * rigArms.frame); elbow (camera space) is the direction from the wrist to the elbow; pose holds
 * [curl, splay] in radians for the three bones of each digit. shoulder: camera space.
 * support: C-clamp on the left of the cedar handguard, back of the hand toward the camera,
 * index along the side, the other fingers wrapping under, thumb over the top.
 */
const OPEN = { index: [[0.15, 0.1], [0.1], [0.05]], middle: [[0.15], [0.1], [0.05]], ring: [[0.2, -0.05], [0.15], [0.05]], pinky: [[0.25, -0.12], [0.2], [0.1]], thumb: [[0.1, 0.5], [0.1], [0.05]] };
export const RIG_POSE = {
  hingeRoll: Math.PI,
  // hip placement: low right, canted in, muzzle on the crosshair; the stock is folded along the
  // right side so nothing slabs across the frame. armScale: both arms, one scale.
  hip: [0.18, -0.098, -0.5], hipRot: [0.07, 0.15, 0.12], fov: 56, armScale: [1, 1],
  // trigger grip keeps the fingertip solve (index near the trigger blade). Support fingers
  // curl onto the handguard. Wrist bend is clamped in rigArms so the forearm stays straight.
  support: {
    // v7: palm under the handguard just ahead of the receiver, metacarpals crossing it at ~55
    // degrees so the fingers wrap up the far side (every finger curled, index included) and the
    // thumb runs along the near side; the forearm drops out of frame bottom-left
    wrist: [-0.05, -0.074, -0.175], fingers: [0.82, 0.3, -0.5], palm: [-0.35, 0.93, 0], shoulder: [-0.24, -0.42, 0.05], elbow: [-0.7, -0.5, 0.5],
    pose: {
      index: [[0.95, 0.05], [1.0, 0], [0.55, 0]], middle: [[1.05, -0.01], [1.1, 0], [0.55, 0]], ring: [[1.1, -0.06], [1.1, 0], [0.55, 0]],
      pinky: [[1.12, -0.12], [1.05, 0], [0.5, 0]], thumb: [[0.45, -0.1], [-0.05, -0.1], [0, 0]],
    },
  },
  trigger: {
    wrist: [0.056, -0.134, 0.186], fingers: [-0.147, 0.083, -0.726], palm: [-0.935, 0.394, 0.05], shoulder: [0.26, -0.42, 0.3], elbow: [0.35, -0.42, 0.84],
    pose: {
      index: [[0.175, 0.159], [0.517, 0], [0.594, 0]], middle: [[0.885, -0.041], [1.125, 0], [0.515, 0]], ring: [[0.839, -0.01], [1.258, 0], [0.578, 0]],
      pinky: [[0.8, -0.009], [1.173, 0], [0.82, 0]], thumb: [[0.786, 0.072], [-0.2, 0.1], [-0.2, 0]],
    },
  },
  reload: {
    // hand closed round the seated mag (contact-solved); every mag-carrying key below is this
    // grip moved rigidly (see magKey), so the mag never slides in the fingers
    pull: {
      wrist: [-0.038, -0.201, 0.003], fingers: [0.101, -0.037, -1.063], palm: [0.956, -0.019, 0.203], elbow: [-0.45, -0.72, 0.53],
      pose: { index: [[1.358, 0.003], [1.284, 0], [0.587, 0]], middle: [[1.028, 0], [1.556, 0], [0.627, 0]], ring: [[0.925, -0.044], [1.509, 0], [0.723, 0]], pinky: [[1.045, -0.069], [1.533, 0], [0.742, 0]], thumb: [[0.042, 0.278], [-0.2, 0.3], [-0.2, 0]] },
    },
    // open hand just in front of the mag, about to close
    reach: { wrist: [-0.06, -0.19, 0.02], fingers: [0.15, -0.1, -1.0], palm: [0.95, 0.1, 0.25], elbow: [-0.45, -0.72, 0.53], pose: OPEN },
    // flat hand under the floorplate for the palm tap
    tap: { wrist: [-0.022, -0.272, -0.005], fingers: [0.25, 0.12, -1.0], palm: [0.05, 1, 0.1], elbow: [-0.35, -0.8, 0.5], pose: OPEN },
    // empty reload: heel of the hand slaps the bolt release on the left of the lower
    bolt: {
      wrist: [-0.07, -0.085, 0.03], fingers: [0.1, 0.75, -0.65], palm: [1, -0.05, 0.1], elbow: [-0.45, -0.75, 0.48],
      pose: { index: [[0.15, 0.05], [0.15], [0.1]], middle: [[0.2], [0.2], [0.1]], ring: [[0.3, -0.05], [0.3], [0.15]], pinky: [[0.4, -0.1], [0.35], [0.2]], thumb: [[0.2, 0.4], [0.1], [0.05]] },
    },
  },
};

/* ---------------------------------------------------------------- keyframed reload
 * Each reload is a list of keys [time (fraction of RELOAD.in/out-relative phase), pose, ease].
 * ease names the curve INTO that key: 'out' (decelerate), 'in' (accelerate), 'io', 'back'
 * (overshoot then settle), 'snap' (fast attack with a small overshoot). Mag-carrying poses are
 * the 'pull' grip moved rigidly about the mag (magKey). Gun channels (tilt toward the camera,
 * impact springs) are keyed the same way in reloadGun().
 */
const EASE = {
  lin: (t) => t,
  out: (t) => 1 - (1 - t) ** 3,
  in: (t) => t * t * t,
  io: (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  back: (t) => { const c = 1.9, u = t - 1; return 1 + (c + 1) * u * u * u + c * u * u; },
  snap: (t) => { const c = 1.2, u = t - 1; return t < 1 ? 1 + (c + 1) * u * u * u + c * u * u : 1; },
};


const ramp = (v, a, b) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/**
 * Damped spring on three channels (semi-implicit Euler, sub-stepped at 240 Hz so a 50 ms hitch
 * stays stable). k = stiffness (1/s^2), z = damping ratio (< 1 overshoots a little).
 */
class Spring3 {
  constructor(k, z) { this.x = new THREE.Vector3(); this.v = new THREE.Vector3(); this.k = k; this.c = 2 * z * Math.sqrt(k); }
  step(dt, tx = 0, ty = 0, tz = 0) {
    const n = Math.max(1, Math.ceil(dt * 240)), h = dt / n, x = this.x, v = this.v;
    for (let i = 0; i < n; i++) {
      v.x += (this.k * (tx - x.x) - this.c * v.x) * h; v.y += (this.k * (ty - x.y) - this.c * v.y) * h; v.z += (this.k * (tz - x.z) - this.c * v.z) * h;
      x.addScaledVector(v, h);
    }
    return x;
  }
}
const _sun = new THREE.Vector3(), _camQ = new THREE.Quaternion(), _eye = new THREE.Vector3();
const KEY_AT = new THREE.Vector3(0.08, -0.12, -0.45); // shadow-camera aim: the middle of the gun and hands

function materials() {
  const std = (color, metalness, roughness) => new THREE.MeshStandardMaterial({ color, metalness, roughness, vertexColors: true });
  return {
    gunMetal: std(0x2b2d31, 0.7, 0.42),
    gunPoly: std(0x3d3a35, 0.1, 0.7),
    brass: std(0xb08a4a, 0.85, 0.35),
    cedar: std(0x4e2a18, 0.05, 0.6),
    paint: std(0xffffff, 0.1, 0.6),
    bronze: std(0x9a6a34, 0.9, 0.38),
    ceramic: std(0x8e887c, 0.0, 0.42),
  };
}

export class Viewmodel {
  constructor(envMap, glowTex) {
    const M = { ...materials(), ...armMaterials() };
    this.scene = new THREE.Scene();
    this.scene.environment = envMap;
    this.scene.environmentIntensity = 0.7;
    this.camera = new THREE.PerspectiveCamera(55, 1, 0.01, 10);
    // own light rig, retinted per timeline in applyLook()
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x000000, 1);
    this.key = new THREE.DirectionalLight(0xffffff, 1); this.key.position.set(-1.3, 2.2, 0.9);
    this.fill = new THREE.DirectionalLight(0xffffff, 1); this.fill.position.set(1.6, -0.4, 1.2);
    this.rim = new THREE.DirectionalLight(0xffffff, 1); this.rim.position.set(1.7, 0.9, -1.6);
    this.scene.add(this.hemi, this.key, this.fill, this.rim, this.key.target);
    // v7: the key is the world's sun, turned into view space every frame, and it casts shadows
    // across the gun and both arms (a tight 0.9 m ortho frustum, 1024 map)
    this.key.castShadow = true;
    const ksc = this.key.shadow.camera;
    ksc.left = -0.45; ksc.right = 0.45; ksc.top = 0.45; ksc.bottom = -0.45; ksc.near = 0.05; ksc.far = 3;
    this.key.shadow.mapSize.set(1024, 1024);
    this.key.shadow.bias = -0.0005; this.key.shadow.normalBias = 0.0035; this.key.shadow.radius = 2;
    this.key.target.position.copy(KEY_AT);
    this.sunLit = 1; // 0 when the player stands in a world shadow (raycast toward the sun)
    this.look = null;
    this.looks = LOOK;

    const gun = (this.gun = new THREE.Group());
    const b = new Builder();
    const D = M.gunMetal, P = M.gunPoly;
    b.add(D, rbox(0.072, 0.092, 0.27, 0.012), 0, 0, 0);
    b.add(P, rbox(0.076, 0.045, 0.2, 0.012), 0, -0.052, 0.02);
    for (let i = 0; i < 24; i++) b.add(D, rbox(0.036, 0.012, 0.011, 0.002, 1), 0, 0.053, 0.12 - i * 0.022);
    b.add(P, rbox(0.006, 0.032, 0.085, 0.002, 1), 0.037, 0.008, -0.02);
    for (const z of [0.09, -0.1]) b.add(M.brass, cyl(0.008, 0.008, 0.08, 8), 0, -0.012, z, 0, 0, Math.PI / 2);
    // cedar handguard with bronze bands (art direction: cedar and bronze furniture)
    b.add(M.cedar, rbox(0.064, 0.072, 0.25, 0.022), 0, -0.002, -0.265);
    for (const z of [-0.15, -0.38]) b.add(M.bronze, rbox(0.068, 0.076, 0.012, 0.004, 1), 0, -0.002, z);
    b.add(D, rbox(0.03, 0.012, 0.25, 0.003, 1), 0, 0.042, -0.265);
    b.add(D, cyl(0.013, 0.013, 0.2, 12), 0, 0.008, -0.48, Math.PI / 2, 0, 0);
    b.add(D, cyl(0.023, 0.023, 0.07, 12), 0, 0.008, -0.595, Math.PI / 2, 0, 0);
    for (let i = 0; i < 3; i++) b.add(M.brass, torus(0.0235, 0.002, 4, 16), 0, 0.008, -0.575 - i * 0.02);
    b.add(D, rbox(0.014, 0.065, 0.018, 0.003, 1), 0, 0.055, -0.375);
    const mb = new Builder();
    for (let i = 0; i < 4; i++) mb.add(D, rbox(0.046, 0.055, 0.075, 0.008), 0, -i * 0.043, -i * i * 0.006, 0.09 * i, 0, 0);
    mb.add(M.brass, rbox(0.022, 0.012, 0.05, 0.004, 1), 0, 0.031, 0);
    this.mag = mb.build(new THREE.Group());
    this.mag.position.copy(MAG_AT);
    const cb = new Builder();
    cb.add(D, rbox(0.03, 0.016, 0.022, 0.004, 1), -0.047, 0.026, 0.085);
    cb.add(M.brass, rbox(0.01, 0.02, 0.026, 0.003, 1), -0.062, 0.026, 0.085);
    this.charge = cb.build(new THREE.Group());
    b.add(P, rbox(0.042, 0.13, 0.055, 0.016), 0, -0.118, 0.118, -0.34, 0, 0);
    for (let i = 0; i < 3; i++) b.add(P, rbox(0.044, 0.006, 0.012, 0.003, 1), 0, -0.1 - i * 0.026, 0.087 + i * 0.009, -0.34, 0, 0); // finger grooves
    b.add(D, rbox(0.006, 0.026, 0.008, 0.003, 1), 0, -0.084, 0.044, -0.25, 0, 0); // trigger
    b.add(D, torus(0.032, 0.005, 6, 18), 0, -0.078, 0.035, 0, Math.PI / 2, 0);
    b.add(D, cyl(0.016, 0.016, 0.13, 10), 0, -0.008, 0.195, Math.PI / 2, 0, 0);
    b.add(M.cedar, rbox(0.04, 0.052, 0.11, 0.014), 0, -0.022, 0.25);
    b.add(M.cedar, rbox(0.044, 0.095, 0.028, 0.01), 0, -0.038, 0.315);
    b.add(D, rbox(0.036, 0.026, 0.08, 0.006), 0, 0.07, 0.0);
    for (const s of [-1, 1]) b.add(D, rbox(0.006, 0.048, 0.036, 0.002, 1), s * 0.025, 0.11, 0);
    b.add(D, rbox(0.056, 0.007, 0.036, 0.002, 1), 0, 0.136, 0);
    b.add(D, rbox(0.056, 0.01, 0.036, 0.002, 1), 0, 0.085, 0);

    // human pilot arms: support hand cups the handguard, trigger hand wraps the pistol grip
    const arm = (wrist, opts) => {
      const group = new THREE.Group();
      group.add((group.userData.proc = buildForearm(new Builder(), M, opts).build(new THREE.Group())));
      group.position.copy(wrist);
      return group;
    };
    const SF = handFrame(SUPPORT_WRIST.toArray(), [0.8, 0.15, -0.58], [0.15, 1, 0]);
    const lb = new Builder();
    buildHand(lb, M, SF, 1, {
      curl: [[1.0, 1.25, 0.7], [1.0, 1.3, 0.7], [1.05, 1.3, 0.7], [1.1, 1.25, 0.6]],
      spread: [-0.06, 0, 0.05, 0.12],
      thumbBase: [0.03, 0.035, -0.004],
      thumb: [[-0.15, 0.22, -1], [0.02, 0.06, -1], [0.05, 0.0, -1]],
    });
    this.support = new THREE.Group();
    this.supportHand = lb.build(new THREE.Group());
    this.supportArm = arm(SUPPORT_WRIST, { sleeveAt: 0.13, patch: -1.2 });
    this.support.add(this.supportHand, this.supportArm);
    // the Hinge: bronze and ceramic cuff over the glove gauntlet with a woven light strip, left wrist
    const hb = new Builder();
    // v4: slim band (2.4 cm) with fine ceramic edge rings and a small hinge-knuckle module on top
    hb.add(M.bronze, cyl(0.0398, 0.0408, 0.024, 40, true), 0, 0, 0.09, Math.PI / 2, 0, 0);
    hb.add(M.ceramic, torus(0.0402, 0.0019, 8, 48), 0, 0, 0.0785);
    hb.add(M.ceramic, torus(0.0412, 0.0019, 8, 48), 0, 0, 0.1015);
    hb.add(M.bronze, rbox(0.017, 0.0065, 0.026, 0.0025, 2), 0, 0.0425, 0.09);
    hb.add(M.ceramic, cyl(0.0032, 0.0032, 0.021, 16), 0, 0.0462, 0.084, 0, 0, Math.PI / 2);
    hb.add(M.ceramic, cyl(0.0032, 0.0032, 0.021, 16), 0, 0.0462, 0.096, 0, 0, Math.PI / 2);
    this.hingeCuff = hb.build(new THREE.Group());
    this.supportArm.add(this.hingeCuff);
    this.stripMat = new THREE.MeshBasicMaterial({ color: STRIP.then.clone().multiplyScalar(1.5) });
    const strip = new THREE.Mesh(new THREE.TorusGeometry(0.0414, 0.0013, 6, 64), this.stripMat);
    strip.position.z = 0.09;
    this.hingeCuff.add(strip);
    const stripB = new THREE.Mesh(new THREE.BoxGeometry(0.0026, 0.0012, 0.022), this.stripMat);
    stripB.position.set(0, 0.0458, 0.09);
    this.hingeCuff.add(stripB);

    const TF = handFrame(TRIGGER_WRIST.toArray(), [-0.25, -0.32, -0.91], [-1, 0, 0]);
    const tb = new Builder();
    buildHand(tb, M, TF, -1, {
      curl: [[0.15, 0.95, 0.55], [0.45, 1.35, 1.0], [0.5, 1.35, 1.0], [0.55, 1.3, 0.95]],
      spread: [0.05, 0, -0.04, -0.1],
      thumbBase: [0.032, 0.035, -0.028],
      thumb: [[-1, -0.25, 0.05], [-0.3, -0.05, -1], [-0.1, 0.15, -1]],
    });
    b.build(gun);
    this.procGun = [...gun.children]; // box placeholder, hidden once the rifle model loads
    this.triggerHand = tb.build(new THREE.Group());
    gun.add(this.triggerHand);
    this.triggerArm = arm(TRIGGER_WRIST, { sleeveAt: 0.075, patch: 1.4 });
    gun.add(this.mag, this.charge, this.support, this.triggerArm);
    gun.traverse((m) => { m.castShadow = false; m.receiveShadow = false; });
    this.dropped = this.mag.clone();
    this.dropped.visible = false;
    this.dropV = new THREE.Vector3();
    this.scene.add(this.dropped);

    const lens = new THREE.Mesh(new THREE.PlaneGeometry(0.046, 0.044), new THREE.MeshBasicMaterial({ color: 0x66aacc, transparent: true, opacity: 0.09, depthWrite: false }));
    lens.position.set(0, 0.112, -0.015);
    const dot = new THREE.Mesh(sphere(0.0018, 8, 6), new THREE.MeshBasicMaterial({ color: new THREE.Color(8, 0.5, 0.2) }));
    dot.position.set(0, 0.113, -0.015);
    gun.add(lens, dot);
    this.lens = lens; this.dot = dot;

    const flashMat = new THREE.SpriteMaterial({ map: glowTex, color: new THREE.Color(7, 3.6, 1.1), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true });
    this.flash = new THREE.Group();
    const core = new THREE.Sprite(flashMat);
    core.scale.setScalar(0.15);
    this.flash.add(core);
    const petal = new THREE.MeshBasicMaterial({ map: glowTex, color: new THREE.Color(6, 2.8, 0.7), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, side: THREE.DoubleSide });
    for (let i = 0; i < 4; i++) {
      const p = new THREE.Mesh(new THREE.PlaneGeometry(0.26, 0.035), petal);
      p.rotation.z = (i * Math.PI) / 4;
      this.flash.add(p);
    }
    this.flash.position.set(0, 0.008, -0.66);
    this.flash.visible = false;
    gun.add(this.flash);
    this.light = new THREE.PointLight(0xffa040, 0, 3, 1.5);
    this.light.position.set(0.05, 0.08, -0.62);
    gun.add(this.light);
    this.muzzleLocal = new THREE.Vector3(0, 0.008, -0.64);
    this.scene.add(gun);
    this.flashT = 0; this.kick = 0; this.swayX = 0; this.swayY = 0; this.sprint = 0; this.lastReload = 0;
    // v7 motion springs: look sway (x yaw-lag, y pitch-lag, z roll into the turn), recoil
    // position (x, y, z back) and rotation (pitch up, yaw, roll); bobAmt / strafe are smoothed
    this.sway = new Spring3(170, 0.62);
    this.recoilPos = new Spring3(420, 0.72);
    this.recoilRot = new Spring3(300, 0.5);
    this.bobAmt = 0; this.strafe = 0; this.shot = 0;
    this.hinge = 0; this.hingeFlash = 0; this.denyT = 9; this.timeline = 'then';
    this.rigPose = RIG_POSE;
    this.sp = makePose(); // support-hand pose this frame (rig)
    this.magHeld = false;
    this.applyLook('then');
  }

  /** Retint the viewmodel light rig for a timeline (THEN warm gold, NOW teal). */
  applyLook(tl) {
    const L = this.looks[tl] || this.looks.then;
    this.hemi.color.setHex(L.sky); this.hemi.groundColor.setHex(L.ground); this.hemi.intensity = L.hemi;
    this.key.color.setHex(L.key); this.key.intensity = L.keyI;
    this.fill.color.setHex(L.fill); this.fill.intensity = L.fillI;
    this.rim.color.setHex(L.rim); this.rim.intensity = L.rimI;
    this.scene.environmentIntensity = L.env;
    this.look = tl;
  }

  /** Hook the viewmodel light rig to the world's sun / sky and the main camera (main.js). */
  bindWorld(world, camera) { this.world = world; this.mainCamera = camera; }

  /**
   * Viewmodel lighting that matches the scene: the key light takes the world sun's colour and
   * intensity and its direction in view space (so turning toward the sun back-lights the gun),
   * and dims smoothly when a wall puts the player in shadow; the hemisphere takes the world's sky
   * and ground colours with "up" following the camera pitch. Fill and rim stay from LOOK.
   */
  updateLighting(dt, player) {
    const W = this.world, C = this.mainCamera;
    if (!W || !C) return;
    _camQ.copy(C.quaternion).invert();
    _sun.subVectors(W.sun.position, W.sun.target.position).normalize();
    // in a world shadow? one ray from the eye toward the sun (boxes only, cheap)
    player.eyePos(_eye);
    const lit = W.collision.blocks(_eye, _sun, 60) ? 0 : 1;
    this.sunLit = damp(this.sunLit, lit, 6, dt);
    const view = _dir.copy(_sun).applyQuaternion(_camQ);
    this.key.position.copy(KEY_AT).addScaledVector(view, 1.5);
    this.key.color.copy(W.sun.color);
    this.key.intensity = W.sun.intensity * 0.72 * lerp(0.12, 1, this.sunLit);
    this.hemi.color.copy(W.hemi.color); this.hemi.groundColor.copy(W.hemi.groundColor);
    this.hemi.intensity = W.hemi.intensity * 0.55 * lerp(0.8, 1, this.sunLit);
    this.hemi.position.set(0, 1, 0).applyQuaternion(_camQ);
  }

  fire() {
    this.flashT = 0.05;
    this.kick = Math.min(1.5, this.kick + 0.75);
    // recoil: a hard shove back and up with a random yaw/roll, the springs bring it home with a
    // small overshoot; follow-up shots in a burst stack a little less (shot fatigue)
    const f = 1 / (1 + this.shot * 0.35);
    this.shot = Math.min(4, this.shot + 1);
    this.recoilPos.v.x += rand(-0.08, 0.08); this.recoilPos.v.y += 0.18 * f; this.recoilPos.v.z += 1.55 * f;
    this.recoilRot.v.x += rand(2.3, 2.9) * f; this.recoilRot.v.y += rand(-0.55, 0.55); this.recoilRot.v.z += rand(-1.3, 1.3);
    this.flash.rotation.z = rand(6.3);
    this.flash.scale.setScalar(rand(0.8, 1.3));
  }

  /** Shift: the left-hand Hinge kicks (+0.4, decays at 18) and its strip flashes the arrival colour. */
  hingeKick(to) {
    this.timeline = to;
    this.hinge = Math.min(1, this.hinge + 0.4);
    this.hingeFlash = 1;
  }

  /** Refused shift: a sideways jolt, strip red. */
  denyJolt() { this.denyT = 0; this.hingeFlash = 1; }

  /** Swap the box placeholder for the detailed rifle (public/models/rifle.glb); keeps the boxes on failure. */
  async loadRifle(baseUrl) {
    try {
      const R = buildRifle(await loadRifleAssets(baseUrl));
      const { parts: P, points: Q } = R;
      for (const o of this.procGun) o.visible = false;
      for (const o of [...this.mag.children, ...this.charge.children]) o.visible = false;
      this.gun.add(P.Body, P.BoltRelease, P.Trigger, P.Lens);
      P.Mag.position.set(0, 0, 0);
      this.mag.add(P.Mag);
      this.charge.add(P.Charge);
      this.boltRelease = P.BoltRelease; this.trigger = P.Trigger;
      MAG_AT.copy(Q.MagAt);
      SIGHT.y = -Q.Sight.y;
      this.muzzleLocal.copy(Q.Muzzle);
      this.flash.position.copy(Q.Muzzle).z -= 0.02;
      this.light.position.copy(Q.Muzzle).y += 0.06;
      this.lens.visible = false;
      this.dot.position.copy(Q.Sight).z -= 0.004;
      this.dot.scale.setScalar(0.75);
      this.accentMat = R.materials.Accent;
      this.scene.remove(this.dropped);
      this.dropped = this.mag.clone();
      this.dropped.visible = false;
      this.scene.add(this.dropped);
      this.rifle = R;
      // v7: gun and hands shadow each other under the view-space sun
      for (const o of [P.Body, P.BoltRelease, P.Trigger, P.Mag, P.Charge, this.hingeCuff]) o.traverse((m) => {
        if (m.isMesh && m.material !== R.materials.Glass && m.material !== R.materials.Accent) m.castShadow = m.receiveShadow = true;
      });
      return true;
    } catch (err) {
      console.warn('Rifle model failed to load, using the placeholder:', err);
      return false;
    }
  }

  /** Swap the procedural arms for the skinned model (falls back to the procedural arms on failure). */
  async loadArms(baseUrl) {
    try {
      const rig = new RigArms(await loadArmsAssets(baseUrl));
      this.rig = rig;
      rig.scale.l = this.rigPose.armScale[0]; rig.scale.r = this.rigPose.armScale[1];
      this.scene.add(rig.root);
      // the Hinge rides the left forearm bone, centred on and sized to the glove gauntlet
      // v7: it sits over the glove gauntlet, just below the sleeve hem (the cuff geometry is centred 9 cm along its own axis)
      const at = 0.036, c = rig.section('l', at), lower = rig.sides.l.lower, k = 1 / ARM_SCALE;
      lower.add(this.hingeCuff);
      this.hingeCuff.position.set(c.cx, rig.sides.l.lowerLen - at + 0.09, c.cz);
      this.hingeCuff.rotation.set(Math.PI / 2, 0, this.rigPose.hingeRoll);
      this.hingeCuff.scale.set(((c.rx + 0.0022) / 0.039) * k, ((c.rz + 0.0022) / 0.039) * k, k);
      for (const o of [this.supportHand, this.triggerHand, this.supportArm.userData.proc, this.triggerArm.userData.proc]) o.visible = false;
      this.camera.fov = this.rigPose.fov; this.camera.updateProjectionMatrix();
      this.driveRig();
      return true;
    } catch (err) {
      console.warn('Pilot arms model failed to load, using procedural arms:', err);
      return false;
    }
  }

  /** Drive the skinned arms' bones: support hand from this.sp (grip / reload blend), trigger hand from the gun. */
  driveRig() {
    const P = this.rigPose, rig = this.rig, S = this.sp;
    this.supportArm.position.fromArray(P.support.wrist);
    this.triggerArm.position.fromArray(P.trigger.wrist);
    this.gun.updateMatrixWorld(true);
    const L = _hm.multiplyMatrices(this.support.matrixWorld, frame(S.wrist, S.fingers, S.palm, _fm));
    rig.driveArm('l', L, _dir.fromArray(S.elbow).normalize(), _sh.fromArray(P.support.shoulder), S.pose);
    const R = _hm.multiplyMatrices(this.gun.matrixWorld, frame(P.trigger.wrist, P.trigger.fingers, P.trigger.palm, _fm));
    rig.driveArm('r', R, _dir.fromArray(P.trigger.elbow).normalize(), _sh.fromArray(P.trigger.shoulder), P.trigger.pose);
  }

  /** Build the reload key poses: grip variants and the mag-carrying keys (the pull grip moved rigidly about the mag). */
  buildReloadKeys() {
    const P = this.rigPose, K = P.reload, G = P.support;
    const copy = (p) => JSON.parse(JSON.stringify(p));
    const shift = (p, d, el = [0, 0, 0], about = null) => {
      // M = T(c + d) R(el) T(-c) F(p); c = rotation centre (the held part of the mag)
      const c = about || _ms.set(0, -0.18, -0.088);
      _fm.makeTranslation(-c.x, -c.y, -c.z).premultiply(_mt.makeRotationFromEuler(_eul.set(el[0], el[1], el[2])))
        .premultiply(_fs.makeTranslation(c.x + d[0], c.y + d[1], c.z + d[2]));
      frame(p.wrist, p.fingers, p.palm, _hm).premultiply(_fm);
      const e = _hm.elements, q = copy(p);
      q.wrist = [e[12], e[13], e[14]]; q.fingers = [e[4], e[5], e[6]]; q.palm = [-e[8], -e[9], -e[10]];
      return q;
    };
    const lift = copy(G); lift.wrist[1] += 0.014; lift.wrist[2] += 0.012; lift.elbow = [-0.35, -0.72, 0.6];
    const keys = {
      grip: G, lift, reach: K.reach, pull: K.pull, tap: K.tap, bolt: K.bolt,
      // old mag yanked straight down out of the well, nose kicking back
      yank: shift(K.pull, [-0.004, -0.085, 0.012], [-0.25, 0, 0.1]),
      // at the chest rig for the fresh mag (below the frame)
      low: shift(K.pull, [-0.09, -0.3, 0.12], [0.3, 0.4, 0.5]),
      // fresh mag presented in the fingers: in front of the lens, left of the magwell, face-on
      present: shift(K.pull, [-0.07, -0.015, 0.085], [0.08, 0.35, 0.22]),
      // lined up 4 cm under the well, tipped forward to rock in
      insert: shift(K.pull, [-0.004, -0.042, 0.004], [0.18, 0, 0.06]),
      tapDown: shift(K.tap, [0, -0.045, 0.01]),
      boltPre: shift(K.bolt, [-0.03, -0.012, 0.012]),
    };
    keys.low.elbow = [-0.5, -0.8, 0.3]; keys.present.elbow = [-0.55, -0.62, 0.55]; keys.insert.elbow = [-0.45, -0.75, 0.48];
    keys.yank.elbow = [-0.45, -0.75, 0.48]; keys.tapDown.elbow = K.tap.elbow; keys.boltPre.elbow = K.bolt.elbow;
    this.rkeys = keys;
    // [r, key, ease into it]; m: mag events (grab old, release old, take new, seat new)
    this.rtracks = {
      tactical: {
        keys: [[0, 'grip', 'lin'], [0.05, 'lift', 'io'], [0.13, 'reach', 'out'], [0.175, 'pull', 'snap'], [0.215, 'yank', 'in'], [0.3, 'low', 'io'],
          [0.42, 'present', 'back'], [0.53, 'insert', 'io'], [0.625, 'pull', 'in'], [0.68, 'tapDown', 'out'], [0.725, 'tap', 'snap'], [0.77, 'tapDown', 'out'],
          [0.93, 'grip', 'back'], [1, 'grip', 'lin']],
        grab: 0.175, release: 0.225, take: 0.29, seat: 0.64, tap: 0.725,
        tilt: [[0, 0, 'lin'], [0.11, 1, 'back'], [0.84, 1, 'lin'], [1, 0, 'io']],
      },
      empty: {
        keys: [[0, 'grip', 'lin'], [0.035, 'lift', 'io'], [0.095, 'reach', 'out'], [0.125, 'pull', 'snap'], [0.155, 'yank', 'in'], [0.22, 'low', 'io'],
          [0.31, 'present', 'back'], [0.41, 'insert', 'io'], [0.485, 'pull', 'in'], [0.53, 'tapDown', 'out'], [0.565, 'tap', 'snap'], [0.6, 'tapDown', 'out'],
          [0.7, 'boltPre', 'io'], [0.78, 'bolt', 'snap'], [0.83, 'boltPre', 'out'], [0.95, 'grip', 'back'], [1, 'grip', 'lin']],
        grab: 0.125, release: 0.165, take: 0.21, seat: 0.5, tap: 0.565, bolt: 0.78,
        tilt: [[0, 0, 'lin'], [0.09, 1, 'back'], [0.86, 1, 'lin'], [1, 0, 'io']],
      },
    };
  }

  /** Scalar keyed curve: [[r, value, ease], ...]. */
  static curve(keys, r) {
    if (r <= keys[0][0]) return keys[0][1];
    for (let i = 1; i < keys.length; i++) {
      const [t1, v1, e] = keys[i];
      if (r <= t1) { const [t0, v0] = keys[i - 1]; return v0 + (v1 - v0) * EASE[e]((r - t0) / (t1 - t0)); }
    }
    return keys[keys.length - 1][1];
  }

  /**
   * Rig reload: the support hand follows the keyed poses; the old mag rides the hand from grab
   * to release (then drops with the hand's motion), the fresh one from take to seat. Gun channels:
   * tilt toward the camera (with overshoot) and damped impact springs (out, seat, tap, bolt).
   */
  reloadRig(player, prev, dt, out) {
    const G = this.rigPose.support, sp = this.sp;
    lerpPose(sp, G, G, 0);
    if (!this.rkeys) this.buildReloadKeys();
    if (this.boltRelease) this.boltRelease.position.x = 0;
    this.mag.position.copy(MAG_AT); this.mag.quaternion.identity(); this.mag.visible = true;
    this.charge.position.z = 0; // the rig's empty reload slaps the bolt release instead of racking
    out.rack = 0;
    if (!player.reloading) return;
    const r = player.reloadProgress, R = RELOAD[player.reloadKind], T = this.rtracks[player.reloadKind === 'empty' ? 'empty' : 'tactical'];
    const ks = T.keys, K = this.rkeys;
    let i = 1;
    while (i < ks.length - 1 && r > ks[i][0]) i++;
    const [t0, a] = ks[i - 1], [t1, b, e] = ks[i];
    lerpPose(sp, K[a], K[b], EASE[e](clamp((r - t0) / (t1 - t0), 0, 1)));
    // mag: held old (grab..release), gone (release..take), held new (take..seat), seated after
    const holdOld = r >= T.grab && r < T.release, holdNew = r >= T.take && r < T.seat;
    this.mag.visible = !(r >= T.release && r < T.take);
    if (holdOld || holdNew) {
      frame(sp.wrist, sp.fingers, sp.palm, _fm);
      frame(K.pull.wrist, K.pull.fingers, K.pull.palm, _fs).invert();
      _mt.makeTranslation(MAG_AT.x, MAG_AT.y, MAG_AT.z).premultiply(_fs).premultiply(_fm);
      _mt.decompose(this.mag.position, this.mag.quaternion, _ms);
    }
    if (prev < T.release && r >= T.release) {
      this.mag.updateWorldMatrix(true, false);
      this.mag.matrixWorld.decompose(this.dropped.position, this.dropped.quaternion, _ms);
      this.dropped.visible = true;
      this.dropV.set(-0.15, -0.6, 0.12);
    }
    // gun: tilt toward the camera + impact springs (seconds since each event)
    out.tilt = Viewmodel.curve(T.tilt, r);
    const spring = (at, amp) => { const s = (r - at) * R.time; return s > 0 ? amp * Math.exp(-s * 13) * Math.sin(s * 34) : 0; };
    out.jolt = spring(T.release, -0.5) + spring(T.seat, 1.3) + spring(T.tap, 0.9) + (T.bolt ? spring(T.bolt, 1.2) : 0);
    if (T.bolt && this.boltRelease) this.boltRelease.position.x = Math.max(0, 1 - Math.abs(r - T.bolt) / 0.03) * 0.0018;
  }

  aimArms() {
    const undo = _undo.copy(this.gun.quaternion).invert();
    const P = this.rig && this.rigPose;
    this.supportArm.quaternion.setFromUnitVectors(FORWARD, P ? _dir.fromArray(P.support.elbow).normalize() : SUPPORT_ELBOW).premultiply(undo);
    this.triggerArm.quaternion.setFromUnitVectors(FORWARD, P ? _dir.fromArray(P.trigger.elbow).normalize() : TRIGGER_ELBOW).premultiply(undo);
  }

  muzzleWorld(mainCamera, local = this.muzzleLocal, out = new THREE.Vector3()) {
    this.gun.updateMatrixWorld(true);
    const p = this.gun.localToWorld(out.copy(local));
    const k = Math.tan((mainCamera.fov * Math.PI) / 360) / Math.tan((this.camera.fov * Math.PI) / 360);
    p.x *= k; p.y *= k;
    return p.applyMatrix4(mainCamera.matrixWorld);
  }

  reload(player, dt) {
    const hand = this.support.position.set(0, 0, 0);
    const mag = this.mag.position.copy(MAG_AT);
    this.mag.quaternion.identity();
    this.mag.visible = true;
    this.charge.position.z = 0;
    const r = player.reloadProgress;
    const out = (this.pose ||= { tilt: 0, jolt: 0, rack: 0 });
    out.tilt = out.jolt = out.rack = 0;
    if (player.reloading) {
      const R = RELOAD[player.reloadKind], empty = player.reloadKind === 'empty';
      out.tilt = ramp(r, 0, 0.14) * (1 - ramp(r, empty ? 0.86 : 0.82, 1));
      const bump = (at, w) => Math.max(0, 1 - Math.abs(r - at) / w);
      out.jolt = bump(R.in + 0.025, 0.05) - bump(R.out, 0.05) * 0.4;
      const grab = ramp(r, 0.02, R.out), fetch = ramp(r, R.out, R.out + 0.16), seat = ramp(r, R.out + 0.2, R.in);
      if (r < R.out) {
        hand.lerpVectors(hand, AT_MAG, grab);
        mag.y -= ramp(r, R.out - 0.06, R.out) * 0.04;
      } else if (r < R.in) {
        hand.lerpVectors(AT_MAG, BELOW, fetch).lerp(AT_MAG, seat);
        this.mag.visible = r > R.out + 0.16;
        mag.add(hand).sub(AT_MAG);
        mag.y -= (1 - seat) * 0.05;
      } else if (empty) {
        const reach = ramp(r, R.in + 0.06, R.charge - 0.1), pull = ramp(r, R.charge - 0.1, R.charge - 0.025), back = ramp(r, R.charge + 0.04, 0.97);
        hand.lerpVectors(AT_MAG, AT_CHARGE, reach);
        hand.z += pull * 0.06;
        const snap = r < R.charge ? pull : Math.max(0, 1 - (r - R.charge) / 0.025);
        this.charge.position.z = snap * 0.06;
        hand.lerp(REST, back);
        out.rack = reach * (1 - back);
        out.jolt += bump(R.charge + 0.02, 0.05) * 1.2;
      } else hand.lerpVectors(AT_MAG, REST, ramp(r, R.in + 0.05, R.in + 0.26));
      if (!this.rig && this.lastReload < R.out && r >= R.out) {
        this.gun.updateMatrixWorld(true);
        this.gun.localToWorld(this.dropped.position.copy(MAG_AT));
        this.dropped.quaternion.copy(this.gun.quaternion);
        this.dropped.visible = true;
        this.dropV.set(-0.12, -0.25, 0.05);
      }
    }
    const prev = this.lastReload;
    this.lastReload = r;
    if (this.rig) { hand.set(0, 0, 0); this.reloadRig(player, prev, dt, out); }
    if (this.dropped.visible) {
      this.dropV.y -= 3.6 * dt;
      this.dropped.position.addScaledVector(this.dropV, dt);
      this.dropped.rotation.x += dt * 4; this.dropped.rotation.z += dt * 2.5;
      if (this.dropped.position.y < -1.2) this.dropped.visible = false;
    }
    return out;
  }

  update(dt, player, cmd, time) {
    const lx = (cmd?.lookX || 0) + (cmd?.padX || 0), ly = (cmd?.lookY || 0) + (cmd?.padY || 0);
    // look sway: the gun lags the turn on a spring (slight overshoot when the mouse stops) and
    // rolls into it; swayX / swayY keep their old meaning for everything below
    const sw = this.sway.step(dt, clamp(-lx * 1.2, -0.05, 0.05), clamp(ly * 1.2, -0.045, 0.045), clamp(-lx * 0.9, -0.04, 0.04));
    this.swayX = sw.x; this.swayY = sw.y;
    this.kick = damp(this.kick, 0, 13, dt);
    this.shot = damp(this.shot, 0, 5, dt);
    this.hinge = damp(this.hinge, 0, 18, dt);
    this.hingeFlash = damp(this.hingeFlash, 0, 9, dt);
    this.denyT += dt;
    this.sprint = damp(this.sprint, player.sprinting ? 1 : 0, player.sprinting ? 10 : 19, dt);
    const a = player.ads, free = 1 - a * 0.88, sp = this.sprint, sl = player.slide;
    // walk bob: smoothed amount so starts/stops ease in; strafe lean from sideways velocity
    this.bobAmt = damp(this.bobAmt, player.moveAmount * (1 + sp * 1.1), 9, dt);
    const bob = this.bobAmt * free;
    const lat = player.vel ? player.vel.x * Math.cos(player.yaw) - player.vel.z * Math.sin(player.yaw) : 0;
    this.strafe = damp(this.strafe, clamp(lat / 6, -1, 1), 7, dt);
    const ph = player.bobPhase;
    const rp = this.recoilPos.step(dt), rr = this.recoilRot.step(dt);
    const rk = lerp(1, 0.32, a); // ADS keeps the recoil tight on the sight
    const rl = this.reload(player, dt);
    const h = this.hinge;
    // denial: a damped sideways shudder over ~0.3 s
    const deny = this.denyT < 0.4 ? Math.sin(this.denyT * 58) * Math.exp(-this.denyT * 11) : 0;
    // idle breathing: a slow figure-eight with a matching tilt
    const br = free * (1 - this.bobAmt * 0.6);
    const g = this.gun;
    if (this.look !== this.timeline) this.applyLook(this.timeline);
    this.updateLighting(dt, player);
    const hipRot = this.rig ? this.rigPose.hipRot : HIP_ROT;
    g.position.lerpVectors(this.rig ? _hip.fromArray(this.rigPose.hip) : HIP, SIGHT, a);
    g.position.x += Math.cos(ph) * lerp(0.009, 0.024, sp) * bob + this.swayX * free - sp * 0.075 - rl.tilt * (this.rig ? 0.035 : 0.045) - sl * 0.03 * free
      - h * 0.012 * free + deny * 0.045 + Math.sin(time * 0.8) * 0.0016 * br - this.strafe * 0.006 * free + rp.x * rk;
    g.position.y += -(0.5 - 0.5 * Math.cos(2 * ph)) * lerp(0.013, 0.024, sp) * bob + this.swayY * free + Math.sin(time * 1.6) * 0.0014 * br
      - sp * 0.05 + rl.tilt * (this.rig ? 0.045 : 0.02) + rl.jolt * 0.018 - player.dipView * 0.05 * free - sl * 0.025 * free + h * 0.01 * free + rp.y * rk;
    g.position.z += rp.z * lerp(1.35, 0.6, a) + rl.jolt * 0.008 + h * 0.012 + Math.sin(2 * ph) * 0.004 * bob;
    g.rotation.set(
      hipRot[0] * (1 - a) + rr.x * lerp(0.8, 0.14, a) + this.swayY * 0.8 * free + rl.tilt * 0.2 + rl.jolt * 0.06 - sp * 0.3 - player.dipView * 0.08 * free + h * 0.05 * free
        + Math.sin(2 * ph + 0.4) * 0.009 * bob + Math.sin(time * 1.6 + 0.7) * 0.004 * br,
      hipRot[1] * (1 - a) + this.swayX * 1.2 * free + sp * 0.82 + rl.tilt * (this.rig ? 0.26 : 0.12) - rl.rack * 0.1 + rr.y * 0.6 * rk + deny * 0.06
        + Math.cos(ph) * 0.012 * bob,
      hipRot[2] * (1 - a) + rl.tilt * (this.rig ? -0.26 : 0.5) - rl.rack * 0.62 + sp * 0.34 + sw.z * 1.1 * free + rr.z * lerp(0.9, 0.22, a) + sl * 0.3 * free + h * 0.09 * free - deny * 0.05
        + Math.cos(ph) * 0.02 * bob + Math.sin(time * 0.8) * 0.005 * br - this.strafe * 0.05 * free,
    );
    // the Hinge hand itself snaps up and twists as it fires
    this.support.position.y += h * 0.035;
    this.support.position.x -= h * 0.01;
    this.support.rotation.set(0, 0, -h * 0.25);
    const denying = this.denyT < 0.4;
    this.stripMat.color.copy(denying ? STRIP.deny : STRIP[this.timeline]).multiplyScalar(1.5 + this.hingeFlash * 7);
    if (this.accentMat) this.accentMat.color.copy(denying ? STRIP.deny : STRIP[this.timeline]).multiplyScalar(1.1 + this.hingeFlash * 4);
    if (this.trigger) this.trigger.position.z = Math.min(1, this.kick) * 0.004; // trigger pull
    this.aimArms();
    if (this.rig) this.driveRig();
    this.flashT -= dt;
    this.flash.visible = this.flashT > 0;
    this.light.intensity = this.flashT > 0 ? 3.2 : 0;
  }
}
