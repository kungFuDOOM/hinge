# SECOND HAND: feel prototype (F0–F2)

SECOND HAND is the first playable prototype of a Three.js FPS built around one verb: **the shift**. You press one button and blink instantly between two timelines of the same space, **THEN** (gold, warm, clear) and **NOW** (verdigris, cold, ash fog).

The game was called HINGE during early prototyping. The repository, its Pages URL (`/hinge/`) and a few internal identifiers (`window.__hinge`, the `hinge-*` settings keys, the left-wrist **Hinge** cuff that performs the shift) keep that name; everything on screen says SECOND HAND.

The focus is **game feel, not graphics**. Everything is greybox: boxes, flat grid textures, fog. The movement, look, gun and audio feel come from a port of the *Bitcoin vs The Singularity* (BVS) feel stack. The shift is new and follows the "shift contract" in `timeshift-fps-campaign.md` §4 (milestones F0, F1 and F2 in §12.1).

## Install, run, build

```bash
npm install
npm run dev       # http://localhost:5210  (vite dev server, --host 0.0.0.0)
npm run build     # static files in dist/, built for GitHub Pages under /hinge/
npm run preview   # serve dist/ at http://localhost:5210/hinge/ (same paths as Pages)
```

### Deploying to GitHub Pages

`vite.config.js` uses base `/hinge/` for `vite build` and `/` for the dev server. `.github/workflows/deploy.yml` builds on every push to `master` (or by hand with *Run workflow*) and publishes `dist/` with `actions/deploy-pages`. In the repository settings, set **Pages → Source** to **GitHub Actions**. If the repository has a different name, change `base` to match.

Requires Node 18+ and a WebGL2 browser. No network services are used at runtime.

### URL parameters (testing)

| Param | Effect |
| --- | --- |
| `?autostart=1` | skip the title screen, start playing without pointer lock |
| `?timeline=then` / `?timeline=now` | starting timeline |
| `?pos=x,y,z&yaw=r&pitch=r` | spawn position / view |
| `?low=1` | no bloom, no MSAA, pixel ratio 1 |
| `?nodebug=1` | hide the debug overlay |

`window.__hinge` exposes `game`, `world`, `pipeline`, `debug`, `warm` (warm-up report), `press()` (a real shift press through the input path), `setTimeline(tl)` (an instant set with no effects, for screenshots), `spamTest(n, seconds)` (the F1 gate spam test, which returns spike stats) and `info()` (draw calls, program count, layer mask).

## Controls

| Action | Keyboard / mouse | Gamepad |
| --- | --- | --- |
| Move / look | WASD / mouse (pointer lock, raw input) | left / right stick |
| Sprint | hold Shift | L3 (toggle) |
| Crouch / slide | C or Ctrl (slide = crouch while sprinting) | B |
| Jump | Space | A |
| Shoot | left mouse | RT |
| Aim down sights | right mouse | LT |
| Reload | R | X |
| **Shift timeline** | **Q** or **Mouse4** (side button) | **LB** |
| Pause | Esc / P | Menu |
| Mute / debug overlay / back to start | M / F3 / K | View = mute |

The pause screen has sliders for sensitivity (0.2–3×, as in BVS) and shift flash strength (photosensitivity, §13.3).

## The test court

Route from the start: **Yard → Door → Court with the Gatehouse Stair → Terrace → Gap → Far platform**.

- **Yard** (you start in THEN). Open ground for sprinting, sliding and jumping: crates, stacked jump blocks of 0.5, 1.0 and 1.5 m, and low cover. There's a **dummy range** with four target dummies, one of them strafing. Dummies take hitscan hits (body or head), flinch away from the shot, topple on a kill and pop back after 2.2 s. You get hitmarkers (body, head, kill), damage numbers and hit sounds.
- **Geometry in only one timeline**: market stalls (THEN), rubble piles (NOW), a THEN-only wall and a NOW-only scaffold tower in the court, plus two dummies that exist in only one timeline. A shot belongs to the timeline you're in.
- **Denial pad**: hazard stripes with a solid lapis block on them in THEN and nothing in NOW. Stand on the stripes in NOW and shift. You're refused loudly (§4.4).
- **Clearance pillars**: thin THEN-only pillars. Stand where one would be (in NOW) and shift. You're pushed out by less than 0.6 m and the shift goes through.
- **Door**: the doorway in the dividing wall is **sealed in THEN** by a lapis door and **open in NOW**.
- **Gatehouse Stair** (the mission 2 set piece): three half-flights that alternate THEN, NOW, THEN, with shared landings. You shift on each landing.
- **Gap**: a 12 m chasm. The **bridge stands only in THEN**. NOW has two broken stubs. If you fall, you're put back on the terrace.
- **Signage**: legible plates in THEN, the same plates as scrambled invented glyphs in NOW.

## How the shift is implemented

The shift is a **visibility flip and a collision pointer flip**. Nothing is loaded, created, added or removed, so nothing compiles.

1. **Layers** (`src/world/world.js`). Layer 0 holds shared things (dummies, FX pools, ghost wireframes, hazard decal). Layer 1 holds THEN meshes (geometry, sky dome, signage, gold motes). Layer 2 holds NOW meshes (geometry, sky dome, scrambled signage, falling ash). Geometry that exists in *both* timelines is built twice from one box list, with the THEN look on layer 1 and the NOW look on layer 2, so every pixel reads as one timeline or the other. The camera always has layer 0 plus exactly one of 1 or 2.
2. **Two `Collision` instances** (`world.collisions.then` / `.now`). Every level box goes into the collision of each timeline that owns it. `world.collision` is a **pointer** to the active one, and every system (player movement, hitscan, casings) reads the pointer.
3. **`World.setTimeline(to)`** is the whole swap. It sets the collision pointer, the camera layer mask (`layers.set(0); layers.enable(n)`), the fog colour and density, the colours and intensities of the shared lights (one fixed light rig, never added or removed), and the `timeline` grade uniform.
4. **Input** (`src/core/input.js`). Q, Mouse4 (button 3) and gamepad LB produce one edge-triggered `shift` flag in the per-frame input command. The side buttons are `preventDefault`ed so the browser doesn't navigate Back.
5. **Ordering in the tick** (`src/main.js` → `Game.update`, `src/game/game.js`):
   ```
   requestAnimationFrame:
     dt = clamp(raw, 0, 0.05)            // BVS 50 ms clamp
     cmd = input.command(dt)              // the shift press is read here
     game.update(dt, cmd):
       decayJuice(dt)
       shift.update(cmd)   <- FIRST: buffer/lockout -> clearance -> swap -> shiftEffects
       player.update(cmd)  <- moves against the NEW timeline's collision
       dummies, fall check
     viewmodel, camera, HUD, FX
     pipeline.render()                    // same frame shows the new timeline
   ```
   The input-to-swap latency is **0 frames**. The debug overlay measures it for every shift: `input→swap 0 frames`, plus the worst unbuffered value seen.
6. **Buffer and lockout** (`src/game/shift.js`). A press sets a 0.2 s buffer. After a shift there's a 0.18 s lockout, and a press during the lockout fires on the first tick after it ends. A denial sets a 0.35 s lockout.
7. **Momentum** (`src/entities/player.js`). The shift never touches the player. Velocity, `vy`, aim, recoil target and chaser, ADS, bloom, slide timer, sprint and reload state all carry over unchanged. Clearance may move the feet by up to 0.6 m, and that's the only change.
8. **Clearance and denial** (§4.4). If the destination collision has solid geometry where you stand, three things are tried in order, all within 0.6 m:
   1. the destination's own `Collision.resolve()` push-out;
   2. a short lift onto the box you're embedded in;
   3. a 16-direction ring search, nearest first (the BVS `findPhaseSpot` precedent).

   If none of them finds a legal spot, the shift is **refused**. You get a dry buzz (110 Hz square for 120 ms plus a bandpass click), a sideways viewmodel jolt with the Hinge strip turning red, rumble at 0.6 / 0.2 / 120 ms, a 0.4 s flickering ghost wireframe of the blocking boxes, a red lockout ring with a "BLOCKED IN THEN/NOW" note, and the 0.35 s lockout.
9. **Warm-up** (`src/render/warmup.js`). While the loading screen is up, the camera enables **all layers**. Every program is compiled (`compileAsync`), then one frame is drawn with everything visible and nothing culled, which builds the shadow and post programs and uploads geometry and textures. The verification run confirms the shader program count is identical before and after shifting (33 before, 33 after, and 33 after a spam test).
10. **`shiftEffects(to)`** (`src/game/game.js`, design doc §4.2) fires every channel together:
    - **Grade**: a hard cut of the split tone (THEN has amber-gold highlights and warm shadows; NOW has verdigris-teal shadows, desaturated, with cold highlights). New uniforms `timeline` and `shiftFlash`, plus `caBoost` and `threads`, are in the ported BVS grade shader (`src/render/pipeline.js`).
    - **Fog**: thin, warm and far in THEN; dense, cold and near ash in NOW.
    - **Flash**: a ≤ 0.25 additive lift with a 90 ms decay.
    - **Chromatic fringe**: an edge CA spike of ×4 that decays over 120 ms.
    - **Thread weave**: a 120 ms screen-edge weave in blue and gold (THEN) or scarlet and grey (NOW).
    - **FOV**: a +5° punch on a two-stage spring (the target decays at rate 9, the view chases at rate 24).
    - **Camera**: a 0.01 rad pitch bump with **no shake**.
    - **Viewmodel**: the left-wrist Hinge cuff kicks (+0.4, decay 18) and its light strip flashes the arrival colour.
    - **Audio**: a 15 ms highpass transient at 6→3 kHz; a tone (THEN is E5 rising 659→698 Hz, NOW is A4 falling 466→440 Hz); an 80→40 Hz sub thump; a 250 ms lowpassed tail coloured like the timeline you left; a 25 ms equal-power crossfade between the two always-running ambience beds; and a 0.15 duck on the beds.
    - **HUD**: the crosshair pip flips (THEN is a filled gold dot, NOW is a hollow teal ring), the lockout ring fills, and the timeline tag changes.
    - **Rumble**: 0.25 / 0.6 / 60 ms.

    Footsteps and the rifle's tail also change per timeline: hard stone and a long sandstone ring in THEN, gritty ash and a dead tail in NOW.

## File map

```
index.html              HUD markup, title screen (controls list), pause screen
vite.config.js          base './', port 5210
src/main.js             boot, warm-up, state (title/playing/paused), rAF loop, test hooks
src/core/utils.js       damp / lerp / clamp / raySphere ...                  (BVS port)
src/core/input.js       one command per frame, pointer lock, spike filter, + shift button (BVS port)
src/core/gamepad.js     radial deadzone + curves, trigger hysteresis, rumble (BVS copy)
src/core/settings.js    sensitivity 0.2–3x, + shift-flash strength          (BVS port)
src/core/audio.js       procedural synth, + shift/deny recipes, two beds    (BVS port)
src/entities/actor.js   exponential accel, gravity, floor snap              (BVS port)
src/entities/player.js  movement, stance, look, recoil, spread, camera, + shift springs (BVS port)
src/entities/dummy.js   target dummies (hit test, flinch, topple, respawn)
src/game/shift.js       ShiftController: buffer, lockout, clearance, denial, latency stats
src/game/game.js        tick order, hitscan, ownShotEffects, shiftEffects, denyEffects
src/world/collision.js  AABB slabs, cylinder resolve, + overlaps(), per-instance bounds (BVS port)
src/world/world.js      two timelines: layers, two collisions, setTimeline(), skies, motes, ghosts
src/world/level.js      greybox layout data (boxes, signs, dummies, checkpoints)
src/render/pipeline.js  composer, bloom, grade shader + timeline uniforms   (BVS port)
src/render/warmup.js    compile + draw-everything warm-up, all layers       (BVS port)
src/render/viewmodel.js rifle + arms + Hinge cuff, sway/bob/kick/reload     (BVS port)
src/render/viewmodelArms.js skinned MakeHuman arms, AnimationMixer clips
src/render/rifle.js     detailed rifle loader + PBR materials (v4)
src/render/noise.js     shared detail-normal and value-noise helpers for the rifle
tools/blender/build_viewmodel.py  pose and bake the arms in Blender (needs MPFB)
src/render/fx.js        pooled particles, tracers, decals, casings          (BVS port, slimmed)
src/render/builder.js   merged-geometry builder                             (BVS copy)
src/render/textures.js  canvas textures: grid, signage (legible/scrambled), decals
src/ui/hud.js           crosshair, hitmarkers, damage numbers, ammo, + pip/lockout ring (BVS port)
src/ui/debug.js         FPS / frame / CPU, timeline, counts, input→swap frames, spam test
src/ui/style.css        HUD + hitmarker CSS (BVS port) + SECOND HAND screens and wordmark
src/ui/title.js         title wordmark motion: dial second hand, seconds scale, intro
src/ui/fonts/           Barlow Semi Condensed subsets for the wordmark (OFL, see OFL.txt)
```

## What was ported from BVS (`/workspace/bitcoin-singularity`, read-only)

The files were copied into this repo and then adapted. The BVS repo itself wasn't modified.

| BVS file | Here | What changed |
| --- | --- | --- |
| `src/core/utils.js` | same | dropped the `seeded` re-export |
| `src/core/input.js` | same | touch removed; `shift` (Q / Mouse4 / LB) added; Ctrl added as a crouch key |
| `src/core/gamepad.js` | same | unchanged |
| `src/core/settings.js` | same | `hinge-*` storage keys; graphics tier removed; flash-strength setting added |
| `src/entities/actor.js` | same | navigation removed; reads the active collision pointer |
| `src/entities/player.js` | same | SECOND HAND tuning (§13.2: 5.4/8.8 m/s, air accel 4, jump 6.0, 0.1 s coyote time, 0.7 s slide 11.5→4.5, fall-speed FOV); shift FOV spring and pitch bump added; overcharge, revive and regen removed |
| `src/world/collision.js` | same | per-instance bounds, optional ground, `tl` and `id` on boxes, `overlaps()` |
| `src/render/pipeline.js` | same | grade uniforms `timeline`, `shiftFlash`, `caBoost`, `threads`; adaptive quality ladder removed |
| `src/render/warmup.js` | same | warms all layers; stand-ins removed |
| `src/render/viewmodel.js` | same | placeholder materials; skinned MakeHuman arms (`viewmodel-arms.glb`); Hinge cuff, `hingeKick`, `denyJolt`; overcharge aura removed |
| `src/render/fx.js` | same | kept particles, tracers, decals (per-layer), sparks, dust and casings |
| `src/render/builder.js` | same | unchanged |
| `src/core/audio.js` | same | gun, foley and hit recipes kept; shift, deny and ambience beds added |
| `src/ui/hud.js`, `src/ui/style.css` | same | crosshair, hitmarker tiers and damage numbers kept; minimap, compass, feed and so on removed |
| `src/main.js` | same | the loop shape and 50 ms dt clamp kept; everything online, profile and wallet removed |

**Stripped entirely**: networking (`src/net/*`), profile, wallet and Supabase (`src/profile/*`), world generation, districts, graffiti and the core, enemies and waves, `music.js`, touch controls, and BVS menus and branding.

## Verification (what was run)

- `npm install && npm run build` succeed.
- `npm run preview` serves `dist/` at `/hinge/` (curl returns HTTP 200).
- Headless Chrome (SwiftShader) with puppeteer-core, run from a tools folder outside the repo. It:
  - takes screenshots in THEN and NOW;
  - checks for **no console errors**;
  - checks 0-frame input→swap on unbuffered presses;
  - checks momentum (velocity, `vy`, aim, recoil, ADS, slide and reload are identical across a swap);
  - checks a denial on the pad (with the ghost shown and a 0.35 s lock);
  - checks a clearance push of 0.53 m out of a pillar;
  - checks that a buffered press fires after the lockout;
  - checks that the shader program count is unchanged by shifting;
  - runs a spam test;
  - runs a **route bot** that drives `Game.update` with synthetic input through door, stair, terrace and bridge.

## Known gaps and next steps (F3+)

- **F3 Echo sense** isn't built: you can't hear the other timeline yet. That's a 600 Hz lowpass and −12 dB `out()` path with a 40 ms slapback. Clearance and denial are already done.
- **Music**: BVS `music.js` wasn't ported. The shift ducks the ambience beds instead of a music bank. The dual-bank adaptive music (F8) and its 15 ms bank swap are still to come.
- **Audio tail** is a filtered noise burst coloured like the timeline you left, not a real 250 ms snapshot of that timeline's mix.
- **No enemies, health, damage or hit-stop** yet (F4 combat slice, F9).
- **No ceiling collision.** As in BVS, the collision is a cylinder against AABBs, with no head bump.
- **Adaptive quality** from BVS was removed. Frame-time budgets on real hardware haven't been measured. The 100 shifts in 60 s gate was only exercised in software GL with a shortened run.
- **Superposition** (F12), causality (F6), Echoes (F7), mantle (F5) and the vehicle aren't started.
- **Readability tests** (§4.2: the 150 ms screenshot test and the eyes-closed audio test) still need human testers.
- **Photosensitivity**: a slider exists, but there's no "reduced flashing" preset yet.

## Credits / Third-party assets

- **First-person arms** (`public/models/viewmodel-arms.glb`): both forearms and hands
  from the **MakeHuman base mesh**, generated in Blender by **MPFB 2.0.18** (build 20261207)
  with the bundled game-engine skeleton. Only assets bundled with MPFB were used. No CC-BY
  pack from the MakeHuman asset repositories was downloaded.
  - Tool: <https://extensions.blender.org/add-ons/mpfb/> (addon is GPL-3.0-or-later; not shipped)
  - Download used to generate the mesh: <https://files.makehumancommunity.org/plugins/mpfb2-latest.zip>
  - Why the mesh is CC0: MakeHuman's bundled assets (base mesh, targets, the game-engine rig)
    are CC0, and the project states that exports are CC0.
    License text: <https://github.com/makehumancommunity/makehuman/blob/master/LICENSE.md>
    (section C, bundled assets; section D, output). Same statement:
    <https://static.makehumancommunity.org/makehuman/faq/can_i_sell_models_created_with_makehuman.html>
    and <https://static.makehumancommunity.org/makehuman/faq/are_makehuman_files_free.html>.
    Deed: <https://creativecommons.org/publicdomain/zero/1.0/>.
  - What is used: a male young-adult body, cut to two short forearms and hands, with the
    game-engine skeleton (three bones on every finger, including the thumb) and its skin weights.
  - Changes, all in `tools/blender/build_viewmodel.py`: the arms are placed on this repo's rifle,
    posed with IK so the trigger hand closes on the pistol grip and the support hand closes on
    the handguard (and on the magazine during reload), and baked to idle, fire, reload,
    reload_empty, ads and draw. A knuckle pad, finger panels, a wrist strap and a sleeve cuff
    are extra skinned geometry. A high-poly pass (joint creases, knuckle bulges, one subdivision)
    is baked to a tangent normal and an AO map and composited onto the PBR textures below.
    The glTF is uncompressed (no Draco/meshopt), so it needs no decoder.
  - Other CC0 rigged FPS arms were checked and not used. WRAD Arms
    (<https://wriks.itch.io/wrad-arms>, CC0) and PSX First Person Arms
    (<https://drillimpact.itch.io/psx-first-person-arms-free>, CC0) are low-poly retro meshes
    (about 1200 triangles, 512² hand-painted textures). Quaternius's glove on poly.pizza is CC0
    but a single unrigged mitten. They read more cartoon than this mesh, so the MakeHuman
    base stayed.
- **Glove leather** (`brown_leather`, packed into the glTF): CC0 PBR scan by Rob Tuytel,
  Poly Haven. <https://polyhaven.com/a/brown_leather> —
  <https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/brown_leather/brown_leather_albedo_1k.jpg>
  plus the matching `nor_gl` and `rough` 1K JPEGs. License: CC0.
- **Sleeve canvas** (`hessian_230`, packed into the glTF): CC0 PBR hessian by Rob Tuytel,
  Poly Haven, tinted ranger green. <https://polyhaven.com/a/hessian_230> —
  <https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/hessian_230/hessian_230_diff_1k.jpg>
  plus the matching `nor_gl` and `rough` 1K JPEGs. License: CC0.
- **Viewmodel rifle** (`public/models/rifle.glb`, `rifle-ao.jpg`): the "Sexton" carbine, an
  original design (no real-world model, brand or logo), built procedurally by
  `tools/build-rifle-v4.py` (Blender as a Python module): extruded and intersected profiles,
  boolean cuts (M-LOK-style slots, ejection port, magwell, compensator ports), angle-limited
  bevels and weighted normals, plus a baked atlas (AO, edge-wear mask, cavity). Original work,
  released with this repo; no third-party asset is used. PBR materials and the procedural
  detail normals (cerakote orange peel, brushed steel, polymer grain, grip stipple) are made in
  `src/render/rifle.js`.
- **Wordmark typeface**: *Barlow Semi Condensed* (Medium, SemiBold) by Jeremy Tribby,
  © 2017 The Barlow Project Authors (<https://github.com/jpt/barlow>), licensed under the
  **SIL Open Font License 1.1**. Subsetted WOFF files and the license text are in `src/ui/fonts/`.
