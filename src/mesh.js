// Mesh processing: welding, surface detection, adaptive subdivision,
// boundary distance and normals. Pure functions on typed arrays so they can
// be unit tested under Node without a browser.

/** Weld a non-indexed triangle soup (Float32Array of xyz per corner). */
export function weld(soup, tolerance = 1e-4) {
  const n = soup.length / 3;
  const inv = 1 / tolerance;
  const map = new Map();
  const pos = [];
  const idx = new Uint32Array(n);
  let next = 0;
  for (let i = 0; i < n; i++) {
    const x = soup[i * 3], y = soup[i * 3 + 1], z = soup[i * 3 + 2];
    const key = Math.round(x * inv) + ',' + Math.round(y * inv) + ',' + Math.round(z * inv);
    let id = map.get(key);
    if (id === undefined) {
      id = next++;
      map.set(key, id);
      pos.push(x, y, z);
    }
    idx[i] = id;
  }
  // Drop degenerate triangles (two corners welded together).
  const tris = [];
  const orig = [];
  for (let t = 0; t < n / 3; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    if (a !== b && b !== c && c !== a) { tris.push(a, b, c); orig.push(t); }
  }
  // triOrig: index of each kept triangle in the input soup.
  return { positions: new Float64Array(pos), indices: new Uint32Array(tris), triOrig: Uint32Array.from(orig) };
}

export function faceNormals(positions, indices) {
  const nt = indices.length / 3;
  const out = new Float32Array(nt * 3);
  const areas = new Float32Array(nt);
  for (let t = 0; t < nt; t++) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    areas[t] = len / 2;
    if (len > 0) { nx /= len; ny /= len; nz /= len; }
    out[t * 3] = nx; out[t * 3 + 1] = ny; out[t * 3 + 2] = nz;
  }
  return { normals: out, areas };
}

const ekey = (a, b, nv) => (a < b ? a * nv + b : b * nv + a);

/** Map from edge key to up to two adjacent triangles (third+ are ignored). */
function edgeFaces(indices, nv) {
  const m = new Map();
  const nt = indices.length / 3;
  for (let t = 0; t < nt; t++) {
    for (let e = 0; e < 3; e++) {
      const a = indices[t * 3 + e], b = indices[t * 3 + ((e + 1) % 3)];
      const k = ekey(a, b, nv);
      const v = m.get(k);
      if (v === undefined) m.set(k, [t]);
      else v.push(t);
    }
  }
  return m;
}

/**
 * Group triangles into "surfaces": connected regions whose neighbouring
 * face normals differ by less than angleDeg. Returns Int32Array surface id
 * per triangle, and the surface count.
 */
export function detectSurfaces(positions, indices, angleDeg = 30) {
  const nv = positions.length / 3;
  const nt = indices.length / 3;
  const { normals } = faceNormals(positions, indices);
  const cosT = Math.cos((angleDeg * Math.PI) / 180);
  const edges = edgeFaces(indices, nv);
  const surf = new Int32Array(nt).fill(-1);
  let count = 0;
  const stack = [];
  for (let s = 0; s < nt; s++) {
    if (surf[s] !== -1) continue;
    surf[s] = count;
    stack.push(s);
    while (stack.length) {
      const t = stack.pop();
      for (let e = 0; e < 3; e++) {
        const a = indices[t * 3 + e], b = indices[t * 3 + ((e + 1) % 3)];
        const fs = edges.get(ekey(a, b, nv));
        if (!fs || fs.length !== 2) continue; // open or non-manifold edge: stop
        const o = fs[0] === t ? fs[1] : fs[0];
        if (surf[o] !== -1) continue;
        const d = normals[t * 3] * normals[o * 3] + normals[t * 3 + 1] * normals[o * 3 + 1] + normals[t * 3 + 2] * normals[o * 3 + 2];
        if (d >= cosT) { surf[o] = count; stack.push(o); }
      }
    }
    count++;
  }
  return { surfaceOf: surf, count };
}

/**
 * Undirected edge table on typed arrays. A Map keyed by a·n+b is slow once
 * keys pass 2^31 (meshes over ~46k vertices), because V8 then boxes them as
 * doubles; at millions of edges that dominated re-meshing time. Entries keep
 * insertion order, so code iterating them behaves exactly like iterating a
 * Map's keys.
 */
class EdgeTable {
  constructor(expected) {
    let cap = 16;
    while (cap < expected * 2) cap *= 2;
    this.mask = cap - 1;
    this.slots = new Int32Array(cap).fill(-1); // slot -> entry index
    this.a = new Uint32Array(Math.max(16, expected));
    this.b = new Uint32Array(Math.max(16, expected));
    this.size = 0;
  }
  static hash(a, b) { return (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77)) >>> 0; }
  /** Entry index of edge a-b, or -1. */
  find(a, b) {
    if (a > b) { const t = a; a = b; b = t; }
    for (let i = EdgeTable.hash(a, b) & this.mask; ; i = (i + 1) & this.mask) {
      const e = this.slots[i];
      if (e < 0) return -1;
      if (this.a[e] === a && this.b[e] === b) return e;
    }
  }
  /** Entry index of edge a-b, adding it if new. */
  add(a, b) {
    if (a > b) { const t = a; a = b; b = t; }
    for (let i = EdgeTable.hash(a, b) & this.mask; ; i = (i + 1) & this.mask) {
      const e = this.slots[i];
      if (e < 0) {
        if (this.size === this.a.length) this.growEntries();
        const n = this.size++;
        this.a[n] = a; this.b[n] = b; this.slots[i] = n;
        if (this.size * 2 > this.mask + 1) this.rehash();
        return n;
      }
      if (this.a[e] === a && this.b[e] === b) return e;
    }
  }
  growEntries() {
    const n = this.a.length * 2;
    const na = new Uint32Array(n); na.set(this.a); this.a = na;
    const nb = new Uint32Array(n); nb.set(this.b); this.b = nb;
  }
  rehash() {
    const cap = (this.mask + 1) * 2;
    this.mask = cap - 1;
    this.slots = new Int32Array(cap).fill(-1);
    for (let e = 0; e < this.size; e++) {
      let i = EdgeTable.hash(this.a[e], this.b[e]) & this.mask;
      while (this.slots[i] >= 0) i = (i + 1) & this.mask;
      this.slots[i] = e;
    }
  }
}

/**
 * Conforming adaptive subdivision. The longest edge of each selected triangle,
 * when longer than targetLen, is split at its midpoint; every triangle touching a split edge
 * (selected or not) is re-triangulated, so the mesh stays watertight with no
 * T-junctions. Repeats until all selected edges are short enough or the
 * triangle budget is reached.
 */
export function subdivide(positions, indices, triSel, triSurf, targetLen, maxTris = 3_000_000, maxIter = 80) {
  let pos = positions;
  let nVerts = pos.length / 3;
  let idx = indices;
  let sel = triSel;
  let surf = triSurf;
  let limited = false;
  const t2 = targetLen * targetLen;

  const grow = (need) => {
    if (need * 3 <= pos.length && pos !== positions) return;
    const np = new Float64Array(Math.max(need * 3, Math.ceil(pos.length * 1.6)));
    np.set(pos.subarray(0, nVerts * 3));
    pos = np;
  };

  for (let iter = 0; iter < maxIter; iter++) {
    const nt = idx.length / 3;
    let nSel = 0;
    for (let t = 0; t < nt; t++) nSel += sel[t] ? 1 : 0;
    const edges = new EdgeTable(nSel);
    let lens = new Float64Array(Math.max(16, nSel));
    let nSelTris = 0;
    let marked = 0;
    for (let t = 0; t < nt; t++) {
      if (!sel[t]) continue;
      nSelTris++;
      // Longest-edge bisection: only the longest edge of a triangle is
      // marked, which keeps triangles well shaped (no thin slivers that
      // multiply the triangle count).
      let best = -1, bestL = t2;
      for (let e = 0; e < 3; e++) {
        const a = idx[t * 3 + e], b = idx[t * 3 + ((e + 1) % 3)];
        const dx = pos[a * 3] - pos[b * 3], dy = pos[a * 3 + 1] - pos[b * 3 + 1], dz = pos[a * 3 + 2] - pos[b * 3 + 2];
        const l = dx * dx + dy * dy + dz * dz;
        if (l > bestL) { bestL = l; best = e; }
      }
      if (best >= 0) {
        const before = edges.size;
        const k = edges.add(idx[t * 3 + best], idx[t * 3 + ((best + 1) % 3)]);
        if (edges.size > before) {
          if (k >= lens.length) { const nl = new Float64Array(lens.length * 2); nl.set(lens); lens = nl; }
          lens[k] = bestL;
          marked++;
        }
      }
    }
    if (marked === 0) break;
    // Midpoint vertex per marked edge; -1 = edge not split this pass.
    const mid = new Int32Array(edges.size);
    if (nt + marked * 2 > maxTris) {
      // Over budget: split only the longest edges that still fit, so the
      // worst (longest, thinnest) triangles are refined first and the
      // budget is spent evenly instead of stopping a whole level short.
      limited = true;
      const allowed = Math.floor((maxTris - nt) / 2);
      if (allowed < Math.max(16, marked * 0.01)) break;
      // Stable sort by length (longest first), like the Map version it replaces.
      const order = Array.from({ length: edges.size }, (_, e) => e).sort((x, y) => lens[y] - lens[x]);
      for (let i = allowed; i < order.length; i++) mid[order[i]] = -1;
      marked = Math.min(marked, allowed);
    }

    grow(nVerts + marked);
    for (let e = 0; e < edges.size; e++) {
      if (mid[e] === -1) continue;
      const a = edges.a[e], b = edges.b[e];
      const v = nVerts++;
      pos[v * 3] = (pos[a * 3] + pos[b * 3]) / 2;
      pos[v * 3 + 1] = (pos[a * 3 + 1] + pos[b * 3 + 1]) / 2;
      pos[v * 3 + 2] = (pos[a * 3 + 2] + pos[b * 3 + 2]) / 2;
      mid[e] = v;
    }
    const midOf = (a, b) => { const e = edges.find(a, b); return e < 0 ? -1 : mid[e]; };

    const out = new Uint32Array(nt * 12);
    const oSel = new Uint8Array(nt * 4);
    const oSurf = new Int32Array(nt * 4);
    let o = 0;
    const push = (a, b, c, s, f) => { out[o * 3] = a; out[o * 3 + 1] = b; out[o * 3 + 2] = c; oSel[o] = s; oSurf[o] = f; o++; };
    const d2 = (a, b) => {
      const dx = pos[a * 3] - pos[b * 3], dy = pos[a * 3 + 1] - pos[b * 3 + 1], dz = pos[a * 3 + 2] - pos[b * 3 + 2];
      return dx * dx + dy * dy + dz * dz;
    };
    const v = new Uint32Array(3), m = new Int32Array(3); // reused per triangle
    for (let t = 0; t < nt; t++) {
      v[0] = idx[t * 3]; v[1] = idx[t * 3 + 1]; v[2] = idx[t * 3 + 2];
      m[0] = midOf(v[0], v[1]); m[1] = midOf(v[1], v[2]); m[2] = midOf(v[2], v[0]);
      const s = sel[t], f = surf[t];
      const cnt = (m[0] >= 0) + (m[1] >= 0) + (m[2] >= 0);
      if (cnt === 0) { push(v[0], v[1], v[2], s, f); continue; }
      if (cnt === 3) {
        push(v[0], m[0], m[2], s, f);
        push(m[0], v[1], m[1], s, f);
        push(m[2], m[1], v[2], s, f);
        push(m[0], m[1], m[2], s, f);
        continue;
      }
      if (cnt === 1) {
        const r = m[0] >= 0 ? 0 : m[1] >= 0 ? 1 : 2; // rotate so split edge is a-b
        const a = v[r], b = v[(r + 1) % 3], c = v[(r + 2) % 3], mm = m[r];
        push(a, mm, c, s, f);
        push(mm, b, c, s, f);
        continue;
      }
      // cnt === 2: rotate so the unsplit edge is c-a (split edges a-b, b-c)
      const r = m[2] < 0 ? 0 : m[0] < 0 ? 1 : 2;
      const a = v[r], b = v[(r + 1) % 3], c = v[(r + 2) % 3];
      const m1 = m[r], m2 = m[(r + 1) % 3];
      push(m1, b, m2, s, f);
      if (d2(a, m2) <= d2(m1, c)) { push(a, m1, m2, s, f); push(a, m2, c, s, f); }
      else { push(a, m1, c, s, f); push(m1, m2, c, s, f); }
    }
    idx = out.slice(0, o * 3);
    sel = oSel.slice(0, o);
    surf = oSurf.slice(0, o);
  }
  return { positions: pos.slice(0, nVerts * 3), indices: idx, triSel: sel, triSurf: surf, limited };
}

/**
 * For each vertex: whether it lies in the selected region, its displacement
 * direction (area-weighted normal of incident selected triangles), and its
 * geodesic-ish distance (along mesh edges) to the selection boundary.
 */
export function regionInfo(positions, indices, triSel) {
  const nv = positions.length / 3;
  const nt = indices.length / 3;
  const inSel = new Uint8Array(nv);
  const inUnsel = new Uint8Array(nv);
  const normals = new Float32Array(nv * 3);
  const fn = faceNormals(positions, indices);
  for (let t = 0; t < nt; t++) {
    const w = fn.areas[t];
    for (let e = 0; e < 3; e++) {
      const v = indices[t * 3 + e];
      if (triSel[t]) {
        inSel[v] = 1;
        normals[v * 3] += fn.normals[t * 3] * w;
        normals[v * 3 + 1] += fn.normals[t * 3 + 1] * w;
        normals[v * 3 + 2] += fn.normals[t * 3 + 2] * w;
      } else inUnsel[v] = 1;
    }
  }
  for (let v = 0; v < nv; v++) {
    const l = Math.hypot(normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]);
    if (l > 0) { normals[v * 3] /= l; normals[v * 3 + 1] /= l; normals[v * 3 + 2] /= l; }
  }

  // Boundary: vertex shared with an unselected triangle, or on an open edge
  // of the selection.
  const boundary = new Uint8Array(nv);
  let nSel = 0;
  for (let t = 0; t < nt; t++) nSel += triSel[t] ? 1 : 0;
  const edges = new EdgeTable(nSel * 2);
  let uses = new Uint8Array(Math.max(16, nSel * 2));
  for (let t = 0; t < nt; t++) {
    if (!triSel[t]) continue;
    for (let e = 0; e < 3; e++) {
      const k = edges.add(indices[t * 3 + e], indices[t * 3 + ((e + 1) % 3)]);
      if (k >= uses.length) { const nu = new Uint8Array(uses.length * 2); nu.set(uses); uses = nu; }
      if (uses[k] < 255) uses[k]++;
    }
  }
  const ne = edges.size, EA = edges.a, EB = edges.b;
  for (let e = 0; e < ne; e++) if (uses[e] === 1) { boundary[EA[e]] = 1; boundary[EB[e]] = 1; }
  for (let v = 0; v < nv; v++) if (inSel[v] && inUnsel[v]) boundary[v] = 1;

  // CSR adjacency over selected-triangle edges.
  const deg = new Uint32Array(nv + 1);
  for (let e = 0; e < ne; e++) { deg[EA[e]]++; deg[EB[e]]++; }
  const start = new Uint32Array(nv + 1);
  for (let v = 0; v < nv; v++) start[v + 1] = start[v] + deg[v];
  const fill = start.slice(0, nv);
  const adj = new Uint32Array(start[nv]);
  const len = new Float32Array(start[nv]);
  for (let e = 0; e < ne; e++) {
    const a = EA[e], b = EB[e];
    const l = Math.hypot(positions[a * 3] - positions[b * 3], positions[a * 3 + 1] - positions[b * 3 + 1], positions[a * 3 + 2] - positions[b * 3 + 2]);
    adj[fill[a]] = b; len[fill[a]++] = l;
    adj[fill[b]] = a; len[fill[b]++] = l;
  }

  // Dijkstra from all boundary vertices.
  const dist = new Float32Array(nv).fill(Infinity);
  const src = new Int32Array(nv).fill(-1); // nearest boundary vertex
  const heap = new MinHeap(nv);
  for (let v = 0; v < nv; v++) if (boundary[v]) { dist[v] = 0; src[v] = v; heap.push(v, 0); }
  while (heap.size) {
    const v = heap.pop(), d = heap.popped;
    if (d > dist[v]) continue;
    for (let i = start[v]; i < start[v + 1]; i++) {
      const u = adj[i], nd = d + len[i];
      if (nd < dist[u]) { dist[u] = nd; src[u] = src[v]; heap.push(u, nd); }
    }
  }
  // Path length along mesh edges zig-zags on a grid, which shows as ripples
  // in the falloff. Use the straight-line distance to the nearest border
  // vertex instead: start from the one the path search found, then let each
  // vertex try its neighbours' border vertices (a few sweeps). The path
  // length still bounds it from below by a third, so distances stay honest
  // around tight bends.
  const e2 = (v, s) => {
    const dx = positions[v * 3] - positions[s * 3], dy = positions[v * 3 + 1] - positions[s * 3 + 1], dz = positions[v * 3 + 2] - positions[s * 3 + 2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  };
  const eu = new Float32Array(nv).fill(Infinity);
  for (let v = 0; v < nv; v++) if (src[v] >= 0) eu[v] = e2(v, src[v]);
  for (let sweep = 0; sweep < 3; sweep++) {
    for (let v = 0; v < nv; v++) {
      if (src[v] < 0 || boundary[v]) continue;
      for (let i = start[v]; i < start[v + 1]; i++) {
        const s2 = src[adj[i]];
        if (s2 < 0 || s2 === src[v]) continue;
        const d2 = e2(v, s2);
        if (d2 < eu[v]) { eu[v] = d2; src[v] = s2; }
      }
    }
  }
  for (let v = 0; v < nv; v++) if (src[v] >= 0) dist[v] = Math.max(eu[v], dist[v] * 0.66);
  return { inSel, boundary, normals, dist, rawDist: dist, src };
}

class MinHeap {
  constructor(cap) { this.ids = new Uint32Array(cap * 2 + 16); this.keys = new Float32Array(cap * 2 + 16); this.size = 0; }
  push(id, key) {
    if (this.size >= this.ids.length) {
      const ni = new Uint32Array(this.ids.length * 2); ni.set(this.ids); this.ids = ni;
      const nk = new Float32Array(this.keys.length * 2); nk.set(this.keys); this.keys = nk;
    }
    let i = this.size++;
    const ids = this.ids, keys = this.keys;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      ids[i] = ids[p]; keys[i] = keys[p]; i = p;
    }
    ids[i] = id; keys[i] = key;
  }
  pop() {
    const ids = this.ids, keys = this.keys;
    const rid = ids[0], rk = keys[0];
    const lid = ids[--this.size], lk = keys[this.size];
    let i = 0;
    const n = this.size;
    while (true) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && keys[c + 1] < keys[c]) c++;
      if (keys[c] >= lk) break;
      ids[i] = ids[c]; keys[i] = keys[c]; i = c;
    }
    ids[i] = lid; keys[i] = lk;
    this.popped = rk; // key of the returned id (avoids allocating a pair per pop)
    return rid;
  }
}
