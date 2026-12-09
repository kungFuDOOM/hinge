import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/*
 * Skinned viewmodel arms (public/models/viewmodel-arms.glb).
 *
 * The mesh is a MakeHuman base-mesh export (CC0) cut to two short forearms, posed and
 * animated in Blender (tools/blender/build_viewmodel.py) on the game-engine skeleton:
 * three bones per finger, thumb included. Clips, authored in gun space against rifle.glb:
 *   idle, fire, reload, reload_empty, ads, draw
 * Wrist bend off the forearm is clamped to 25 degrees in that solve, so there is no
 * runtime IK. Sway, bob and the recoil spring stay on the viewmodel group that parents this.
 *
 * The "Arms" object carries the reload cant. The rifle parts are parented to it so the
 * trigger hand and the gun tilt together. A non-deforming "mag" bone carries the magazine.
 */

const CLIPS = ['idle', 'fire', 'reload', 'reload_empty', 'ads', 'draw'];
/** Progress windows where the mag is out of the gun and not yet in the hand, so it stays hidden. */
const MAG_GONE = {
  tactical: [0.34, 0.46],
  empty: [0.24, 0.36],
};

const _magPos = new THREE.Vector3();

export async function loadViewmodelArms(baseUrl) {
  const gltf = await new GLTFLoader().loadAsync(`${baseUrl}viewmodel-arms.glb`);
  return new ViewmodelArms(gltf);
}

export class ViewmodelArms {
  constructor(gltf) {
    this.root = gltf.scene;
    this.pivot = this.root.getObjectByName('Arms') || this.root;
    this.mesh = null;
    this.root.traverse((o) => {
      if (o.isSkinnedMesh) this.mesh = o;
      if (o.isMesh) {
        o.castShadow = o.receiveShadow = true;
        o.frustumCulled = false;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) {
          if (!m) continue;
          // Drop the exported sheen (it comes out white) and the roughness map (a bad G channel
          // was driving roughness to 0, so the leather read as chrome).
          m.sheen = 0;
          if (m.sheenColor) m.sheenColor.set(0x000000);
          m.metalness = 0;
          m.roughnessMap = null;
          m.normalMap = null;
          m.roughness = m.name === 'Sleeve' ? 0.88 : m.name === 'Palm' ? 0.8 : 0.58;
          m.envMapIntensity = 0.25;
          if (m.name === 'Sleeve') m.color.set(0x4a5340);
          else if (m.name === 'Palm') m.color.set(0x3d342a);
          else m.color.set(0x2a241c);
        }
      }
    });
    if (!this.mesh) throw new Error('viewmodel-arms: no skinned mesh');
    this.skeleton = this.mesh.skeleton;
    this.magBone = this.skeleton.getBoneByName('mag');
    this.wristBone = this.skeleton.getBoneByName('hand_l') || this.skeleton.getBoneByName('lowerarm_l');
    this.mixer = new THREE.AnimationMixer(this.root);
    this.actions = {};
    for (const name of CLIPS) {
      const clip = gltf.animations.find((a) => a.name === name);
      if (!clip) throw new Error(`viewmodel-arms: missing clip ${name}`);
      const action = this.mixer.clipAction(clip);
      this.actions[name] = action;
    }
    this.actions.idle.play();
    this.actions.ads.play();
    this.actions.ads.setEffectiveWeight(0);
    this.actions.fire.setLoop(THREE.LoopOnce, 1);
    this.actions.fire.clampWhenFinished = false;
    this.actions.draw.setLoop(THREE.LoopOnce, 1);
    this.actions.draw.clampWhenFinished = false;
    this.fireT = 0;
    this.drawT = 0;
    this.mixer.update(0);
  }

  /** Bronze Hinge cuff rides the left wrist, just up the forearm from the glove. */
  attachCuff(cuff) {
    const bone = this.wristBone;
    if (!bone) return;
    bone.add(cuff);
    cuff.position.set(0, 0.01, 0.012);
    cuff.rotation.set(Math.PI / 2, 0, Math.PI);
    cuff.scale.set(0.85, 0.85, 0.85);
    cuff.traverse((m) => { if (m.isMesh) m.castShadow = m.receiveShadow = true; });
  }

  playDraw() {
    const a = this.actions.draw;
    a.reset().setEffectiveWeight(1).play();
    this.drawT = a.getClip().duration;
  }

  fire() {
    const a = this.actions.fire;
    a.reset().setEffectiveWeight(1).play();
    this.fireT = a.getClip().duration;
  }

  /**
   * Scrub the clip that matches the player. Idle breathes underneath ADS.
   * Returns whether the magazine should be hidden (between the old mag leaving and the new one arriving).
   */
  update(dt, player) {
    const idle = this.actions.idle;
    const ads = this.actions.ads;
    const reload = this.actions.reload;
    const empty = this.actions.reload_empty;
    reload.setEffectiveWeight(0);
    empty.setEffectiveWeight(0);
    let magHidden = false;
    if (player.reloading) {
      const kind = player.reloadKind === 'empty' ? 'empty' : 'tactical';
      const act = kind === 'empty' ? empty : reload;
      act.setEffectiveWeight(1);
      act.play();
      act.paused = true;
      act.time = player.reloadProgress * act.getClip().duration;
      idle.setEffectiveWeight(0);
      ads.setEffectiveWeight(0);
      this.actions.fire.setEffectiveWeight(0);
      this.actions.draw.setEffectiveWeight(0);
      const [a, b] = MAG_GONE[kind];
      magHidden = player.reloadProgress >= a && player.reloadProgress < b;
    } else if (this.fireT > 0) {
      this.fireT = Math.max(0, this.fireT - dt);
      this.drawT = 0;
      this.actions.fire.setEffectiveWeight(1);
      idle.setEffectiveWeight(0);
      ads.setEffectiveWeight(0);
      this.actions.draw.setEffectiveWeight(0);
    } else if (this.drawT > 0) {
      this.drawT = Math.max(0, this.drawT - dt);
      this.actions.draw.setEffectiveWeight(this.drawT > 0 ? 1 : 0);
      idle.setEffectiveWeight(0);
      ads.setEffectiveWeight(0);
      this.actions.fire.setEffectiveWeight(0);
    } else {
      const aim = player.ads || 0;
      this.actions.fire.setEffectiveWeight(0);
      this.actions.draw.setEffectiveWeight(0);
      idle.setEffectiveWeight(1 - aim);
      ads.setEffectiveWeight(aim);
    }
    this.mixer.update(dt);
    return magHidden;
  }

  /** Magazine origin in the pivot's local space (gun space when the pivot is at identity). */
  magLocal(out = _magPos) {
    if (!this.magBone) return null;
    this.pivot.updateMatrixWorld(true);
    this.magBone.getWorldPosition(out);
    this.pivot.worldToLocal(out);
    return out;
  }
}
