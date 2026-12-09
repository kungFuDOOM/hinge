import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import './ui/style.css';
import { Pipeline } from './render/pipeline.js';
import { warmUp } from './render/warmup.js';
import { FX } from './render/fx.js';
import { Viewmodel } from './render/viewmodel.js';
import { World } from './world/world.js';
import { Input, idleCommand } from './core/input.js';
import { Gamepads, PAD } from './core/gamepad.js';
import { settings } from './core/settings.js';
import { clamp } from './core/utils.js';
import { Audio } from './core/audio.js';
import { HUD } from './ui/hud.js';
import { Debug } from './ui/debug.js';
import { TitleFx } from './ui/title.js';
import { Game } from './game/game.js';
import { RELOAD } from './entities/player.js';

/*
 * Boot + main loop, adapted from BVS src/main.js: one requestAnimationFrame does
 * tick (input command -> simulation) and then render, with dt clamped to 50 ms.
 * Inside the tick, Game.update() handles the shift FIRST, so a press read this frame swaps
 * collision + layers before the player moves, and this same frame's render shows the new
 * timeline (input-to-swap = 0 frames).
 *
 * Test hooks: ?autostart=1 (skip the title, no pointer lock), ?timeline=then|now,
 * ?pos=x,y,z ?yaw=rad ?pitch=rad, ?low=1 (no bloom/MSAA), ?nodebug=1, window.__hinge.
 */
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

async function boot() {
  const canvas = $('game');
  const pipeline = new Pipeline(canvas, { low: params.get('low') === '1' });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(76, innerWidth / innerHeight, 0.08, 600);

  const pmrem = new THREE.PMREMGenerator(pipeline.renderer);
  const envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

  const world = new World(scene);
  const fx = new FX(scene);
  const viewmodel = new Viewmodel(envMap, fx.glowTex);
  viewmodel.bindWorld(world, camera);
  pipeline.setup(scene, camera, viewmodel.scene, viewmodel.camera);
  await Promise.all([viewmodel.loadRifle(`${import.meta.env.BASE_URL}models/`), viewmodel.loadArms(`${import.meta.env.BASE_URL}models/`)]);
  const audio = new Audio();
  const hud = new HUD();
  const pad = new Gamepads();
  const input = new Input(canvas, { pad });
  const game = new Game({ scene, camera, world, fx, audio, hud, viewmodel, pipeline });
  game.rumble = (strong, weak, ms) => { if (input.lastDevice === 'pad') pad.rumble(strong, weak, ms); };
  const debug = new Debug(game, input);

  const start = params.get('timeline') === 'now' ? 'now' : 'then';
  const pos = params.get('pos')?.split(',').map(Number);
  if (pos?.length === 3 && pos.every(Number.isFinite)) game.player.spawn.set(...pos);
  game.reset(start);
  if (params.has('yaw')) game.player.yaw = +params.get('yaw') || 0;
  if (params.has('pitch')) game.player.pitch = +params.get('pitch') || 0;
  hud.setTimeline(start);

  // both timelines compiled and uploaded behind the loading screen
  const warm = await warmUp({ pipeline, fx });
  pipeline.resize();

  let state = 'title', hadLock = false;
  const titleFx = new TitleFx($('title'));
  const show = () => {
    $('title').classList.toggle('hidden', state !== 'title');
    titleFx.show(state === 'title');
    $('pause').classList.toggle('hidden', state !== 'paused');
    $('hud').classList.toggle('hidden', state === 'title');
    debug.el.classList.toggle('hidden', state === 'title' || !debug.show);
  };
  const setState = (s) => {
    state = s;
    input.enabled = s === 'playing';
    input.reset();
    audio.hold(s === 'paused');
    show();
  };
  const play = (lock = true) => { audio.unlock(); setState('playing'); if (lock) input.lock(); if (!params.has('autostart')) viewmodel.playDraw(); };
  const pause = () => { if (state !== 'playing') return; setState('paused'); if (input.locked) document.exitPointerLock(); };

  $('title').addEventListener('click', () => play());
  $('pause').addEventListener('click', () => play());
  $('opts').addEventListener('click', (e) => e.stopPropagation());
  const sens = $('sens'), flash = $('flashopt');
  const showOpts = () => {
    sens.value = settings.sensitivity; $('sens-value').textContent = `${settings.sensitivity.toFixed(2)}×`;
    flash.value = settings.flash; $('flash-value').textContent = `${Math.round(settings.flash * 100)}%`;
  };
  sens.addEventListener('input', () => { settings.setSensitivity(parseFloat(sens.value)); showOpts(); });
  flash.addEventListener('input', () => { settings.setFlash(parseFloat(flash.value)); showOpts(); });
  showOpts();

  canvas.addEventListener('mousedown', () => { audio.unlock(); if (state === 'playing' && !input.locked && !params.has('autostart')) input.lock(); });
  document.addEventListener('pointerlockchange', () => {
    if (input.locked) hadLock = true;
    else if (hadLock) { hadLock = false; pause(); }
  });
  addEventListener('keydown', (e) => {
    if (e.code === 'KeyM' && !e.repeat) { audio.unlock(); audio.toggleMute(); hud.toast(audio.muted ? 'SOUND OFF' : 'SOUND ON'); }
    if ((e.code === 'Escape' || e.code === 'KeyP') && !e.repeat) {
      if (state === 'playing') pause();
      else if (state === 'paused' && e.code === 'KeyP') play();
    }
    if (e.code === 'KeyK' && state === 'playing') { game.player.reset(); hud.toast('BACK TO START'); }
    if (e.code === 'Enter' && state === 'title') play();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { pause(); audio.suspend(); } else audio.resume(); });
  for (const type of ['pointerdown', 'keydown', 'click']) addEventListener(type, () => audio.unlock(), true);
  addEventListener('resize', () => pipeline.resize());
  pad.onConnection = (on) => { hud.toast(on ? 'CONTROLLER CONNECTED' : 'CONTROLLER DISCONNECTED'); if (!on) pause(); };

  const padMenus = () => {
    if (!pad.pressed.size) return;
    const hit = (b) => pad.pressed.has(b);
    audio.unlock(true);
    if (hit(PAD.VIEW)) { audio.toggleMute(); }
    if (state === 'title' && (hit(PAD.A) || hit(PAD.MENU))) play(false);
    else if (state === 'playing' && hit(PAD.MENU)) pause();
    else if (state === 'paused') {
      if (hit(PAD.A) || hit(PAD.MENU)) play(false);
      const step = (hit(PAD.RIGHT) ? 1 : 0) - (hit(PAD.LEFT) ? 1 : 0);
      if (step) { settings.setSensitivity(settings.sensitivity + step * 0.1); showOpts(); }
    }
  };

  const idle = idleCommand();
  const listener = { x: 0, z: 0, yaw: 0 };
  let time = 0;
  /** One step of input and simulation. The shift is handled first inside game.update(). */
  const tick = (dt) => {
    pad.poll(dt);
    padMenus();
    if (state !== 'paused') {
      time += dt;
      const p = game.player;
      if (state === 'playing') {
        debug.beforeTick(dt);
        game.frame++;
        const cmd = input.command(dt);
        game.update(dt, cmd);
        const vm = params.get('vm');
        if (vm === 'reload') {
          p.reloadKind = 'tactical';
          p.reloadT = RELOAD.tactical.time * (1 - 0.2);
          p.ammo = Math.min(p.ammo, 10);
        }
        viewmodel.update(dt, p, cmd, time);
        hud.update(game, dt);
      } else {
        viewmodel.update(dt, p, idle, time);
      }
      p.applyCamera(camera, time, dt);
      world.update(dt, time, camera.position);
      fx.update(dt);
      listener.x = p.pos.x; listener.z = p.pos.z; listener.yaw = p.yaw;
      audio.update(dt, listener);
    }
    debug.update(dt);
    input.endFrame();
  };

  const clock = new THREE.Timer();
  const frame = (stamp) => {
    clock.update(stamp);
    const raw = clock.getDelta();
    const t0 = performance.now();
    const before = game.shift.count;
    tick(clamp(raw, 0, 0.05)); // BVS: a hitch never becomes a huge simulation step
    pipeline.render(time, state !== 'title');
    debug.record(performance.now() - t0, raw * 1000, game.shift.count !== before);
  };

  window.__hinge = {
    game, world, pipeline, debug, warm, viewmodel,
    get state() { return state; },
    /** A real press through the input path (same as Q). */
    press() { input.shiftAt = performance.now(); input.pressed.add('Shift'); },
    /** Instant timeline set without effects (for screenshots). */
    setTimeline(tl) { game.swapTimeline(tl); hud.setTimeline(tl); audio.setBeds(tl); viewmodel.timeline = tl; },
    spamTest: (n, s) => debug.spamTest(n, s),
    info: () => ({ calls: pipeline.renderer.info.render.calls, programs: pipeline.renderer.info.programs.length, timeline: world.timeline, layers: camera.layers.mask }),
  };

  $('loading').remove();
  if (params.get('nodebug') === '1') debug.show = false;
  if (params.get('vm') === 'wrist') viewmodel.frameWrist();
  if (params.get('autostart') === '1') play(false);
  else setState('title');
  pipeline.renderer.setAnimationLoop(frame);
}

boot().catch((err) => {
  console.error(err);
  const el = document.getElementById('loading');
  if (el) el.textContent = `Failed to start: ${err.message}`;
});
