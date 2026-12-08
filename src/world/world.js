import * as THREE from 'three';
import { Collision } from './collision.js';
import { Builder } from '../render/builder.js';
import { gridTexture, signTexture, hazardTexture, radialTexture } from '../render/textures.js';
import { LEVEL, BOUNDS, SIGNS, HAZARDS } from './level.js';

/*
 * The two timelines of one greybox space (design doc F1, 13.4).
 *
 *   layer 0  shared: dummies, FX pools, ghost wireframes, hazard decals
 *   layer 1  THEN meshes (its sky, its signage, its dust motes)
 *   layer 2  NOW meshes  (its sky, its signage, its ash)
 *
 * The camera always has layer 0 plus exactly one of 1 / 2. Geometry that exists in BOTH
 * timelines is built twice (THEN look on layer 1, NOW look on layer 2) from one box list,
 * so the two timelines read differently in every pixel (design doc 14), and is added to both
 * Collision instances. Geometry that exists in ONE timeline is built once and added to one
 * collision. setTimeline() is the whole swap: a pointer, a layer mask and some uniform writes.
 * Nothing is created, loaded, added to or removed from the scene, so nothing compiles.
 */
export const LAYER = { both: 0, then: 1, now: 2 };
export const TIMELINES = ['then', 'now'];

/** Placeholder palette, design doc 14: warm sand + lapis (THEN), cold blue-grey + verdigris (NOW). */
const PALETTE = {
  floor: { then: ['#cbb895', 'rgba(110,80,40,.32)'], now: ['#4b5254', 'rgba(15,20,20,.45)'] },
  wall: { then: ['#d6c4a0', 'rgba(120,85,40,.3)'], now: ['#646f74', 'rgba(20,28,30,.4)'] },
  terrace: { then: ['#c7a77a', 'rgba(110,70,30,.38)'], now: ['#596267', 'rgba(15,22,24,.45)'] },
  accent: { then: ['#2f5fb8', 'rgba(220,180,80,.6)'], now: ['#3f8a7c', 'rgba(15,40,35,.5)'] },
  door: { then: ['#24489a', 'rgba(230,190,90,.8)'] },
  bridge: { then: ['#b98a4a', 'rgba(255,220,140,.6)'] },
  crate: { then: ['#9c6c45', 'rgba(60,30,10,.45)'], now: ['#6b6a62', 'rgba(20,20,18,.5)'] },
  stair: { then: ['#e0c48e', 'rgba(37,72,154,.75)'], now: ['#7f9a95', 'rgba(20,50,45,.6)'] },
  pillar: { then: ['#eadbb8', 'rgba(37,72,154,.6)'] },
  rubble: { now: ['#3e4446', 'rgba(110,140,130,.35)'] },
  pit: { then: ['#8a6c45', 'rgba(60,40,20,.4)'], now: ['#24292a', 'rgba(0,0,0,.4)'] },
};

const LOOK = {
  then: {
    fog: new THREE.Color(0xe2cfac), density: 0.0085, sky: [0x9dbbd8, 0xf2dcb4, 0xcfae80],
    sun: new THREE.Color(0xffd9a8), sunI: 3.3, sunDir: new THREE.Vector3(0.45, 0.72, 0.3).normalize(),
    hemiSky: new THREE.Color(0xd5e0ee), hemiGround: new THREE.Color(0x9a7a55), hemiI: 1.0,
  },
  now: {
    fog: new THREE.Color(0x5e6b68), density: 0.04, sky: [0x434c4a, 0x66716f, 0x2c3433],
    sun: new THREE.Color(0xa9c0c8), sunI: 1.0, sunDir: new THREE.Vector3(-0.6, 0.28, -0.4).normalize(),
    hemiSky: new THREE.Color(0x8fa2a2), hemiGround: new THREE.Color(0x2c3333), hemiI: 1.15,
  },
};

function skyDome([top, horizon, bottom]) {
  const mat = new THREE.ShaderMaterial({
    uniforms: { top: { value: new THREE.Color(top) }, horizon: { value: new THREE.Color(horizon) }, bottom: { value: new THREE.Color(bottom) } },
    side: THREE.BackSide, depthWrite: false, fog: false,
    vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform vec3 top, horizon, bottom; varying vec3 vDir;
      void main(){ float y = vDir.y; vec3 c = y > 0.0 ? mix(horizon, top, pow(y, 0.6)) : mix(horizon, bottom, pow(-y, 0.4));
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  const m = new THREE.Mesh(new THREE.SphereGeometry(400, 24, 12), mat);
  m.renderOrder = -10;
  m.frustumCulled = false;
  return m;
}

/** Drifting particles that belong to one timeline: gold dust (THEN) or falling ash (NOW). */
class Motes {
  constructor(count, color, size, opacity, fall, map) {
    this.count = count; this.fall = fall;
    const pos = new Float32Array(count * 3);
    this.seed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = (Math.random() - 0.5) * 36; pos[i * 3 + 1] = Math.random() * 14 - 3; pos[i * 3 + 2] = (Math.random() - 0.5) * 36;
      this.seed[i] = Math.random() * 100;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.points = new THREE.Points(g, new THREE.PointsMaterial({ color, size, map, transparent: true, opacity, depthWrite: false, sizeAttenuation: true, alphaTest: 0.01 }));
    this.points.frustumCulled = false;
  }

  update(dt, time, eye) {
    const a = this.points.geometry.attributes.position, p = a.array;
    for (let i = 0; i < this.count; i++) {
      const s = this.seed[i];
      let x = p[i * 3] + Math.sin(time * 0.5 + s) * 0.25 * dt + 0.15 * dt;
      let y = p[i * 3 + 1] - this.fall * (0.6 + (s % 1)) * dt;
      let z = p[i * 3 + 2] + Math.cos(time * 0.4 + s) * 0.25 * dt;
      // wrap inside a box around the eye, so the cloud follows the player for free
      x = eye.x + ((((x - eye.x + 18) % 36) + 36) % 36) - 18;
      z = eye.z + ((((z - eye.z + 18) % 36) + 36) % 36) - 18;
      if (y < eye.y - 4) y += 14; else if (y > eye.y + 10) y -= 14;
      p[i * 3] = x; p[i * 3 + 1] = y; p[i * 3 + 2] = z;
    }
    a.needsUpdate = true;
  }
}

export class World {
  constructor(scene) {
    this.scene = scene;
    this.collisions = {
      then: new Collision({ bounds: BOUNDS, name: 'then' }),
      now: new Collision({ bounds: BOUNDS, name: 'now' }),
    };
    this.timeline = 'then';
    /** The ACTIVE timeline's collision. The shift swaps this pointer; everything reads it. */
    this.collision = this.collisions.then;
    this.boxes = []; // every level box, with the collision records it made

    const mats = {};
    for (const [kind, looks] of Object.entries(PALETTE)) {
      mats[kind] = {};
      for (const [tl, [base, line]] of Object.entries(looks)) {
        const tex = gridTexture(base, line, 256, kind === 'floor' ? 4 : 2);
        const rough = tl === 'then' ? 0.82 : 0.95;
        mats[kind][tl] = new THREE.MeshStandardMaterial({ map: tex, roughness: rough, metalness: kind === 'bridge' || kind === 'door' ? 0.25 : 0 });
      }
    }
    this.materials = mats;

    const builders = { then: new Builder(), now: new Builder() };
    let id = 0;
    for (const b of LEVEL) {
      const [tl, kind, cx, cz, w, d, h, y = 0] = b;
      const owners = tl === 'both' ? TIMELINES : [tl];
      const rec = { tl, kind, cx, cz, w, d, h, y, id: id++ };
      for (const t of owners) {
        this.collisions[t].add(cx, cz, w, d, h, y, kind === 'void' ? 'void' : 'wall', tl, rec.id);
        const mat = mats[kind][t] || mats.wall[t];
        builders[t].box(mat, w, h, d, cx, y + h / 2, cz, { uv: 0.25 });
      }
      this.boxes.push(rec);
    }
    this.groups = {};
    for (const t of TIMELINES) {
      const g = (this.groups[t] = builders[t].build(new THREE.Group()));
      g.add(skyDome(LOOK[t].sky));
      scene.add(g);
    }

    // signage: THEN plate legible, NOW plate glyph-scrambled, same spot (design doc 14)
    SIGNS.forEach(([lines, x, y, z, ry, w = 3.2], i) => {
      for (const t of TIMELINES) {
        const m = new THREE.Mesh(new THREE.PlaneGeometry(w, w / 2), new THREE.MeshBasicMaterial({ map: signTexture(lines, t, i + 1) }));
        m.position.set(x, y, z); m.rotation.y = ry;
        this.groups[t].add(m);
      }
    });

    // shared hazard stripes: the denial test pad
    const hz = new THREE.MeshBasicMaterial({ map: hazardTexture(), transparent: true, opacity: 0.85, polygonOffset: true, polygonOffsetFactor: -2 });
    for (const [x, z, w, d, y = 0] of HAZARDS) {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), hz);
      m.material.map.repeat.set(w, d);
      m.rotation.x = -Math.PI / 2; m.position.set(x, y + 0.01, z);
      scene.add(m);
    }

    const dot = radialTexture([[0, 'rgba(255,255,255,1)'], [0.45, 'rgba(255,255,255,.6)'], [1, 'rgba(255,255,255,0)']], 32);
    this.motes = { then: new Motes(260, 0xffe3a0, 0.07, 0.6, 0.05, dot), now: new Motes(1400, 0xc9d1cc, 0.07, 0.8, 0.55, dot) };
    for (const t of TIMELINES) this.groups[t].add(this.motes[t].points);

    // one fixed light rig shared by both timelines; the shift only changes colours/intensities
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 1);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -55; sc.right = 55; sc.top = 55; sc.bottom = -55; sc.near = 1; sc.far = 220;
    this.sun.shadow.bias = -0.0006; this.sun.shadow.normalBias = 0.03;
    this.sun.target.position.set(0, 0, -4);
    scene.add(this.hemi, this.sun, this.sun.target);
    scene.fog = new THREE.FogExp2(0xffffff, 0.01);

    // tag every timeline mesh with its layer, once
    for (const t of TIMELINES) this.groups[t].traverse((o) => o.layers.set(LAYER[t]));

    this.ghosts = this.makeGhosts(scene);
  }

  /** Wireframe + faint fill boxes for showing what blocked a shift (pooled, layer 0). */
  makeGhosts(scene) {
    const edges = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
    const fillGeo = new THREE.BoxGeometry(1, 1, 1);
    return Array.from({ length: 4 }, () => {
      const lineMat = new THREE.LineBasicMaterial({ color: new THREE.Color(3, 0.5, 0.35), transparent: true, depthTest: false, fog: false });
      const fillMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 0.2, 0.15), transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false, depthTest: false, fog: false, blending: THREE.AdditiveBlending });
      const g = new THREE.Group();
      const line = new THREE.LineSegments(edges, lineMat); line.renderOrder = 20;
      const fill = new THREE.Mesh(fillGeo, fillMat); fill.renderOrder = 19;
      g.add(line, fill);
      g.visible = false;
      scene.add(g);
      return { g, lineMat, fillMat, t: 0 };
    });
  }

  /** Flashes the destination timeline's blocking boxes for 0.4 s. */
  showGhosts(boxes) {
    this.ghosts.forEach((gh, i) => {
      const b = boxes[i];
      if (!b) { gh.g.visible = false; gh.t = 0; return; }
      gh.g.position.set((b.minx + b.maxx) / 2, (b.miny + b.maxy) / 2, (b.minz + b.maxz) / 2);
      gh.g.scale.set(b.maxx - b.minx + 0.02, b.maxy - b.miny + 0.02, b.maxz - b.minz + 0.02);
      gh.g.visible = true; gh.t = 0.4;
    });
  }

  /**
   * THE SWAP. Pointer flip + layer mask + uniform writes. Called from the shift controller at the
   * top of the tick, before player movement, so this tick's move resolves in the new timeline.
   */
  setTimeline(to, camera, grade) {
    this.timeline = to;
    this.collision = this.collisions[to];
    camera.layers.set(0);
    camera.layers.enable(LAYER[to]);
    const L = LOOK[to];
    this.scene.fog.color.copy(L.fog);
    this.scene.fog.density = L.density;
    this.sun.color.copy(L.sun); this.sun.intensity = L.sunI;
    this.sun.position.copy(this.sun.target.position).addScaledVector(L.sunDir, 90);
    this.hemi.color.copy(L.hemiSky); this.hemi.groundColor.copy(L.hemiGround); this.hemi.intensity = L.hemiI;
    if (grade) grade.timeline.value = to === 'now' ? 1 : 0;
  }

  update(dt, time, eye) {
    this.motes[this.timeline].update(dt, time, eye);
    for (const gh of this.ghosts) {
      if (gh.t <= 0) continue;
      gh.t -= dt;
      const k = Math.max(0, gh.t / 0.4);
      // a hard-edged flicker so it reads as "this is in the way", not as decoration
      gh.lineMat.opacity = k * (0.75 + 0.25 * Math.sin(time * 70));
      gh.fillMat.opacity = 0.14 * k;
      if (gh.t <= 0) gh.g.visible = false;
    }
  }
}
