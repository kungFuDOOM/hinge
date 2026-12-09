import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

/*
 * Ported from BVS src/render/pipeline.js: ACES in the grade pass, HDR-only bloom
 * (threshold 1.35), the combined grade shader (edge-only CA fringe, split tone, contrast toe,
 * vignette, grain), half-res world-only GTAO, and the separate viewmodel pass drawn after
 * a depth clear.
 *
 * HINGE adds uniforms to the grade (design doc 12.1 F2):
 *  timeline  0 = THEN, 1 = NOW. Swaps split tone and saturation. Always set to exactly 0 or 1
 *            (hard cut); it is a float only so a later superposition can blend it.
 *  shiftFlash additive lift (<= 0.25), decays over 90 ms
 *  caBoost   edge CA multiplier, x4 spike decaying over 120 ms
 *  threads   screen-edge thread weave in the arrival colours, 120 ms
 * BVS's adaptive quality ladder was stripped (one greybox room does not need it); ?low=1 drops
 * GTAO, bloom, viewmodel shadow and MSAA. Every uniform change is a uniform write, never a recompile.
 */
const GradeShader = {
  uniforms: {
    tDiffuse: { value: null }, time: { value: 0 },
    timeline: { value: 0 }, shiftFlash: { value: 0 }, caBoost: { value: 1 }, threads: { value: 0 },
    threadA: { value: new THREE.Color() }, threadB: { value: new THREE.Color() },
    aspect: { value: 1 },
  },
  vertexShader: `varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
  fragmentShader: `uniform sampler2D tDiffuse; uniform float time, timeline, shiftFlash, caBoost, threads, aspect;
    uniform vec3 threadA, threadB; varying vec2 vUv;
    void main(){
      vec2 q = vUv - 0.5;
      float edge = dot(q, q);
      // chromatic fringe that only shows towards the corners; the shift spikes it x4
      vec2 ca = q * max(edge - 0.06, 0.0) * 0.016 * caBoost + q * 0.0025 * (caBoost - 1.0);
      vec3 hdr = texture2D(tDiffuse, vUv).rgb;
      hdr.r = texture2D(tDiffuse, vUv - ca).r;
      hdr.b = texture2D(tDiffuse, vUv + ca).b;
      gl_FragColor = vec4(hdr, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      vec3 c = gl_FragColor.rgb;
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      // split tone. THEN: warm shadows, amber-gold highlights. NOW: verdigris-teal shadows, cold highlights.
      vec3 shadowTint = mix(vec3(0.040, 0.016, -0.022), vec3(-0.040, 0.020, 0.030), timeline);
      vec3 highMul = mix(vec3(1.06, 1.0, 0.9), vec3(0.90, 0.99, 1.03), timeline);
      float shadowAmt = (1.0 - smoothstep(0.0, 0.55, l)) * smoothstep(0.0, 0.09, l);
      c += shadowTint * shadowAmt * mix(1.0, 1.6, timeline);
      c *= mix(vec3(1.0), highMul, smoothstep(0.35, 0.95, l));
      vec3 s = c * c * (3.0 - 2.0 * c);
      c = mix(c, s, mix(0.24, 0.30, timeline));
      c += 0.014 * (1.0 - smoothstep(0.0, 0.3, c));
      l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, mix(1.0, 0.68, timeline));
      c *= 1.0 - smoothstep(0.16, 0.7, edge * 1.35) * mix(0.45, 0.6, timeline);
      // thread weave: diagonal over-under lines in a band at the screen edge, in the arrival colours
      if (threads > 0.001) {
        vec2 p = vec2(q.x * aspect, q.y) * 46.0;
        float a = abs(fract(p.x + p.y + time * 3.0) - 0.5);
        float b = abs(fract(p.x - p.y - time * 3.0) - 0.5);
        float over = step(0.5, fract((p.x + p.y) * 0.25)); // which strand is on top in this cell
        float la = smoothstep(0.12, 0.0, a), lb = smoothstep(0.12, 0.0, b);
        float band = smoothstep(0.17, 0.34, edge * 1.35);
        vec3 weave = mix(threadA * la, threadB * lb, over * lb);
        c = mix(c, weave, clamp(max(la, lb) * band * threads, 0.0, 1.0) * 0.75);
      }
      c += shiftFlash;
      float g = fract(sin(dot(gl_FragCoord.xy + fract(time * 7.31) * 113.0, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
      c += g * (mix(0.030, 0.042, timeline) - 0.018 * l);
      gl_FragColor.rgb = c;
    }`,
};

export class Pipeline {
  constructor(canvas, { low = false } = {}) {
    const r = (this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' }));
    this.ratio = Math.min(devicePixelRatio, low ? 1 : 1.5);
    this.low = low;
    r.setPixelRatio(this.ratio);
    r.setSize(innerWidth, innerHeight);
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.12;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.info.autoReset = false;
  }

  setup(scene, camera, viewScene, viewCamera) {
    Object.assign(this, { scene, camera, viewScene, viewCamera });
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: this.low ? 0 : 4 });
    const c = (this.composer = new EffectComposer(this.renderer, target));
    c.addPass(new RenderPass(scene, camera));
    const halfW = Math.max(1, Math.floor(innerWidth * this.ratio * 0.5));
    const halfH = Math.max(1, Math.floor(innerHeight * this.ratio * 0.5));
    this.gtao = new GTAOPass(scene, camera, halfW, halfH, undefined, {
      radius: 0.65,
      distanceExponent: 1.6,
      thickness: 0.85,
      distanceFallOff: 1.0,
      scale: 1.0,
      samples: 12,
    }, {
      rings: 2,
      samples: 12,
      radius: 6,
    });
    this.gtao.output = GTAOPass.OUTPUT.Default;
    this.gtao.blendIntensity = 0.45;
    this.gtao.enabled = !this.low;
    const setGtaoSize = this.gtao.setSize.bind(this.gtao);
    this.gtao.setSize = (w, h) => setGtaoSize(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5)));
    c.addPass(this.gtao);
    this.viewPass = new RenderPass(viewScene, viewCamera);
    this.viewPass.clear = false;
    this.viewPass.clearDepth = true;
    c.addPass(this.viewPass);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.4, 0.22, 1.35);
    this.bloom.enabled = !this.low;
    c.addPass(this.bloom);
    this.grade = new ShaderPass(GradeShader);
    this.grade.needsSwap = false;
    c.addPass(this.grade);
    this.uniforms = this.grade.uniforms;
    this.resize();
  }

  resize() {
    const w = innerWidth, h = innerHeight;
    for (const cam of [this.camera, this.viewCamera]) { cam.aspect = w / h; cam.updateProjectionMatrix(); }
    this.renderer.setPixelRatio(this.ratio);
    this.renderer.setSize(w, h);
    this.composer.setPixelRatio(this.ratio);
    this.composer.setSize(w, h);
    this.uniforms.aspect.value = w / h;
  }

  render(time, showView) {
    this.renderer.info.reset();
    this.viewPass.enabled = showView;
    this.uniforms.time.value = time % 10;
    this.composer.render();
  }
}
