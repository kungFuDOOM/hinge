import * as THREE from 'three';
import { rand, TAU } from '../core/utils.js';
import { radialTexture, smokeTexture, bulletHoleTexture } from './textures.js';

/*
 * Slimmed port of BVS src/render/fx.js: pooled instanced particles (one draw per pool),
 * instanced tracers with per-instance tint and fade, a recycled bullet-hole decal pool,
 * sparks / flash / dust / impact, and ejected casings. Fires, glyphs, debris and explosions
 * were stripped. All pools live on layer 0 (both timelines) except decals, which take the
 * layer of the surface they hit, so a hole in a THEN-only wall leaves with the wall.
 */
const TRACERS = 64;
const _dummy = new THREE.Object3D();
const _color = new THREE.Color();
const _gone = new THREE.Matrix4().makeScale(0, 0, 0);

function createTracerMesh() {
  const geo = new THREE.CylinderGeometry(1, 1, 1, 5, 1, true).rotateX(Math.PI / 2);
  geo.setAttribute('iTint', new THREE.InstancedBufferAttribute(new Float32Array(TRACERS * 4), 4).setUsage(THREE.DynamicDrawUsage));
  const mat = new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 iTint;\nvarying vec4 vTint;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTint = iTint;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec4 vTint;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor *= vTint;');
  };
  const mesh = new THREE.InstancedMesh(geo, mat, TRACERS);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  for (let i = 0; i < TRACERS; i++) mesh.setMatrixAt(i, _gone);
  mesh.frustumCulled = false;
  mesh.visible = false;
  return mesh;
}

function upload(attribute, count) {
  attribute.clearUpdateRanges();
  attribute.addUpdateRange(0, count * attribute.itemSize);
  attribute.needsUpdate = true;
}

class Particles {
  constructor(max, texture, additive) {
    this.max = max;
    this.list = [];
    this.spare = [];
    const g = new THREE.InstancedBufferGeometry();
    const q = new THREE.PlaneGeometry(1, 1);
    g.index = q.index; g.setAttribute('position', q.attributes.position); g.setAttribute('uv', q.attributes.uv);
    const attr = (n) => new THREE.InstancedBufferAttribute(new Float32Array(max * n), n).setUsage(THREE.DynamicDrawUsage);
    this.aPos = attr(3); this.aCol = attr(4); this.aDat = attr(2);
    g.setAttribute('iPos', this.aPos); g.setAttribute('iCol', this.aCol); g.setAttribute('iDat', this.aDat);
    g.instanceCount = 0;
    const mat = new THREE.ShaderMaterial({
      uniforms: { map: { value: texture } },
      transparent: true, depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      vertexShader: `
        attribute vec3 iPos; attribute vec4 iCol; attribute vec2 iDat;
        varying vec2 vUv; varying vec4 vCol;
        void main(){
          vUv = uv; vCol = iCol;
          vec4 mv = viewMatrix * vec4(iPos, 1.0);
          float c = cos(iDat.y), s = sin(iDat.y);
          mv.xy += mat2(c, s, -s, c) * position.xy * iDat.x;
          vCol.a *= smoothstep(0.3, 0.3 + iDat.x * 0.7, -mv.z);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform sampler2D map; varying vec2 vUv; varying vec4 vCol;
        void main(){
          vec4 t = texture2D(map, vUv);
          float a = t.a * vCol.a;
          if (a < 0.003) discard;
          gl_FragColor = vec4(t.rgb * vCol.rgb, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = additive ? 3 : 2;
  }

  emit(p) {
    const q = (this.list.length >= this.max ? this.list.shift() : this.spare.pop()) || {};
    q.x = p.x ?? 0; q.y = p.y ?? 0; q.z = p.z ?? 0;
    q.vx = p.vx ?? 0; q.vy = p.vy ?? 0; q.vz = p.vz ?? 0;
    q.life = p.life ?? 1; q.age = 0;
    q.s0 = p.s0 ?? 1; q.s1 = p.s1 ?? 1; q.a = p.a ?? 1; q.fadeIn = p.fadeIn ?? 0.05;
    q.r = p.r ?? 1; q.g = p.g ?? 1; q.b = p.b ?? 1;
    q.rot = p.rot ?? rand(TAU); q.spin = p.spin ?? 0; q.grav = p.grav ?? 0; q.drag = p.drag ?? 0;
    this.list.push(q);
  }

  update(dt) {
    const L = this.list;
    let n = 0;
    for (let i = 0; i < L.length; i++) {
      const p = L[i];
      p.age += dt;
      if (p.age >= p.life) { this.spare.push(p); continue; }
      p.vy -= p.grav * dt;
      const k = Math.exp(-p.drag * dt);
      p.vx *= k; p.vy *= k; p.vz *= k;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      p.rot += p.spin * dt;
      const t = p.age / p.life;
      const alpha = p.a * Math.min(1, t / p.fadeIn) * (1 - t);
      this.aPos.setXYZ(n, p.x, p.y, p.z);
      this.aCol.setXYZW(n, p.r, p.g, p.b, alpha);
      this.aDat.setXY(n, p.s0 + (p.s1 - p.s0) * t, p.rot);
      L[n++] = p;
    }
    L.length = n;
    this.mesh.geometry.instanceCount = n;
    if (!n) return;
    upload(this.aPos, n); upload(this.aCol, n); upload(this.aDat, n);
  }
}

export class FX {
  constructor(scene) {
    this.scene = scene;
    this.glowTex = radialTexture([[0, 'rgba(255,255,255,1)'], [0.25, 'rgba(255,255,255,.75)'], [1, 'rgba(255,255,255,0)']]);
    this.smoke = new Particles(300, smokeTexture(), false);
    this.glow = new Particles(600, this.glowTex, true);
    scene.add(this.smoke.mesh, this.glow.mesh);
    this.pools = [this.smoke, this.glow];

    this.tracerMesh = createTracerMesh();
    scene.add(this.tracerMesh);
    this.tracers = Array.from({ length: TRACERS }, () => ({ life: 0, max: 1 }));
    this.ti = 0;

    const holeMat = new THREE.MeshBasicMaterial({ map: bulletHoleTexture(), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4 });
    const holeGeo = new THREE.PlaneGeometry(0.2, 0.2);
    this.decals = Array.from({ length: 90 }, () => { const m = new THREE.Mesh(holeGeo, holeMat); m.visible = false; scene.add(m); return m; });
    this.di = 0;

    const shellMat = new THREE.MeshStandardMaterial({ color: 0xc08a3a, metalness: 0.9, roughness: 0.3 });
    const shellGeo = new THREE.CylinderGeometry(0.012, 0.012, 0.055, 6);
    this.shells = Array.from({ length: 24 }, () => { const m = new THREE.Mesh(shellGeo, shellMat); m.visible = false; scene.add(m); return { m, v: new THREE.Vector3(), life: 0, floor: 0 }; });
    this.si = 0;
  }

  tracer(a, b, color, width = 0.007, life = 0.06) {
    const i = this.ti++ % TRACERS;
    const len = a.distanceTo(b);
    if (len < 0.5) return;
    _dummy.position.copy(a).lerp(b, 0.5);
    _dummy.lookAt(b);
    _dummy.scale.set(width, width, len);
    _dummy.updateMatrix();
    const mesh = this.tracerMesh, tint = mesh.geometry.attributes.iTint;
    mesh.setMatrixAt(i, _dummy.matrix);
    _color.set(color).multiplyScalar(3);
    tint.setXYZW(i, _color.r, _color.g, _color.b, 1);
    mesh.instanceMatrix.needsUpdate = tint.needsUpdate = true;
    const t = this.tracers[i];
    t.life = t.max = life;
    mesh.visible = true;
  }

  updateTracers(dt) {
    const mesh = this.tracerMesh;
    if (!mesh.visible) return;
    const tint = mesh.geometry.attributes.iTint;
    let live = false;
    for (let i = 0; i < TRACERS; i++) {
      const t = this.tracers[i];
      if (t.life <= 0) continue;
      t.life -= dt;
      tint.setW(i, Math.max(0, t.life / t.max));
      if (t.life > 0) live = true;
      else { mesh.setMatrixAt(i, _gone); mesh.instanceMatrix.needsUpdate = true; }
    }
    tint.needsUpdate = true;
    mesh.visible = live;
  }

  /** `layer`: 0 for surfaces in both timelines, 1 THEN, 2 NOW. */
  decal(point, normal, layer = 0) {
    const m = this.decals[this.di++ % this.decals.length];
    m.position.copy(point).addScaledVector(normal, 0.012);
    m.lookAt(point.x + normal.x * 2, point.y + normal.y * 2, point.z + normal.z * 2);
    m.rotateZ(rand(TAU));
    m.scale.setScalar(rand(0.7, 1.3));
    m.layers.set(layer);
    m.visible = true;
  }

  sparks(pos, normal, color, count = 8, speed = 5, size = 0.07) {
    for (let i = 0; i < count; i++) {
      this.glow.emit({
        x: pos.x, y: pos.y, z: pos.z,
        vx: normal.x * speed * rand(0.3, 1) + rand(-1, 1) * speed * 0.6,
        vy: normal.y * speed * rand(0.3, 1) + rand(-0.4, 1) * speed * 0.6,
        vz: normal.z * speed * rand(0.3, 1) + rand(-1, 1) * speed * 0.6,
        life: rand(0.18, 0.5), s0: size * rand(0.6, 1.4), s1: 0.01, grav: 12, drag: 1.5,
        r: color[0], g: color[1], b: color[2],
      });
    }
  }

  flash(pos, color, size, life = 0.1) {
    this.glow.emit({ x: pos.x, y: pos.y, z: pos.z, life, s0: size, s1: size * 1.5, fadeIn: 0.01, r: color[0], g: color[1], b: color[2] });
  }

  dust(pos, normal, count = 3, tint = [0.35, 0.27, 0.2]) {
    for (let i = 0; i < count; i++) {
      this.smoke.emit({
        x: pos.x, y: pos.y, z: pos.z, vx: normal.x * rand(0.4, 1.6) + rand(-0.3, 0.3), vy: normal.y * rand(0.4, 1.6) + rand(0, 0.5), vz: normal.z * rand(0.4, 1.6) + rand(-0.3, 0.3),
        life: rand(0.5, 1.1), s0: 0.12, s1: rand(0.6, 1.1), a: 0.55, drag: 2, r: tint[0], g: tint[1], b: tint[2],
      });
    }
  }

  impact(hit, layer, dustTint) {
    this.sparks(hit.point, hit.normal, [4, 2.2, 0.7], 6, 4, 0.06);
    this.dust(hit.point, hit.normal, 5, dustTint);
    this.decal(hit.point, hit.normal, layer);
  }

  shell(pos, vel, floor) {
    const s = this.shells[this.si++ % this.shells.length];
    s.m.position.copy(pos); s.v.copy(vel); s.life = 1.4; s.floor = floor + 0.02; s.m.visible = true;
  }

  update(dt) {
    this.smoke.update(dt);
    this.glow.update(dt);
    this.updateTracers(dt);
    for (const s of this.shells) {
      if (!s.m.visible) continue;
      s.life -= dt; s.v.y -= 9.8 * dt;
      s.m.position.addScaledVector(s.v, dt);
      s.m.rotation.x += dt * 14; s.m.rotation.z += dt * 9;
      if (s.m.position.y < s.floor) { s.m.position.y = s.floor; s.v.multiplyScalar(0.4); s.v.y = Math.abs(s.v.y); }
      if (s.life <= 0) s.m.visible = false;
    }
  }
}
