import * as THREE from 'three';

/*
 * One level of Loop subdivision for an indexed, skinned BufferGeometry (load time, ~10 ms for
 * the arms). Topology is taken from positions welded across UV seams, so the surface stays closed
 * and seams stay where they were. Positions follow the Loop rules (boundary edges use the curve
 * rule, so the cut at the shoulder stays put); uv / skin weights / any extra attribute are
 * interpolated at edge midpoints; skin weights keep the four largest influences. Normals are
 * rebuilt smooth from the welded topology, so there is no shading crease at UV seams.
 */
export function loopSubdivide(src) {
  const pos = src.attributes.position, n = pos.count;
  const idx = src.index.array;
  // weld by quantised position (0.01 mm)
  const wid = new Int32Array(n), keyOf = new Map(), wpos = [];
  for (let i = 0; i < n; i++) {
    const k = `${Math.round(pos.getX(i) * 1e5)},${Math.round(pos.getY(i) * 1e5)},${Math.round(pos.getZ(i) * 1e5)}`;
    let w = keyOf.get(k);
    if (w === undefined) { w = wpos.length / 3; keyOf.set(k, w); wpos.push(pos.getX(i), pos.getY(i), pos.getZ(i)); }
    wid[i] = w;
  }
  const W = wpos.length / 3;
  // welded edges: key -> { a, b, opp: [c, d], count }
  const edges = new Map(), ekey = (a, b) => (a < b ? a * W + b : b * W + a);
  const nbr = Array.from({ length: W }, () => new Set());
  for (let t = 0; t < idx.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = wid[idx[t + e]], b = wid[idx[t + ((e + 1) % 3)]], c = wid[idx[t + ((e + 2) % 3)]];
      const k = ekey(a, b);
      let E = edges.get(k);
      if (!E) edges.set(k, (E = { a, b, opp: [] }));
      E.opp.push(c);
      nbr[a].add(b); nbr[b].add(a);
    }
  }
  const boundary = new Uint8Array(W), bnbr = Array.from({ length: W }, () => []);
  for (const E of edges.values()) if (E.opp.length === 1) { boundary[E.a] = boundary[E.b] = 1; bnbr[E.a].push(E.b); bnbr[E.b].push(E.a); }
  const P = (w, j) => wpos[w * 3 + j];
  // even (original) vertices
  const even = new Float32Array(W * 3);
  for (let w = 0; w < W; w++) {
    for (let j = 0; j < 3; j++) {
      if (boundary[w]) {
        const bn = bnbr[w];
        even[w * 3 + j] = bn.length === 2 ? 0.75 * P(w, j) + 0.125 * (P(bn[0], j) + P(bn[1], j)) : P(w, j);
      } else {
        const nb = nbr[w], k = nb.size, beta = k === 3 ? 3 / 16 : 3 / (8 * k);
        let s = 0;
        for (const v of nb) s += P(v, j);
        even[w * 3 + j] = (1 - k * beta) * P(w, j) + beta * s;
      }
    }
  }
  const odd = (a, b) => {
    const E = edges.get(ekey(a, b)), o = [0, 0, 0];
    for (let j = 0; j < 3; j++) {
      o[j] = E.opp.length === 2 ? 0.375 * (P(a, j) + P(b, j)) + 0.125 * (P(E.opp[0], j) + P(E.opp[1], j)) : 0.5 * (P(a, j) + P(b, j));
    }
    return o;
  };
  // new vertices: originals keep their index, one new vertex per unwelded corner pair
  const names = Object.keys(src.attributes).filter((k) => k !== 'position' && k !== 'normal');
  const out = { position: [] };
  for (const k of names) out[k] = [];
  for (let i = 0; i < n; i++) {
    const w = wid[i];
    out.position.push(even[w * 3], even[w * 3 + 1], even[w * 3 + 2]);
    for (const k of names) { const A = src.attributes[k]; for (let j = 0; j < A.itemSize; j++) out[k].push(A.getComponent(i, j)); }
  }
  const mids = new Map();
  let count = n;
  const mid = (i, j) => {
    const k = i < j ? i * n + j : j * n + i;
    let m = mids.get(k);
    if (m !== undefined) return m;
    m = count++;
    mids.set(k, m);
    out.position.push(...odd(wid[i], wid[j]));
    for (const name of names) {
      const A = src.attributes[name];
      if (name === 'skinIndex' || name === 'skinWeight') continue;
      for (let c = 0; c < A.itemSize; c++) out[name].push((A.getComponent(i, c) + A.getComponent(j, c)) / 2);
    }
    if (src.attributes.skinIndex) {
      const SI = src.attributes.skinIndex, SW = src.attributes.skinWeight, acc = new Map();
      for (const v of [i, j]) for (let c = 0; c < 4; c++) {
        const wgt = SW.getComponent(v, c);
        if (wgt > 0) acc.set(SI.getComponent(v, c), (acc.get(SI.getComponent(v, c)) || 0) + wgt / 2);
      }
      const top = [...acc.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4);
      while (top.length < 4) top.push([0, 0]);
      const sum = top.reduce((s, x) => s + x[1], 0) || 1;
      for (const [bi, bw] of top) { out.skinIndex.push(bi); out.skinWeight.push(bw / sum); }
    }
    return m;
  };
  const tris = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
    tris.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(out.position, 3));
  for (const k of names) {
    const A = src.attributes[k];
    const arr = k === 'skinIndex' ? new Uint16Array(out[k]) : new Float32Array(out[k]);
    g.setAttribute(k, new THREE.BufferAttribute(arr, A.itemSize, k === 'skinIndex' ? false : A.normalized));
  }
  g.setIndex(count > 65535 ? new THREE.Uint32BufferAttribute(tris, 1) : new THREE.Uint16BufferAttribute(tris, 1));
  smoothNormals(g);
  return g;
}

/** Area-weighted vertex normals averaged over coincident positions (no seam creases). */
export function smoothNormals(g) {
  const pos = g.attributes.position, n = pos.count, idx = g.index.array;
  const keyOf = new Map(), wid = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const k = `${Math.round(pos.getX(i) * 1e5)},${Math.round(pos.getY(i) * 1e5)},${Math.round(pos.getZ(i) * 1e5)}`;
    let w = keyOf.get(k);
    if (w === undefined) keyOf.set(k, (w = keyOf.size));
    wid[i] = w;
  }
  const acc = new Float32Array(keyOf.size * 3);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  for (let t = 0; t < idx.length; t += 3) {
    a.fromBufferAttribute(pos, idx[t]); b.fromBufferAttribute(pos, idx[t + 1]); c.fromBufferAttribute(pos, idx[t + 2]);
    e1.subVectors(b, a); e2.subVectors(c, a); e1.cross(e2);
    for (let k = 0; k < 3; k++) { const w = wid[idx[t + k]] * 3; acc[w] += e1.x; acc[w + 1] += e1.y; acc[w + 2] += e1.z; }
  }
  const nrm = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const w = wid[i] * 3, l = Math.hypot(acc[w], acc[w + 1], acc[w + 2]) || 1;
    nrm[i * 3] = acc[w] / l; nrm[i * 3 + 1] = acc[w + 1] / l; nrm[i * 3 + 2] = acc[w + 2] / l;
  }
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
}
