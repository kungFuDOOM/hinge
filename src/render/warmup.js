/*
 * Adapted from BVS src/render/warmup.js: compile every program behind the loading screen,
 * then draw one frame with everything visible and nothing culled (which also builds shadow
 * and post programs and uploads geometry/textures), then put it all back.
 *
 * HINGE: the camera has ALL layers enabled while warming, so BOTH timelines (and the shared
 * ghost / FX / decal pools) are compiled and uploaded before play. The first shift is
 * therefore a mask flip on already-resident programs and buffers: no compile, no upload.
 */
export async function warmUp({ pipeline, fx, timeout = 6000 }) {
  const { renderer, scene, camera, viewScene, viewCamera } = pipeline;
  const mask = camera.layers.mask;
  let timer;
  const t0 = performance.now();
  try {
    camera.layers.enableAll();
    scene.updateMatrixWorld(true);
    viewScene.updateMatrixWorld(true);
    renderer.setRenderTarget(pipeline.composer.readBuffer);
    const compile = (s, c) => (renderer.compileAsync ? renderer.compileAsync(s, c) : renderer.compile(s, c));
    const jobs = [compile(scene, camera), compile(viewScene, viewCamera)];
    renderer.setRenderTarget(null);
    const ready = await Promise.race([
      Promise.all(jobs).then(() => true),
      new Promise((ok) => { timer = setTimeout(ok, timeout, false); }),
    ]);
    drawEverything(pipeline, fx);
    return { ms: performance.now() - t0, compiledInTime: ready, programs: renderer.info.programs?.length ?? 0 };
  } catch (err) {
    console.warn('Shader warm-up skipped:', err);
    return { ms: performance.now() - t0, error: String(err) };
  } finally {
    clearTimeout(timer);
    renderer.setRenderTarget(null);
    camera.layers.mask = mask;
  }
}

function drawEverything(pipeline, fx) {
  const saved = [];
  for (const root of [pipeline.scene, pipeline.viewScene]) root.traverse((o) => saved.push([o, o.visible, o.frustumCulled]));
  const pools = fx.pools.map((p) => p.mesh.geometry);
  const counts = pools.map((g) => g.instanceCount);
  try {
    for (const [o] of saved) { o.visible = true; o.frustumCulled = false; }
    for (const g of pools) g.instanceCount = 1;
    pipeline.uniforms.threads.value = 1; // same program either way; just exercises the branch
    pipeline.render(0, true);
  } finally {
    pools.forEach((g, i) => { g.instanceCount = counts[i]; });
    pipeline.uniforms.threads.value = 0;
    for (const [o, visible, culled] of saved) { o.visible = visible; o.frustumCulled = culled; }
  }
}
