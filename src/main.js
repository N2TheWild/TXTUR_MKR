import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { computeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import { weld, detectSurfaces, subdivide, regionInfo, faceNormals } from './mesh.js';
import { smoothFalloffDistance, selectionSamples } from './edgesmooth.js';
import { triangleAdjacency, triangleCentroids, floodSelect, growShrink, dilateByDistance, cleanSelectionEdge, remapSelection } from './select.js';
import { editHeight, prepareTile, refinePeriod, analyze, preset, toRGBA, greyFromPixels, downsampleArea, buildPyramid } from './texture.js';
import { decode as decodePng } from 'fast-png';
import { displace, projectionFrame, resolveProjection } from './displace.js';
import { makeTiler } from './tiling.js';
import { zipStore } from './zip.js';
import { PATTERN_KEYS, listPatterns, getPattern, putPattern, deletePattern, packMap, unpackMap, patternZip, patternFromZip } from './patterns.js';
import { readStep } from './step.js';
import { createCreator } from './creator.js';
import { buildExport, checkMesh, writeBinarySTL, writeAsciiSTL, estimateSize } from './export.js';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- settings
const DEFAULTS = {
  stepLinear: 0.01, stepAngular: 5, useCadFaces: true,
  marqueeShape: 'rect', marqueeThrough: false, marqueeCurve: true, falloffPos: 'inside', falloffStop: true, edgeSmooth: 1,
  seamless: false, seamBlend: 0.15, cropL: 0, cropR: 0, cropT: 0, cropB: 0, black: 0, white: 1, gamma: 1, blur: 0, invert: false, channel: 'luma',
  projection: 'auto', fitWrap: true, autoRes: true, imgMax: 4096, cubic: true, antiAlias: true, imgPpi: 300, ppiScale: false, tileOffset: 0, offsetDir: 'rows', overlap: 0, jitter: 0, mirror: false,
  selMode: 'surface', creaseAngle: 30, cutoffAngle: 25, brushRadius: 3, brushLimit: false, brushStopEdges: true, selDetail: 0, scale: 10, aspect: 1, rotation: 0, offsetU: 0, offsetV: 0, blendSharpness: 4,
  height: 0.6, midlevel: 0, falloff: 2, falloffCurve: 'smooth', resolution: 0.5,
  lightAz: 40, lightEl: 45, lightInt: 2.6, ambient: 0.55, lightFollow: false, shadows: true, matColor: '#c9ccd1',
};
const params = { ...DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem('txtur-params') || '{}');
  // v2 defaults: smart tiling and auto projection/resolution on.
  if (!saved.v2) Object.assign(saved, { projection: 'auto', fitWrap: true, autoRes: true, v2: true });
  // v3: seam blend moved to the tiling stage and is off unless chosen there.
  if (!saved.v3) Object.assign(saved, { seamless: false, v3: true });
  Object.assign(params, saved);
} catch { /* ignore */ }
params.v2 = true;
params.v3 = true;
let editedMap = null;   // height map after step 1 (crop, levels…), before tiling
const saveParams = () => { try { localStorage.setItem('txtur-params', JSON.stringify(params)); } catch { /* storage unavailable */ } };

const HEIGHT_KEYS = new Set(['cropL', 'cropR', 'cropT', 'cropB', 'seamless', 'seamBlend', 'black', 'white', 'gamma', 'blur', 'invert']);
const DISP_KEYS = new Set(['projection', 'scale', 'aspect', 'rotation', 'offsetU', 'offsetV', 'blendSharpness', 'height', 'midlevel', 'falloff', 'falloffCurve', 'fitWrap', 'tileOffset', 'offsetDir', 'overlap', 'jitter', 'mirror']);
const SEL_KEYS = new Set(['creaseAngle', 'cutoffAngle', 'brushRadius', 'brushLimit', 'brushStopEdges', 'selDetail']);
const LIGHT_KEYS = new Set(['lightAz', 'lightEl', 'lightInt', 'ambient', 'lightFollow', 'shadows', 'matColor']);

// ---------------------------------------------------------------- scene
const viewport = $('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
viewport.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x22252b);
const perspCam = new THREE.PerspectiveCamera(40, 1, 0.1, 10000);
perspCam.up.set(0, 0, 1);
perspCam.position.set(120, -160, 110);
const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10000);
orthoCam.up.set(0, 0, 1);
let camera = perspCam;
const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true;
orbit.dampingFactor = 0.12;

const hemi = new THREE.HemisphereLight(0xdfe8ff, 0x3a3530, params.ambient);
hemi.position.set(0, 0, 1);
scene.add(hemi);
const key = new THREE.DirectionalLight(0xffffff, params.lightInt);
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
key.shadow.bias = -0.0004;
scene.add(key, key.target);
const fill = new THREE.DirectionalLight(0xbcc8ff, 0.35);
scene.add(fill, fill.target);
const lampMarker = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffe9a8 }));
scene.add(lampMarker);

const grid = new THREE.GridHelper(200, 20, 0x4a505b, 0x30343c);
grid.rotation.x = Math.PI / 2;
scene.add(grid);
const shadowCatcher = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.25 }));
shadowCatcher.receiveShadow = true;
shadowCatcher.position.z = -0.01;
scene.add(shadowCatcher);

const model = new THREE.Group(); // gumball target
scene.add(model);

const material = new THREE.MeshStandardMaterial({ color: params.matColor, roughness: 0.55, metalness: 0.05, flatShading: false });
let workMesh = null;
const pickMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ visible: false }));
pickMesh.raycast = acceleratedRaycast;
model.add(pickMesh);
const hoverMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({
  color: 0xffffff, transparent: true, opacity: 0.16, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
}));
hoverMesh.visible = false;
hoverMesh.renderOrder = 2;
model.add(hoverMesh);
// Selection highlight: an outline around the selection. The translucent
// fill is shown only while a brush stroke is in progress, so it never hides
// the texture being applied.
const selMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({
  color: 0x3d8bfd, transparent: true, opacity: 0.3, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
}));
selMesh.renderOrder = 1;
const selLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x6fb3ff }));
selLines.renderOrder = 3;
model.add(selMesh, selLines);

const gumball = new TransformControls(camera, renderer.domElement);
gumball.addEventListener('dragging-changed', (e) => { orbit.enabled = !e.value; });
gumball.addEventListener('objectChange', () => { updateLight(); requestRender(); });
scene.add(gumball.getHelper());

function resize() {
  const w = viewport.clientWidth, h = viewport.clientHeight;
  renderer.setSize(w, h);
  perspCam.aspect = w / h;
  perspCam.updateProjectionMatrix();
  updateOrthoFrustum();
  requestRender();
}

// ---------------------------------------------------------------- projection & standard views
// The orthographic camera shows the same framing as the perspective one at
// the orbit target's distance; switching keeps the view where it is.
let orthoHalf = 50; // half height of the ortho view at zoom 1 (mm)
function updateOrthoFrustum() {
  const a = (viewport.clientWidth || 1) / (viewport.clientHeight || 1);
  orthoCam.left = -orthoHalf * a; orthoCam.right = orthoHalf * a;
  orthoCam.top = orthoHalf; orthoCam.bottom = -orthoHalf;
  orthoCam.updateProjectionMatrix();
}
function setProjection(ortho) {
  const from = camera, to = ortho ? orthoCam : perspCam;
  if (from !== to) {
    const dist = from.position.distanceTo(orbit.target);
    const halfFov = THREE.MathUtils.degToRad(perspCam.fov / 2);
    if (ortho) {
      orthoHalf = dist * Math.tan(halfFov) / (perspCam.zoom || 1);
      orthoCam.zoom = 1;
    } else {
      // Put the perspective camera at the distance that shows the same size.
      let want = (orthoHalf / orthoCam.zoom) / Math.tan(halfFov);
      // Never end up inside the part when coming back from a close ortho zoom.
      if (workMesh) {
        const sph = new THREE.Box3().setFromObject(workMesh).getBoundingSphere(new THREE.Sphere());
        want = Math.max(want, sph.center.distanceTo(orbit.target) + sph.radius * 1.05);
      }
      const dir = from.position.clone().sub(orbit.target).normalize();
      from.position.copy(orbit.target).addScaledVector(dir, want);
    }
    to.position.copy(from.position);
    to.quaternion.copy(from.quaternion);
    if (ortho) { orthoCam.far = perspCam.far; orthoCam.near = -perspCam.far; }
    camera = to;
    updateOrthoFrustum();
    perspCam.updateProjectionMatrix();
    orbit.object = camera;
    gumball.camera = camera;
    orbit.update();
  }
  $('btnOrtho').classList.toggle('active', ortho);
  $('btnOrtho').textContent = ortho ? 'Ortho' : 'Persp';
  requestRender();
}
const VIEWS = {
  top: [0, 0, 1], bottom: [0, 0, -1], front: [0, -1, 0], back: [0, 1, 0],
  left: [-1, 0, 0], right: [1, 0, 0], iso: [1, -1, 0.8],
};
function setView(name) {
  const d = VIEWS[name];
  if (!d) return;
  const dir = new THREE.Vector3(...d).normalize();
  // Looking straight along the up axis needs a hair of tilt for the orbit
  // controls; it is far too small to see.
  if (Math.abs(dir.z) > 0.9999) dir.set(0, -1e-4 * Math.sign(dir.z), Math.sign(dir.z)).normalize();
  const dist = camera.position.distanceTo(orbit.target);
  camera.position.copy(orbit.target).addScaledVector(dir, dist);
  camera.lookAt(orbit.target);
  orbit.update();
  if (params.lightFollow) updateLight();
  requestRender();
}
new ResizeObserver(resize).observe(viewport);

let renderQueued = false;
function requestRender() { renderQueued = true; }
orbit.addEventListener('change', () => { if (params.lightFollow) updateLight(); requestRender(); });
gumball.addEventListener('change', requestRender);
renderer.setAnimationLoop(() => {
  orbit.update();
  if (!renderQueued) return;
  renderQueued = false;
  renderer.render(scene, camera);
  drawPoly();
});

// ---------------------------------------------------------------- state
let base = null;        // welded STL: { positions, indices, surfaceOf, count, radius, name }
let sel = null;        // Uint8Array: 1 = base triangle selected
let detectTimer = 0;
let work = null;        // subdivided working mesh + region info
let rawMap = null;      // grey map from image (before processing)
let srcCanvas = null;   // original image, for preview
let srcImage = null;    // decoded pixels { data, w, h, channels, maxVal, bits } (for channel / size changes)
let pyramid = null;     // pre-filtered levels of heightMap
let heightMap = null;   // processed map used for displacement
let analysis = null;
let texLabel = '';

// ---------------------------------------------------------------- UI: sliders
const ctlInputs = {};
document.querySelectorAll('div.ctl[data-key]').forEach((el) => {
  const k = el.dataset.key;
  const min = +el.dataset.min, max = +el.dataset.max, step = +el.dataset.step;
  const log = !!el.dataset.log;
  const label = document.createElement('span');
  label.textContent = el.dataset.label + (el.dataset.unit ? ` (${el.dataset.unit})` : '');
  const num = document.createElement('input');
  num.type = 'number'; num.min = min; num.max = max; num.step = step;
  const range = document.createElement('input');
  range.type = 'range';
  if (log) { range.min = 0; range.max = 1000; range.step = 1; } else { range.min = min; range.max = max; range.step = step; }
  const toRange = (v) => (log ? (Math.log(v / min) / Math.log(max / min)) * 1000 : v);
  const fromRange = (r) => (log ? min * Math.pow(max / min, r / 1000) : +r);
  const decimals = step >= 1 ? 0 : Math.min(3, Math.ceil(-Math.log10(step)));
  const set = (v, fire) => {
    v = Math.min(max, Math.max(min, v));
    if (log) v = +v.toFixed(Math.max(decimals, v < 1 ? 3 : 2));
    params[k] = v;
    num.value = +v.toFixed(log ? 3 : decimals);
    range.value = toRange(v);
    if (fire) onParam(k);
  };
  range.addEventListener('input', () => set(fromRange(range.value), true));
  num.addEventListener('change', () => set(+num.value, true));
  el.append(label, num, range);
  ctlInputs[k] = set;
  set(params[k] ?? DEFAULTS[k], false);
});

const bindSelect = (id, key) => {
  const el = $(id);
  el.value = params[key];
  for (const ev of ['input', 'change']) el.addEventListener(ev, () => { params[key] = el.value; onParam(key); });
};
bindSelect('projection', 'projection');
bindSelect('falloffCurve', 'falloffCurve');
bindSelect('channel', 'channel');
bindSelect('imgMax', 'imgMax');
bindSelect('matColor', 'matColor');
for (const id of ['marqueeCurve', 'marqueeThrough', 'falloffStop', 'useCadFaces', 'mirror', 'ppiScale', 'cubic', 'antiAlias', 'invert', 'lightFollow', 'shadows', 'seamless', 'fitWrap', 'autoRes', 'brushLimit', 'brushStopEdges']) {
  const el = $(id);
  el.checked = !!params[id];
  el.addEventListener('change', () => { params[id] = el.checked; onParam(id); });
}

function onParam(k) {
  saveParams();
  if (k === 'channel' || k === 'imgMax') { if (srcImage) setImage(srcImage, texLabel); return; }
  if (k === 'cubic' || k === 'antiAlias') { displaceNow(); return; }
  if (k === 'imgPpi' || k === 'ppiScale') { applyPpiScale(); return; }
  if (HEIGHT_KEYS.has(k)) { if (k === 'seamless' || k === 'seamBlend' || k.startsWith('crop')) applyPpiScale(); scheduleHeight(); return; }
  if (DISP_KEYS.has(k)) {
    if (k === 'projection') updateBlendVisibility();
    if (k === 'falloff' && params.falloffPos !== 'inside') scheduleRebuild();
    scheduleDisplace(); updateStats(); scheduleTilingPreview();
    if (k === 'scale') maybeAutoRebuild();
    return;
  }
  if (k === 'resolution') { if (params.autoRes) { params.autoRes = false; $('autoRes').checked = false; saveParams(); } scheduleRebuild(); updateStats(); return; }
  if (k === 'autoRes') { scheduleRebuild(); return; }
  if (LIGHT_KEYS.has(k)) { updateLight(); return; }
  if (k === 'useCadFaces') { redetect(); return; }
  if (k === 'falloffStop' || k === 'falloffPos') { scheduleRebuild(); return; }
  if (k === 'edgeSmooth') { clearTimeout(smoothTimer); smoothTimer = setTimeout(displaceNow, 120); return; }
  if (k === 'marqueeThrough') return;
  if (k === 'marqueeCurve') { drawPoly(); return; }
  if (k === 'stepLinear' || k === 'stepAngular') { $('btnRemesh').classList.add('attention'); return; }
  if (k === 'creaseAngle') { clearTimeout(detectTimer); detectTimer = setTimeout(redetect, 300); return; }
  if (k === 'selDetail') { clearTimeout(detectTimer); detectTimer = setTimeout(() => base && prepareBase(base.welded, base.name), 400); return; }
  if (k === 'brushRadius') { updateBrushCursor(); return; }
}

function updateBlendVisibility() {
  const proj = resolveProjection(params, work && work.frame);
  document.querySelector('[data-key=blendSharpness]').style.display = proj === 'triplanar' ? '' : 'none';
  $('fitWrapRow').style.display = proj === 'cylindrical' || proj === 'spherical' ? '' : 'none';
}
updateBlendVisibility();

// ---------------------------------------------------------------- lighting
function updateLight() {
  const r = base ? base.radius : 50;
  const c = new THREE.Vector3();
  if (workMesh) { new THREE.Box3().setFromObject(workMesh).getCenter(c); }
  const az = THREE.MathUtils.degToRad(params.lightAz), el = THREE.MathUtils.degToRad(params.lightEl);
  let dir;
  if (params.lightFollow) {
    dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).applyQuaternion(camera.quaternion);
  } else {
    dir = new THREE.Vector3(Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el));
  }
  key.position.copy(c).addScaledVector(dir, r * 3);
  key.target.position.copy(c);
  fill.position.copy(c).addScaledVector(dir, -r * 3).setZ(c.z + r);
  fill.target.position.copy(c);
  key.intensity = params.lightInt;
  hemi.intensity = params.ambient;
  lampMarker.position.copy(key.position);
  lampMarker.scale.setScalar(r * 0.04);
  const sc = key.shadow.camera;
  sc.left = sc.bottom = -r * 1.5; sc.right = sc.top = r * 1.5; sc.near = r * 0.5; sc.far = r * 6;
  sc.updateProjectionMatrix();
  key.shadow.normalBias = r * 0.002;
  key.castShadow = params.shadows;
  shadowCatcher.visible = params.shadows;
  material.color.set(params.matColor);
  requestRender();
}

// ---------------------------------------------------------------- busy indicator
let busyCount = 0;
function busy(text, fn) {
  busyCount++;
  $('busyText').textContent = text;
  $('busy').classList.remove('hidden');
  return new Promise((res, rej) => {
    // Two frames so the indicator paints before the heavy work.
    requestAnimationFrame(() => setTimeout(() => {
      try { res(fn()); } catch (e) { console.error(e); setStatus('Error: ' + e.message); rej(e); }
      finally { if (--busyCount === 0) $('busy').classList.add('hidden'); }
    }, 20));
  });
}

// ---------------------------------------------------------------- STL import
const stlLoader = new STLLoader();
function loadSTL(buffer, name) {
  stepSource = null;
  updateModelInfo();
  return busy('Loading STL…', () => {
    const geo = stlLoader.parse(buffer);
    const soup = geo.getAttribute('position').array;
    geo.dispose();
    return soup;
  }).then((soup) => loadModel(soup, name, null));
}

// The last STEP file, kept so it can be re-tessellated at another quality.
let stepSource = null;   // { bytes, name, faces, solids }
async function loadSTEP(buffer, name) {
  const bytes = new Uint8Array(buffer);
  stepSource = { bytes, name };
  return tessellateStep();
}
async function tessellateStep(keep = false) {
  if (!stepSource) return;
  $('btnRemesh').classList.remove('attention');
  try {
    const r = await busy('Reading STEP (first time loads the CAD kernel)…', () => readStep(stepSource.bytes.slice(), { linear: params.stepLinear, angular: params.stepAngular }));
    stepSource.faces = r.faces;
    stepSource.solids = r.solids;
    stepSource.tris = r.soup.length / 9;
    updateModelInfo();
    return loadModel(r.soup, stepSource.name, r.faceOf, keep);
  } catch (e) {
    setStatus('STEP import failed: ' + (e && e.message ? e.message : e));
  }
}
function updateModelInfo() {
  document.querySelectorAll('[data-steponly]').forEach((el) => { el.style.display = stepSource ? '' : 'none'; });
  $('modelInfo').textContent = stepSource && stepSource.faces != null
    ? `${stepSource.name} · STEP · ${stepSource.solids} bod${stepSource.solids === 1 ? 'y' : 'ies'} · ${stepSource.faces} CAD faces · ${stepSource.tris.toLocaleString()} triangles`
    : base ? `${base.name} · STL · ${(base.welded.indices.length / 3).toLocaleString()} triangles` : 'No model loaded';
}

/** Common path for STL and STEP: centre, weld, refine, detect surfaces. */
function loadModel(soup, name, faceOfSoup, keep = false) {
  return busy('Preparing model…', () => {
    // Center on XY, sit on Z=0.
    const box = new THREE.Box3().setFromArray(soup);
    const ctr = box.getCenter(new THREE.Vector3());
    const shifted = new Float32Array(soup.length);
    for (let i = 0; i < soup.length; i += 3) {
      shifted[i] = soup[i] - ctr.x; shifted[i + 1] = soup[i + 1] - ctr.y; shifted[i + 2] = soup[i + 2] - box.min.z;
    }
    const diag = box.getSize(new THREE.Vector3()).length();
    const welded = weld(shifted, Math.max(1e-6, diag * 1e-6));
    welded.diag = diag;
    welded.cadFace = faceOfSoup ? Int32Array.from(welded.triOrig, (t) => faceOfSoup[t]) : null;
    if (!keep) {
      // A new part: reset placement, selection and the automatic detail.
      // A STEP re-mesh keeps all three (the selection is carried over).
      model.position.set(0, 0, 0); model.rotation.set(0, 0, 0); model.scale.set(1, 1, 1);
      params.selDetail = 0;
      sel = null;
    }
    buildBase(welded, name);

    // Grid and default resolution sized to the model.
    const size = Math.pow(10, Math.ceil(Math.log10(diag * 1.5)));
    grid.scale.setScalar(size / 200);
    shadowCatcher.scale.setScalar(size);
    let stored = null; try { stored = localStorage.getItem('txtur-params'); } catch { /* ignore */ }
    if (!stored) ctlInputs.resolution(Math.max(0.1, +(diag / 300).toFixed(2)), false);
    if (!params.brushRadius || params.brushRadius > diag) ctlInputs.brushRadius(+(diag / 20).toFixed(2), false);

    $('empty').classList.add('hidden');
    $('btnExportStl').disabled = false;
    updateModelInfo();
  }).then(() => rebuildNow()).then(() => { if (!keep) frame(); setTool(tool); });
}

/** Re-run base preparation (e.g. after a selection-detail change). */
function prepareBase(welded, name) {
  return busy('Preparing selection mesh…', () => buildBase(welded, name)).then(() => rebuildNow());
}

/**
 * The base mesh is the STL refined so no edge is longer than the selection
 * detail: big CAD triangles are split so the brush and fill tools can select
 * any area, not just whole facets.
 */
function buildBase(welded, name) {
  const diag = welded.diag;
  // Same part re-made (new selection detail, STEP re-mesh): keep the
  // selection by carrying it over to the new triangles.
  const prev = base && sel && sel.length === base.indices.length / 3 && sel.some((v) => v) && (base.welded === welded || (base.name === name && Math.abs(base.welded.diag - diag) < 0.01 * Math.max(1, diag)))
    ? { centroids: base.centroids, normals: base.normals, sel, detail: base.detail } : null;
  const nt0 = welded.indices.length / 3;
  let detail = params.selDetail > 0 ? params.selDetail : diag / 150;
  const all = new Uint8Array(nt0).fill(1);
  // CAD face ids (STEP) ride along through the refinement.
  const faceIds = welded.cadFace || new Int32Array(nt0);
  const r = subdivide(welded.positions, welded.indices, all, faceIds, detail, Math.max(1_000_000, nt0 * 2));
  if (!(params.selDetail > 0)) ctlInputs.selDetail(+detail.toFixed(3), false);
  base = { detail, positions: r.positions, indices: r.indices, welded, name, radius: Math.max(1, diag / 2), cadFace: welded.cadFace ? r.triSurf : null };
  base.inputCheck = checkMesh(welded.indices, Array.from({ length: nt0 }, (_, i) => i), welded.positions);
  const fn = faceNormals(base.positions, base.indices);
  base.normals = fn.normals;
  base.areas = fn.areas;
  base.adj = triangleAdjacency(base.indices, base.positions.length / 3);
  base.centroids = triangleCentroids(base.positions, base.indices);
  base.scratch = new Uint32Array(base.indices.length / 3);
  sel = prev ? remapSelection(prev.centroids, prev.normals, prev.sel, base.centroids, base.normals, Math.max(prev.detail, detail)) : null;
  detect();

    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(base.positions), 3));
    // Own copy of the index plus an indirect BVH: the BVH must not reorder
    // triangles, because faceIndex is used to look up surface ids.
    pg.setIndex(new THREE.BufferAttribute(base.indices.slice(), 1));
    pg.computeBoundsTree({ indirect: true });
    pickMesh.geometry.dispose();
    pickMesh.geometry = pg;
    const ring = brushCursor;
    ring.visible = false;
    hoverMesh.geometry.dispose();
    hoverMesh.geometry = new THREE.BufferGeometry();
    hoverMesh.geometry.setAttribute('position', pg.getAttribute('position'));
    hoverMesh.visible = false;
    for (const o of [selMesh, selLines]) {
      o.geometry.dispose();
      o.geometry = new THREE.BufferGeometry();
      o.geometry.setAttribute('position', pg.getAttribute('position'));
    }
}

function redetect() {
  if (!base) return;
  busy('Detecting surfaces…', () => { detect(); }).then(() => rebuildNow());
}

function detect() {
  let surfaceOf, count;
  if (base.cadFace && params.useCadFaces) {
    // STEP: every B-rep face is a surface (compact the ids to 0..n-1).
    const map = new Map();
    surfaceOf = new Int32Array(base.cadFace.length);
    for (let t = 0; t < surfaceOf.length; t++) {
      let id = map.get(base.cadFace[t]);
      if (id === undefined) { id = map.size; map.set(base.cadFace[t], id); }
      surfaceOf[t] = id;
    }
    count = map.size;
  } else ({ surfaceOf, count } = detectSurfaces(base.positions, base.indices, params.creaseAngle || 30));
  base.surfaceOf = surfaceOf;
  base.count = count;
  // Triangles grouped by surface (counting sort) for hover highlighting.
  const start = new Uint32Array(count + 1);
  for (let t = 0; t < surfaceOf.length; t++) start[surfaceOf[t] + 1]++;
  for (let s = 0; s < count; s++) start[s + 1] += start[s];
  const fillp = start.slice(0, count);
  const order = new Uint32Array(surfaceOf.length);
  for (let t = 0; t < surfaceOf.length; t++) order[fillp[surfaceOf[t]]++] = t;
  base.surfStart = start;
  base.surfOrder = order;
  if (!sel || sel.length !== surfaceOf.length) sel = new Uint8Array(surfaceOf.length);
  hovered = -1;
}

// ---------------------------------------------------------------- working mesh
let rebuildTimer = 0;
let smoothTimer = 0;
function scheduleRebuild() {
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(rebuildNow, 220);
}

/**
 * The textured working mesh at a triangle budget: selection grown for the
 * falloff, refined, with region info and projection frame. With `forView`
 * the auto resolution is written back to the Resolution control.
 */
function buildWork(budget, forView) {
    const nt = base.indices.length / 3;
    let triSel = new Uint8Array(nt);
    triSel.set(sel);
    // Centred / outside falloff: the textured area extends past the
    // selection edge so the fade sits on (or beyond) the edge.
    if (params.falloffPos !== 'inside' && params.falloff > 0 && selCount()) {
      const grow = params.falloffPos === 'outside' ? params.falloff : params.falloff / 2;
      triSel = dilateByDistance(sel, base.adj, base.centroids, base.normals, grow, params.falloffStop ? params.creaseAngle : null);
    }
    let m = { positions: base.positions, indices: base.indices, triSel, triSurf: base.surfaceOf, limited: false };
    let res = params.resolution;
    if (heightMap && selCount()) {
      if (params.autoRes) {
        res = autoResolution(triSel, budget);
        if (forView) ctlInputs.resolution(res, false);
      }
      if (forView) builtForScale = params.scale;
      m = subdivide(base.positions, base.indices, triSel, base.surfaceOf, res, budget);
    }
    const region = regionInfo(m.positions, m.indices, m.triSel);
    const frame = projectionFrame(m.positions, region);
    return { ...m, region, frame, res, budget, baseSel: triSel, fallKey: null, scratch: new Float32Array(m.positions.length) };
}

function rebuildNow() {
  clearTimeout(rebuildTimer);
  if (!base) return;
  return busy(fullDetail ? 'Building full-detail mesh…' : 'Building preview mesh…', () => {
    const m = buildWork(viewBudget(), true);

    // Display mesh: vertices are split where surfaces meet so that smooth
    // shading stays inside a surface and CAD edges stay crisp.
    const nwv = m.positions.length / 3, ntr = m.indices.length / 3;
    const firstSurf = new Int32Array(nwv).fill(-1), firstDisp = new Uint32Array(nwv);
    const extra = new Map();
    const dispIndex = new Uint32Array(m.indices.length);
    const toWork = [];
    for (let t = 0; t < ntr; t++) {
      const sid = m.triSurf[t];
      for (let c = 0; c < 3; c++) {
        const v = m.indices[t * 3 + c];
        let d;
        if (firstSurf[v] === -1) { firstSurf[v] = sid; d = firstDisp[v] = toWork.length; toWork.push(v); }
        else if (firstSurf[v] === sid) d = firstDisp[v];
        else {
          const k = v * base.count + sid;
          d = extra.get(k);
          if (d === undefined) { d = toWork.length; toWork.push(v); extra.set(k, d); }
        }
        dispIndex[t * 3 + c] = d;
      }
    }
    work = { ...m, toWork: Uint32Array.from(toWork) };

    const geo = new THREE.BufferGeometry();
    const pos = new THREE.BufferAttribute(new Float32Array(toWork.length * 3), 3);
    pos.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', pos);
    const nrm = new THREE.BufferAttribute(new Float32Array(toWork.length * 3), 3);
    nrm.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('normal', nrm);
    geo.setIndex(new THREE.BufferAttribute(dispIndex, 1));
    if (workMesh) { model.remove(workMesh); workMesh.geometry.dispose(); }
    workMesh = new THREE.Mesh(geo, material);
    workMesh.castShadow = workMesh.receiveShadow = true;
    model.add(workMesh);
    material.wireframe = wire;
    updateSelectionHighlight();
    updateBlendVisibility();
    displaceNow();
    updateLight();
    updateStats();
  });
}

function updateSelectionHighlight(fast = false) {
  if (!base || !sel) return;
  const nt = base.indices.length / 3;
  const I = base.indices;
  const tris = [];
  for (let t = 0; t < nt; t++) if (sel[t]) tris.push(I[t * 3], I[t * 3 + 1], I[t * 3 + 2]);
  selMesh.geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(tris), 1));
  // Outline = edges used by exactly one selected triangle (skipped while
  // painting; drawn when the stroke ends).
  selLines.visible = tintOn && !fast;
  selMesh.visible = tintOn && fast;
  if (fast) return;
  const nv = base.positions.length / 3;
  const cnt = new Map();
  for (let i = 0; i < tris.length; i += 3) {
    for (let e = 0; e < 3; e++) {
      const a = tris[i + e], b = tris[i + ((e + 1) % 3)];
      const k = a < b ? a * nv + b : b * nv + a;
      cnt.set(k, (cnt.get(k) || 0) + 1);
    }
  }
  const lines = [];
  for (const [k, c] of cnt) if (c === 1) { const a = Math.floor(k / nv); lines.push(a, k - a * nv); }
  selLines.geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(lines), 1));
  selMesh.visible = false;
  selLines.visible = tintOn;
}

let dispQueued = false;
function scheduleDisplace() {
  if (dispQueued) return;
  dispQueued = true;
  requestAnimationFrame(() => { dispQueued = false; displaceNow(); });
}
// The viewport builds a lighter mesh by default so applying a texture stays
// interactive; "Full detail" (toolbar) shows the export mesh. Export always
// builds at the full budget, so the STL never depends on the view setting.
const FULL_BUDGET = 4_000_000;
const PREVIEW_BUDGET = 800_000;
let fullDetail = false;
const viewBudget = () => (fullDetail ? FULL_BUDGET : PREVIEW_BUDGET);
let builtForScale = 0;

/** Mesh resolution fine enough for the texture, capped by the triangle budget. */
function autoResolution(triSel, budget) {
  let area = 0;
  const P = base.positions, I = base.indices;
  for (let t = 0; t < triSel.length; t++) {
    if (!triSel[t]) continue;
    const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  // Longest-edge bisection gives roughly area / (0.23 · res²) triangles.
  const minRes = Math.sqrt(area / (0.23 * budget * 0.85));
  // 0.05 mm is at the limit of what resin printers resolve.
  return +Math.min(5, Math.max(0.05, suggestedRes(), minRes)).toFixed(3);
}

/** With auto resolution, re-mesh when the tile size changed a lot. */
function maybeAutoRebuild() {
  if (!params.autoRes || !builtForScale || !heightMap || !selCount()) return;
  const r = params.scale / builtForScale;
  if (r < 0.8 || r > 1.25) scheduleRebuild();
}

/** Displaced positions of a working mesh (viewport or export) into w.scratch. */
function computeDisplacement(w) {
  // Falloff distances to the smoothed border (cached per falloff width).
  // The smoothing length follows the selection detail, since that sets the
  // size of the steps in a selection border.
  const sigma = 0.8 * (params.edgeSmooth || 0) * (base.detail || params.selDetail || 1);
  const key = params.falloff + ':' + sigma + ':' + params.creaseAngle;
  if (w.fallKey !== key) {
    w.region.dist = sigma > 0 && selCount()
      ? smoothFalloffDistance(w.positions, w.region, { samples: base.samples || (base.samples = selectionSamples(base.positions, base.indices, base.areas)), normals: base.normals, sel: w.baseSel }, sigma, params.falloff * 1.3 + 4 * sigma, params.creaseAngle)
      : w.region.rawDist;
    w.fallKey = key;
  }
  displace(w.scratch, w.positions, w.region, w.frame, samplingMap(w.res), params);
}

// Bumped on every change to the displaced result; invalidates the export mesh.
let workVersion = 0;
let exportCache = null;

/** The mesh to export: the viewport mesh in full detail, otherwise a full-budget build. */
function exportWork() {
  if (fullDetail || !heightMap || !selCount()) return work;
  if (exportCache && exportCache.version === workVersion) return exportCache.w;
  const w = buildWork(FULL_BUDGET, false);
  computeDisplacement(w);
  exportCache = { version: workVersion, w };
  return w;
}
/**
 * Runs fn with the export mesh. Building it is its own busy step; fn runs in
 * a later task so the browser gets control back in between (one long block
 * is what triggers Chrome's "Page unresponsive" dialog).
 */
function withExportWork(fn, text) {
  const ready = fullDetail || !heightMap || !selCount() || (exportCache && exportCache.version === workVersion);
  const built = ready ? Promise.resolve(exportWork()) : busy('Building full-detail mesh for export…', exportWork);
  return built.then((ew) => (text ? busy(text, () => fn(ew)) : new Promise((r) => setTimeout(() => r(fn(ew)), 0))));
}

function displaceNow() {
  if (!work || !workMesh) return;
  workVersion++;
  exportCache = null;
  const attr = workMesh.geometry.getAttribute('position');
  const src = work.scratch;
  computeDisplacement(work);
  const dst = attr.array, tw = work.toWork;
  for (let i = 0; i < tw.length; i++) {
    const j = tw[i] * 3;
    dst[i * 3] = src[j]; dst[i * 3 + 1] = src[j + 1]; dst[i * 3 + 2] = src[j + 2];
  }
  workMesh.geometry.computeVertexNormals();
  selMesh.material.opacity = heightMap && params.height ? 0.12 : 0.3;
  attr.needsUpdate = true;
  workMesh.geometry.computeBoundingBox();
  workMesh.geometry.computeBoundingSphere();
  requestRender();
}

// ---------------------------------------------------------------- texture
/** Build the grey map from decoded pixels at the chosen sample size. */
function setImage(px, label) {
  if (px !== srcImage) {
    if (px.ppi) ctlInputs.imgPpi(Math.round(px.ppi), false);
    for (const k of ['cropL', 'cropR', 'cropT', 'cropB']) ctlInputs[k](0, false); // new image: no crop
  }
  srcImage = px;
  texLabel = label;
  applyPpiScale(false);
  const full = greyFromPixels(px.data, px.w, px.h, px.channels, px.maxVal, params.channel);
  rawMap = downsampleArea(full, +params.imgMax || 4096);
  // Preview canvas (small) from the grey map.
  const pv = downsampleArea(full, 512);
  const c = document.createElement('canvas');
  c.width = pv.w; c.height = pv.h;
  c.getContext('2d').putImageData(new ImageData(toRGBA(pv), pv.w, pv.h), 0, 0);
  srcCanvas = c;
  const used = rawMap.w === px.w ? 'full resolution' : `sampled at ${rawMap.w}×${rawMap.h}`;
  textureChanged(`${label} · ${px.w}×${px.h}px · ${px.bits}-bit · ${used}`);
}

function setPreset(name) {
  for (const k of ['cropL', 'cropR', 'cropT', 'cropB']) ctlInputs[k](0, false);
  rawMap = preset(name, 512);
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  c.getContext('2d').putImageData(new ImageData(toRGBA(rawMap), 512, 512), 0, 0);
  srcCanvas = c;
  srcImage = null;
  texLabel = name;
  textureChanged(`Preset: ${name}`);
}

function textureChanged(label) {
  $('texName').textContent = label;
  analysis = analyze(rawMap);
  const had = !!heightMap;
  computeHeight();
  drawSourceWithCrop();
  if (!had || params.autoRes) rebuildNow(); else displaceNow();
}

function computeHeight() {
  if (!rawMap) return;
  // Step 1: the height map as edited. Step 2: tile preparation on top of it.
  editedMap = editHeight(rawMap, params);
  heightMap = prepareTile(editedMap, params);
  pyramid = buildPyramid(heightMap);
  scheduleTilingPreview();
  const pv = downsampleArea(editedMap, 512);
  const hc = document.createElement('canvas');
  hc.width = pv.w; hc.height = pv.h;
  hc.getContext('2d').putImageData(new ImageData(toRGBA(pv), pv.w, pv.h), 0, 0);
  drawPreview($('cvHeight'), hc);
  drawSourceWithCrop();
  updateStats();
}

let heightTimer = 0;
function scheduleHeight() {
  clearTimeout(heightTimer);
  heightTimer = setTimeout(() => { computeHeight(); displaceNow(); }, 30);
}

/** Source preview with the crop rectangle (the part used as one tile). */
function drawSourceWithCrop() {
  const cv = $('cvSource');
  drawPreview(cv, srcCanvas);
  if (!srcCanvas || !(params.cropL || params.cropR || params.cropT || params.cropB)) return;
  const sc = Math.min(cv.width / srcCanvas.width, cv.height / srcCanvas.height);
  const w = srcCanvas.width * sc, h = srcCanvas.height * sc, ox = (cv.width - w) / 2, oy = (cv.height - h) / 2;
  const x0 = ox + w * params.cropL, x1 = ox + w * (1 - params.cropR), y0 = oy + h * params.cropT, y1 = oy + h * (1 - params.cropB);
  const ctx = cv.getContext('2d');
  ctx.fillStyle = 'rgba(0,0,0,.55)';
  ctx.fillRect(ox, oy, w, y0 - oy); ctx.fillRect(ox, y1, w, oy + h - y1);
  ctx.fillRect(ox, y0, x0 - ox, y1 - y0); ctx.fillRect(x1, y0, ox + w - x1, y1 - y0);
  ctx.strokeStyle = '#ffd166'; ctx.lineWidth = 1.5;
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
}

/** Crop to a whole number of detected repeats (from the current left/top). */
function cropToPeriod() {
  if (!rawMap || !analysis) return;
  const fit = (rough, vertical, startFrac) => {
    const L = vertical ? rawMap.h : rawMap.w;
    const per = refinePeriod(rawMap, rough, vertical, Math.max(3, Math.ceil(L / 512) + 2));
    if (!per) return null;
    const avail = L * (1 - startFrac);
    const n = Math.max(1, Math.floor(avail / per));
    return Math.max(0, 1 - startFrac - (n * per) / L);
  };
  const r = fit(analysis.x.period, false, params.cropL);
  const b = fit(analysis.y.period, true, params.cropT);
  if (r == null && b == null) { setStatus('No clear repeat found in the image to crop to'); return; }
  if (r != null) ctlInputs.cropR(+r.toFixed(4), false);
  if (b != null) ctlInputs.cropB(+b.toFixed(4), false);
  saveParams();
  onParam('cropR');
}
$('btnCropPeriod').addEventListener('click', cropToPeriod);
$('btnCropReset').addEventListener('click', () => { for (const k of ['cropL', 'cropR', 'cropT', 'cropB']) ctlInputs[k](0, false); onParam('cropL'); });

function drawPreview(cv, src) {
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
  if (!src) return;
  const s = Math.min(cv.width / src.width, cv.height / src.height);
  const w = src.width * s, h = src.height * s;
  ctx.drawImage(src, (cv.width - w) / 2, (cv.height - h) / 2, w, h);
}

function updateStats() {
  const dl = $('stats');
  const hc = $('cvHist');
  const ctx = hc.getContext('2d');
  ctx.clearRect(0, 0, hc.width, hc.height);
  if (!heightMap || !analysis) { dl.innerHTML = '<dt>Import an image or choose a preset</dt><dd></dd>'; updateMeshInfo(); return; }
  const proc = analyze(editedMap || heightMap);
  // Histogram of the processed height map, with raw histogram behind it.
  const draw = (hist, color) => {
    const mx = Math.max(...hist);
    ctx.fillStyle = color;
    const bw = hc.width / hist.length;
    hist.forEach((v, i) => { const hh = (v / mx) * (hc.height - 4); ctx.fillRect(i * bw, hc.height - hh, bw - 1, hh); });
  };
  draw(analysis.hist, '#3a404b');
  draw(proc.hist, '#3d8bfd');

  const mmPerPx = params.scale / heightMap.w;
  const per = analysis.x.period || analysis.y.period;
  const feat = Math.max(1, Math.min(analysis.x.corr, analysis.y.corr)) * 2;
  const fmt = (v, d = 2) => (+v).toFixed(d);
  const rows = [
    ['Height map', `${heightMap.w}×${heightMap.h}px${srcImage ? ` · ${srcImage.bits}-bit` : ''}`],
    ['Image density', `${fmt(1 / mmPerPx, 1)} px/mm · ${Math.round(25.4 / mmPerPx).toLocaleString()} ppi`],
    ['Mesh sampling', `${fmt(1 / params.resolution, 1)} /mm${samplingLevel() ? ` · filtered to ${pyramid[samplingLevel()].w}px` : ' · every pixel'}`],
    ['Range (raw)', `${fmt(analysis.min)}–${fmt(analysis.max)}`],
    ['Mean / contrast', `${fmt(proc.mean)} / ${fmt(proc.std)}`],
    ['Detail', proc.detail > 0.03 ? 'high' : proc.detail > 0.01 ? 'medium' : 'low'],
    ['Tile edges match', `<span class="${proc.tileable}">${proc.tileable}</span>${params.seamless || params.mirror || params.overlap ? ' (tiling step fixes)' : ''}`],
    ['Repeat period', per ? `${per}px → ${fmt(per * mmPerPx)} mm` : 'none found'],
    ['Feature size', `${feat}px → ${fmt(feat * mmPerPx)} mm`],
    ['Suggested mesh res.', `≤ ${fmt(suggestedRes(), 2)} mm`],
  ];
  dl.innerHTML = rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('');
  updateMeshInfo();
}

// ---------------------------------------------------------------- tiling preview
let tilingQueued = false;
function scheduleTilingPreview() {
  if (tilingQueued) return;
  tilingQueued = true;
  requestAnimationFrame(() => { tilingQueued = false; drawTilingPreview(); });
}
/** 3 × 3 tiles rendered with the same tiler the mesh uses, plus tile borders. */
function drawTilingPreview() {
  const cv = $('cvTiling');
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.fillStyle = '#0d0e10';
  ctx.fillRect(0, 0, W, H);
  if (!pyramid) return;
  let lvl = pyramid.findIndex((m) => m.w <= 160);
  const m = pyramid[lvl < 0 ? pyramid.length - 1 : lvl];
  const asp = params.aspect || 1;
  const f = makeTiler(m, params, false);
  const img = ctx.createImageData(W, H);
  const N = 3;
  for (let y = 0; y < H; y++) {
    const v = (N * (H - 0.5 - y)) / H / asp;
    for (let x = 0; x < W; x++) {
      const g = Math.round(f((N * (x + 0.5)) / W, v) * 255);
      const o = (y * W + x) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = g;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // Tile borders.
  ctx.save();
  ctx.strokeStyle = 'rgba(61,139,253,.9)';
  ctx.setLineDash([4, 4]);
  ctx.lineWidth = 1;
  const cell = W / N, cellH = (H / N) * asp;
  const off = params.tileOffset || 0, rows = params.offsetDir !== 'columns';
  ctx.beginPath();
  if (rows) {
    for (let j = 0; j * cellH <= H + cellH; j++) {
      const yb = H - j * cellH;
      ctx.moveTo(0, yb); ctx.lineTo(W, yb);
      for (let i = -2; i <= N + 2; i++) {
        const xb = (i + ((j * off) % 1)) * cell;
        ctx.moveTo(xb, yb); ctx.lineTo(xb, yb - cellH);
      }
    }
  } else {
    for (let i = 0; i <= N; i++) {
      const xb = i * cell;
      ctx.moveTo(xb, 0); ctx.lineTo(xb, H);
      for (let j = -2; j <= N + 2; j++) {
        const yb = H - (j + ((i * off) % 1)) * cellH;
        ctx.moveTo(xb, yb); ctx.lineTo(xb + cell, yb);
      }
    }
  }
  ctx.stroke();
  ctx.restore();
}

function setTileDir(d) {
  params.offsetDir = d;
  document.querySelectorAll('[data-tiledir]').forEach((b) => b.classList.toggle('active', b.dataset.tiledir === d));
}
document.querySelectorAll('[data-tiledir]').forEach((b) => b.addEventListener('click', () => { setTileDir(b.dataset.tiledir); onParam('offsetDir'); }));
document.querySelectorAll('[data-tilepreset]').forEach((b) => b.addEventListener('click', () => {
  const [off, ov, jit] = b.dataset.tilepreset.split(',').map(Number);
  ctlInputs.tileOffset(off, false); ctlInputs.overlap(ov, false); ctlInputs.jitter(jit, false);
  if (off) setTileDir('rows');
  onParam('tileOffset');
}));
setTileDir(params.offsetDir || 'rows');

/** "Size from ppi": tile size = image width in pixels / ppi (inches → mm). */
function applyPpiScale(fire = true) {
  const on = params.ppiScale && srcImage;
  document.querySelectorAll('[data-key=scale] input').forEach((el) => { el.disabled = !!on; });
  if (!on) return;
  // Count only the pixels that end up in one tile: after the crop, and
  // minus the band the seam blend removes.
  let px = srcImage.w * (1 - params.cropL - params.cropR);
  if (params.seamless) px -= Math.floor(px * params.seamBlend);
  ctlInputs.scale(+(px / params.imgPpi * 25.4).toFixed(3), fire);
}

/** Pixel size of the height map on the model, in mm. */
function texelMM() { return heightMap ? params.scale / heightMap.w : 0; }

/**
 * Height map level to sample: with anti-aliasing on, the level whose pixel
 * size is closest to (not larger than) the mesh spacing, so detail finer than
 * the mesh can hold is averaged instead of aliasing into noise.
 */
function samplingLevel(res = params.resolution) {
  if (!pyramid || !params.antiAlias) return 0;
  const ratio = res / texelMM();
  return Math.max(0, Math.min(pyramid.length - 1, Math.floor(Math.log2(Math.max(1, ratio)))));
}
function samplingMap(res) { return pyramid ? pyramid[samplingLevel(res)] : heightMap; }

function suggestedRes() {
  if (!analysis || !heightMap) return params.resolution;
  const feat = Math.max(1, Math.min(analysis.x.corr, analysis.y.corr)) * 2;
  // One mesh vertex per image pixel, or a quarter of the feature size if
  // the image is very low resolution.
  return Math.min(5, Math.max(0.05, Math.min(texelMM() * 1.0, (feat * params.scale) / heightMap.w / 4)));
}

function updateMeshInfo() {
  const el = $('meshInfo');
  if (!work) { el.textContent = ''; return; }
  const nt = work.indices.length / 3;
  const proj = resolveProjection(params, work.frame);
  const limit = !work.limited ? ''
    : fullDetail ? ' · triangle budget reached: raise the resolution value or select less'
    : ' · lighter preview: export uses full detail (toolbar Full detail shows it)';
  el.textContent = `${fullDetail ? 'Output' : 'Preview'}: ${nt.toLocaleString()} triangles · projection: ${proj}${params.projection === 'auto' ? ' (auto)' : ''}${limit}`;
  setStatus();
}

// ---------------------------------------------------------------- selection
let hovered = -1;          // hovered surface id (surface mode)
let hoverKey = '';
const raycaster = new THREE.Raycaster();
raycaster.firstHitOnly = true;
const ndc = new THREE.Vector2();

function selCount() { if (!sel) return 0; let n = 0; for (let i = 0; i < sel.length; i++) n += sel[i]; return n; }

/** Raycast the base mesh: { tri, point (model-local), normal } or null. */
function pick(ev) {
  if (!base) return null;
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(pickMesh, false)[0];
  if (!hit) return null;
  const t = hit.faceIndex;
  return { tri: t, point: model.worldToLocal(hit.point.clone()), normal: [base.normals[t * 3], base.normals[t * 3 + 1], base.normals[t * 3 + 2]] };
}

/** Triangles the current selection mode would pick from a hit. */
function regionFromHit(h, refNormal) {
  if (params.selMode === 'surface') {
    const s = base.surfaceOf[h.tri];
    return Array.from(base.surfOrder.subarray(base.surfStart[s], base.surfStart[s + 1]));
  }
  if (params.selMode === 'fill') {
    return floodSelect(h.tri, base.normals, base.adj, { creaseDeg: params.creaseAngle, cutoffDeg: params.cutoffAngle, scratch: base.scratch });
  }
  return floodSelect(h.tri, base.normals, base.adj, {
    creaseDeg: params.brushStopEdges ? params.creaseAngle : null,
    cutoffDeg: params.brushLimit ? params.cutoffAngle : null,
    refNormal,
    center: [h.point.x, h.point.y, h.point.z], radius: params.brushRadius, centroids: base.centroids, scratch: base.scratch,
  });
}

function showHover(tris) {
  if (!tris || !tris.length) { hoverMesh.visible = false; requestRender(); return; }
  const idx = new Uint32Array(tris.length * 3);
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    idx[i * 3] = base.indices[t * 3]; idx[i * 3 + 1] = base.indices[t * 3 + 1]; idx[i * 3 + 2] = base.indices[t * 3 + 2];
  }
  hoverMesh.geometry.setIndex(new THREE.BufferAttribute(idx, 1));
  hoverMesh.visible = true;
  requestRender();
}

// Brush cursor: a ring lying on the surface.
const brushCursor = new THREE.Mesh(new THREE.RingGeometry(0.92, 1, 64), new THREE.MeshBasicMaterial({ color: 0xffd166, depthTest: false, transparent: true, opacity: 0.9, side: THREE.DoubleSide }));
brushCursor.renderOrder = 5;
brushCursor.visible = false;
model.add(brushCursor);
function updateBrushCursor(h) {
  if (h) {
    brushCursor.position.copy(h.point);
    brushCursor.lookAt(h.point.clone().add(new THREE.Vector3(...h.normal)));
    brushCursor.position.addScaledVector(new THREE.Vector3(...h.normal), base.radius * 0.002);
  }
  brushCursor.scale.setScalar(params.brushRadius);
  requestRender();
}

function hoverAt(ev) {
  if (params.selMode === 'marquee') { brushCursor.visible = false; hoverMesh.visible = false; hovered = -1; requestRender(); return; }
  const h = gumball.axis ? null : pick(ev);
  if (params.selMode === 'brush') {
    brushCursor.visible = !!h && tool === 'select';
    if (h) updateBrushCursor(h);
    hoverMesh.visible = false;
    hovered = -1;
    requestRender();
    setStatus();
    return;
  }
  brushCursor.visible = false;
  if (!h) { hovered = -1; hoverKey = ''; showHover(null); setStatus(); return; }
  hovered = base.surfaceOf[h.tri];
  const key = params.selMode === 'surface' ? 's' + hovered : 't' + h.tri;
  if (key !== hoverKey) { hoverKey = key; showHover(regionFromHit(h)); }
  setStatus();
}

let moveQueued = null;
let painting = null;       // { add, refNormal } during a brush stroke
renderer.domElement.addEventListener('pointermove', (ev) => {
  if (ev.buttons && !painting) return;
  if (!moveQueued) requestAnimationFrame(() => {
    const e = moveQueued; moveQueued = null;
    if (painting) paintAt(e); else hoverAt(e);
  });
  moveQueued = ev;
});
renderer.domElement.addEventListener('pointerleave', () => { hovered = -1; hoverKey = ''; showHover(null); brushCursor.visible = false; setStatus(); });

function applyTris(tris, mode) {
  if (mode === 'replace') sel.fill(0);
  const v = mode === 'remove' ? 0 : 1;
  for (const t of tris) sel[t] = v;
}

function paintAt(ev) {
  const h = pick(ev);
  if (!h) return;
  updateBrushCursor(h);
  applyTris(regionFromHit(h, painting.refNormal), painting.add ? 'add' : 'remove');
  updateSelectionHighlight(true);
  requestRender();
}

// ---------------------------------------------------------------- marquee selection
let marquee = null;   // { x0, y0, x1, y1, mode }
renderer.domElement.addEventListener('pointerdown', (ev) => {
  if (tool !== 'select' || params.selMode !== 'marquee' || ev.button !== 0 || gumball.axis || !base) return;
  orbit.enabled = false;
  const r = renderer.domElement.getBoundingClientRect();
  const x = ev.clientX - r.left, y = ev.clientY - r.top;
  if (params.marqueeShape === 'poly') { polyDown = { x, y, ev }; return; }
  marquee = { x0: x, y0: y, x1: x, y1: y, mode: ev.altKey ? 'remove' : ev.shiftKey ? 'add' : 'replace' };
  renderer.domElement.setPointerCapture(ev.pointerId);
  drawMarquee(ev);
}, { capture: true });
renderer.domElement.addEventListener('pointermove', (ev) => { if (marquee) drawMarquee(ev); });
renderer.domElement.addEventListener('pointerup', (ev) => {
  if (polyDown) {
    const d = polyDown;
    polyDown = null;
    orbit.enabled = true;
    const r = renderer.domElement.getBoundingClientRect();
    if (Math.hypot(ev.clientX - r.left - d.x, ev.clientY - r.top - d.y) < 5) { ev.stopImmediatePropagation(); polyAdd(ev); }
    return;
  }
  if (!marquee) return;
  ev.stopImmediatePropagation();
  const m = marquee;
  marquee = null;
  orbit.enabled = true;
  $('marquee').classList.add('hidden');
  if (Math.abs(m.x1 - m.x0) < 3 && Math.abs(m.y1 - m.y0) < 3) {
    if (m.mode === 'replace') { sel.fill(0); updateSelectionHighlight(); scheduleRebuild(); setStatus(); }
    return;
  }
  applyMarquee(m);
}, { capture: true });

function applyMarquee(m) {
  const tris = marqueeTris(m);
  applyTris(tris, m.mode);
  // Smooth the stepped / spiky border that thin CAD triangles leave.
  const cand = new Set(tris);
  for (const t of tris) for (let e = 0; e < 3; e++) { const o = base.adj[t * 3 + e]; if (o >= 0) cand.add(o); }
  cleanSelectionEdge(sel, base.adj, base.normals, cand, params.creaseAngle);
  updateSelectionHighlight();
  requestRender();
  scheduleRebuild();
  setStatus(`${tris.length.toLocaleString()} triangles ${m.mode === 'remove' ? 'removed' : 'selected'} by marquee`);
  setTimeout(() => setStatus(), 2500);
}

function drawMarquee(ev) {
  const r = renderer.domElement.getBoundingClientRect();
  let x1 = ev.clientX - r.left, y1 = ev.clientY - r.top;
  if (ev.ctrlKey || ev.metaKey) {
    // Square / circle.
    const s = Math.max(Math.abs(x1 - marquee.x0), Math.abs(y1 - marquee.y0));
    x1 = marquee.x0 + Math.sign(x1 - marquee.x0 || 1) * s;
    y1 = marquee.y0 + Math.sign(y1 - marquee.y0 || 1) * s;
  }
  marquee.x1 = x1; marquee.y1 = y1;
  const el = $('marquee');
  el.classList.remove('hidden');
  el.classList.toggle('ellipse', params.marqueeShape === 'ellipse');
  el.classList.toggle('remove', marquee.mode === 'remove');
  Object.assign(el.style, {
    left: Math.min(marquee.x0, x1) + 'px', top: Math.min(marquee.y0, y1) + 'px',
    width: Math.abs(x1 - marquee.x0) + 'px', height: Math.abs(y1 - marquee.y0) + 'px',
  });
}

/** Is the CSS-pixel point inside the marquee shape? */
function inMarquee(m, x, y) {
  const minX = Math.min(m.x0, m.x1), maxX = Math.max(m.x0, m.x1), minY = Math.min(m.y0, m.y1), maxY = Math.max(m.y0, m.y1);
  if (x < minX || x > maxX || y < minY || y > maxY) return false;
  if (m.poly) return inPolygon(m.poly, x, y);
  if (params.marqueeShape !== 'ellipse') return true;
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, rx = (maxX - minX) / 2 || 1, ry = (maxY - minY) / 2 || 1;
  return ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
}

/** Triangles inside the marquee: visible ones (GPU id pass) or all (through). */
function marqueeTris(m) {
  const W = renderer.domElement.clientWidth, H = renderer.domElement.clientHeight;
  model.updateMatrixWorld(true);
  if (params.marqueeThrough) {
    const v = new THREE.Vector3(), out = [];
    const C = base.centroids, nt = C.length / 3;
    for (let t = 0; t < nt; t++) {
      v.set(C[t * 3], C[t * 3 + 1], C[t * 3 + 2]).applyMatrix4(model.matrixWorld).project(camera);
      if (v.z < -1 || v.z > 1) continue;
      if (inMarquee(m, (v.x * 0.5 + 0.5) * W, (-v.y * 0.5 + 0.5) * H)) out.push(t);
    }
    return out;
  }
  // Visible faces: render triangle ids into an offscreen buffer and read
  // back the pixels under the marquee.
  const pr = renderer.getPixelRatio();
  const tw = Math.floor(W * pr), th = Math.floor(H * pr);
  const target = new THREE.WebGLRenderTarget(tw, th, { type: THREE.UnsignedByteType });
  const idMesh = getIdMesh();
  idMesh.matrix.copy(model.matrixWorld);
  idMesh.matrixWorld.copy(model.matrixWorld);
  const scene2 = new THREE.Scene();
  scene2.add(idMesh);
  const prevClear = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha();
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  renderer.render(scene2, camera);
  // Read the whole frame so each triangle's coverage can be measured: a
  // triangle is taken when at least half of its visible pixels are inside
  // the marquee. Long thin triangles that only clip the border are left out,
  // which keeps the border close to the drawn shape.
  const buf = new Uint8Array(tw * th * 4);
  renderer.readRenderTargetPixels(target, 0, 0, tw, th, buf);
  renderer.setRenderTarget(null);
  renderer.setClearColor(prevClear, prevAlpha);
  target.dispose();
  scene2.remove(idMesh);
  const inside = new Map(), total = new Map();
  for (let py = 0; py < th; py++) {
    const row = (th - 1 - py) * tw; // buffer rows run bottom-up
    for (let px = 0; px < tw; px++) {
      const o = (row + px) * 4;
      if (!buf[o + 3]) continue;
      const id = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16);
      if (!id) continue;
      total.set(id, (total.get(id) || 0) + 1);
      if (inMarquee(m, (px + 0.5) / pr, (py + 0.5) / pr)) inside.set(id, (inside.get(id) || 0) + 1);
    }
  }
  const hit = [];
  for (const [id, n] of inside) if (n * 2 >= total.get(id)) hit.push(id - 1);
  // Triangles thinner than a pixel (STEP slivers) never reach the id
  // buffer. Take one when its centre is inside the marquee and the pixel
  // there shows a triangle right next to it (so it is on the visible side).
  const C = base.centroids, nt = C.length / 3, v = new THREE.Vector3();
  const near2 = (3 * (base.detail || 1)) ** 2;
  for (let t = 0; t < nt; t++) {
    if (total.has(t + 1)) continue;
    v.set(C[t * 3], C[t * 3 + 1], C[t * 3 + 2]).applyMatrix4(model.matrixWorld).project(camera);
    if (v.z < -1 || v.z > 1) continue;
    const sx = (v.x * 0.5 + 0.5) * W, sy = (-v.y * 0.5 + 0.5) * H;
    if (!inMarquee(m, sx, sy)) continue;
    const px = Math.floor(sx * pr), py = Math.floor(sy * pr);
    if (px < 0 || py < 0 || px >= tw || py >= th) continue;
    const o = ((th - 1 - py) * tw + px) * 4;
    const id = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16);
    if (!id || !buf[o + 3]) continue;
    const u = id - 1;
    const dx = C[u * 3] - C[t * 3], dy = C[u * 3 + 1] - C[t * 3 + 1], dz = C[u * 3 + 2] - C[t * 3 + 2];
    if (dx * dx + dy * dy + dz * dz <= near2) hit.push(t);
  }
  return hit;
}

let idMeshCache = null;
function getIdMesh() {
  if (idMeshCache && idMeshCache.userData.base === base) return idMeshCache;
  if (idMeshCache) idMeshCache.geometry.dispose();
  const nt = base.indices.length / 3;
  const pos = new Float32Array(nt * 9), col = new Uint8Array(nt * 9);
  for (let t = 0; t < nt; t++) {
    const id = t + 1;
    for (let c = 0; c < 3; c++) {
      const v = base.indices[t * 3 + c] * 3;
      pos[t * 9 + c * 3] = base.positions[v]; pos[t * 9 + c * 3 + 1] = base.positions[v + 1]; pos[t * 9 + c * 3 + 2] = base.positions[v + 2];
      col[t * 9 + c * 3] = id & 255; col[t * 9 + c * 3 + 1] = (id >> 8) & 255; col[t * 9 + c * 3 + 2] = (id >> 16) & 255;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('idColor', new THREE.BufferAttribute(col, 3, true));
  const mat = new THREE.ShaderMaterial({
    vertexShader: 'attribute vec3 idColor; varying vec3 vId; void main(){ vId = idColor; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'varying vec3 vId; void main(){ gl_FragColor = vec4(vId, 1.0); }',
    side: THREE.DoubleSide,
  });
  idMeshCache = new THREE.Mesh(g, mat);
  idMeshCache.matrixAutoUpdate = false;
  idMeshCache.userData.base = base;
  return idMeshCache;
}

function setMarqueeShape(sh) {
  params.marqueeShape = sh;
  document.querySelectorAll('[data-mshape]').forEach((b) => b.classList.toggle('active', b.dataset.mshape === sh));
  document.querySelectorAll('[data-polyonly]').forEach((el) => el.classList.toggle('hidden', sh !== 'poly'));
  drawPoly();
}

// ---------------------------------------------------------------- line marquee
// Click to place control points on the model, drag them to adjust, then
// close the shape (click the first point, double-click, or Enter). Points
// sit on the surface, so you can orbit while placing them. With "Smooth
// curve" on, a closed spline runs through the points.
const polyPts = [];     // model-local THREE.Vector3
let polyDown = null;    // pending click on the canvas
let polyDrag = -1;      // index of the point being dragged
const polySvg = $('polyOverlay');

/** Model-local point under the pointer: on the surface, or on a plane through the orbit target. */
function polyPoint(ev) {
  const h = pick(ev);
  if (h) return h.point;
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const n = camera.getWorldDirection(new THREE.Vector3());
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, orbit.target);
  const p = raycaster.ray.intersectPlane(plane, new THREE.Vector3());
  return p ? model.worldToLocal(p) : null;
}
function polyAdd(ev) {
  const p = polyPoint(ev);
  if (!p) return;
  polyPts.push(p);
  drawPoly();
  updatePolyButtons();
}
function polyToScreen() {
  const W = renderer.domElement.clientWidth, H = renderer.domElement.clientHeight;
  model.updateMatrixWorld(true);
  return polyPts.map((p) => {
    const v = p.clone().applyMatrix4(model.matrixWorld).project(camera);
    return [(v.x * 0.5 + 0.5) * W, (-v.y * 0.5 + 0.5) * H];
  });
}
/** Closed outline through the screen points (centripetal Catmull-Rom when curved). */
function polyOutline(pts) {
  const n = pts.length;
  if (!params.marqueeCurve || n < 3) return pts;
  const out = [];
  const P = (i) => pts[(i + n) % n];
  for (let i = 0; i < n; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    const tj = (a, b) => Math.max(1e-4, Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1])));
    const t1 = tj(p0, p1), t2 = t1 + tj(p1, p2), t3 = t2 + tj(p2, p3);
    const steps = Math.max(4, Math.min(40, Math.round(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / 6)));
    for (let k = 0; k < steps; k++) {
      const t = t1 + ((t2 - t1) * k) / steps;
      const L = (a, b, ta, tb) => [((tb - t) * a[0] + (t - ta) * b[0]) / (tb - ta), ((tb - t) * a[1] + (t - ta) * b[1]) / (tb - ta)];
      const A1 = L(p0, p1, 0, t1), A2 = L(p1, p2, t1, t2), A3 = L(p2, p3, t2, t3);
      const B1 = L(A1, A2, 0, t2), B2 = L(A2, A3, t1, t3);
      out.push(L(B1, B2, t1, t2));
    }
  }
  return out;
}
function inPolygon(poly, x, y) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function polyActive() { return params.selMode === 'marquee' && params.marqueeShape === 'poly' && tool === 'select'; }
function drawPoly() {
  if (!polySvg) return;
  if (!polyActive() || !polyPts.length) { polySvg.innerHTML = ''; polySvg.classList.add('hidden'); return; }
  polySvg.classList.remove('hidden');
  const pts = polyToScreen();
  const line = polyOutline(pts);
  const d = line.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  let html = '';
  if (line.length >= 3) html += `<path class="fill" d="${d} Z"/>`;
  html += `<path class="line" d="${d}${line.length >= 3 ? ' Z' : ''}"/>`;
  pts.forEach((p, i) => { html += `<circle class="pt${i === 0 ? ' first' : ''}" data-i="${i}" cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${i === 0 ? 7 : 5.5}"/>`; });
  polySvg.innerHTML = html;
}
function updatePolyButtons() {
  const ok = polyPts.length >= 3;
  for (const id of ['btnPolySel', 'btnPolyAdd', 'btnPolyRemove']) $(id).disabled = !ok;
  $('btnPolyClear').disabled = !polyPts.length;
  $('polyCount').textContent = polyPts.length ? `${polyPts.length} point${polyPts.length > 1 ? 's' : ''}` : '';
}
function polyClear() { polyPts.length = 0; drawPoly(); updatePolyButtons(); }
function polyApply(mode = 'replace') {
  if (polyPts.length < 3 || !base) return;
  const poly = polyOutline(polyToScreen());
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of poly) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  applyMarquee({ x0, y0, x1, y1, poly, mode });
  polyClear();
}
polySvg.addEventListener('pointerdown', (ev) => {
  const c = ev.target.closest('circle.pt');
  if (!c || ev.button !== 0) return;
  ev.preventDefault();
  ev.stopPropagation();
  const i = +c.dataset.i;
  if (ev.altKey) { polyPts.splice(i, 1); drawPoly(); updatePolyButtons(); return; }
  if (i === 0 && polyPts.length >= 3) { polyApply(ev.shiftKey ? 'add' : 'replace'); return; }
  polyDrag = i;
  polySvg.setPointerCapture(ev.pointerId);
});
polySvg.addEventListener('pointermove', (ev) => {
  if (polyDrag < 0) return;
  const p = polyPoint(ev);
  if (p) { polyPts[polyDrag] = p; drawPoly(); }
});
polySvg.addEventListener('pointerup', () => { polyDrag = -1; });
renderer.domElement.addEventListener('dblclick', (ev) => {
  if (!polyActive() || polyPts.length < 3) return;
  // The double-click's second click added a point on top of the last one.
  const s = polyToScreen();
  const a = s[s.length - 1], b = s[s.length - 2];
  if (b && Math.hypot(a[0] - b[0], a[1] - b[1]) < 6) polyPts.pop();
  polyApply(ev.altKey ? 'remove' : ev.shiftKey ? 'add' : 'replace');
});
$('btnPolySel').addEventListener('click', () => polyApply('replace'));
$('btnPolyAdd').addEventListener('click', () => polyApply('add'));
$('btnPolyRemove').addEventListener('click', () => polyApply('remove'));
$('btnPolyClear').addEventListener('click', polyClear);
updatePolyButtons();
document.querySelectorAll('[data-mshape]').forEach((b) => b.addEventListener('click', () => { setMarqueeShape(b.dataset.mshape); saveParams(); }));
setMarqueeShape(params.marqueeShape || 'rect');
function setFalloffPos(fp) {
  params.falloffPos = fp;
  document.querySelectorAll('[data-fpos]').forEach((b) => b.classList.toggle('active', b.dataset.fpos === fp));
}
document.querySelectorAll('[data-fpos]').forEach((b) => b.addEventListener('click', () => { setFalloffPos(b.dataset.fpos); onParam('falloffPos'); }));
setFalloffPos(params.falloffPos || 'inside');

// Brush strokes: capture phase so orbiting is suppressed while painting.
renderer.domElement.addEventListener('pointerdown', (ev) => {
  if (tool !== 'select' || params.selMode !== 'brush' || ev.button !== 0 || gumball.axis || !base) return;
  const h = pick(ev);
  if (!h) return;
  orbit.enabled = false;
  painting = { add: !ev.altKey, refNormal: h.normal };
  renderer.domElement.setPointerCapture(ev.pointerId);
  paintAt(ev);
}, { capture: true });

let downAt = null;
renderer.domElement.addEventListener('pointerdown', (ev) => { downAt = ev.button === 0 && !gumball.axis && !painting ? [ev.clientX, ev.clientY] : null; });
renderer.domElement.addEventListener('pointerup', (ev) => {
  if (painting) {
    painting = null;
    orbit.enabled = true;
    updateSelectionHighlight();
    scheduleRebuild();
    setStatus();
    return;
  }
  if (!downAt || ev.button !== 0) return;
  const moved = Math.hypot(ev.clientX - downAt[0], ev.clientY - downAt[1]);
  downAt = null;
  if (moved > 4 || !base || params.selMode === 'brush' || params.selMode === 'marquee') return;
  const h = pick(ev);
  const tris = h ? regionFromHit(h) : [];
  if (ev.altKey) applyTris(tris, 'remove');
  else if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
    // Shift-click toggles a region that is already fully selected.
    const all = tris.length && tris.every((t) => sel[t]);
    applyTris(tris, all ? 'remove' : 'add');
  } else applyTris(tris, 'replace');
  updateSelectionHighlight();
  requestRender();
  scheduleRebuild();
  setStatus();
});

function selectAll() { if (base) { sel.fill(1); updateSelectionHighlight(); scheduleRebuild(); setStatus(); } }
function selectInvert() { if (base) { for (let i = 0; i < sel.length; i++) sel[i] ^= 1; updateSelectionHighlight(); scheduleRebuild(); setStatus(); } }
function selectClear() { if (base && selCount()) { sel.fill(0); updateSelectionHighlight(); scheduleRebuild(); setStatus(); } }
function selectGrow(dir) { if (base) { sel = growShrink(sel, base.adj, dir); updateSelectionHighlight(); scheduleRebuild(); setStatus(); } }

function setSelMode(m) {
  params.selMode = m;
  saveParams();
  document.querySelectorAll('[data-selmode]').forEach((b) => b.classList.toggle('active', b.dataset.selmode === m));
  document.querySelectorAll('[data-for]').forEach((el) => { el.style.display = el.dataset.for.split(' ').includes(m) ? '' : 'none'; });
  hoverKey = '';
  showHover(null);
  brushCursor.visible = false;
  if (tool !== 'select') setTool('select');
  drawPoly();
}
document.querySelectorAll('[data-selmode]').forEach((b) => b.addEventListener('click', () => setSelMode(b.dataset.selmode)));
$('btnGrow').addEventListener('click', () => selectGrow(1));
$('btnShrink').addEventListener('click', () => selectGrow(-1));

// ---------------------------------------------------------------- tools & view
let tool = 'select';
function setTool(t) {
  tool = t;
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  if (t === 'select' || !base) gumball.detach();
  else { gumball.attach(model); gumball.setMode(t); }
  requestRender();
}
document.querySelectorAll('.tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));

function frame() {
  if (!workMesh) return;
  const box = new THREE.Box3().setFromObject(workMesh);
  const sph = box.getBoundingSphere(new THREE.Sphere());
  const dist = (sph.radius / Math.sin(THREE.MathUtils.degToRad(perspCam.fov / 2))) * 0.85;
  const dir = camera.position.clone().sub(orbit.target).normalize();
  orbit.target.copy(sph.center);
  camera.position.copy(sph.center).addScaledVector(dir, dist);
  perspCam.near = dist / 1000; perspCam.far = dist * 20;
  orthoCam.far = dist * 20; orthoCam.near = -dist * 20;
  if (camera === orthoCam) {
    orthoHalf = sph.radius * 1.05;
    orthoCam.zoom = 1;
    updateOrthoFrustum();
  }
  camera.updateProjectionMatrix();
  orbit.update();
  requestRender();
}

let wire = false, tintOn = true;
$('btnWire').addEventListener('click', (e) => { wire = !wire; material.wireframe = wire; e.target.classList.toggle('active', wire); requestRender(); });
$('btnDetail').addEventListener('click', (e) => {
  fullDetail = !fullDetail;
  e.target.classList.toggle('active', fullDetail);
  e.target.textContent = fullDetail ? 'Full detail' : 'Preview';
  if (base && heightMap && selCount()) rebuildNow();
});
$('btnTint').addEventListener('click', (e) => { tintOn = !tintOn; selLines.visible = tintOn; selMesh.visible = false; e.target.classList.toggle('active', tintOn); requestRender(); });
$('btnFrame').addEventListener('click', frame);
$('btnOrtho').addEventListener('click', () => setProjection(camera !== orthoCam));
$('viewSel').addEventListener('change', (e) => { setView(e.target.value); e.target.value = ''; e.target.blur(); });
$('btnSelAll').addEventListener('click', selectAll);
$('btnSelInvert').addEventListener('click', selectInvert);
$('btnSelClear').addEventListener('click', selectClear);

function setStatus(msg) {
  if (msg) { $('status').textContent = msg; return; }
  if (!base) { $('status').textContent = ''; return; }
  const parts = [
    base.name,
    `${(base.indices.length / 3).toLocaleString()} tris`,
    `${base.count} surfaces`,
  ];
  const n = selCount();
  if (n) {
    let area = 0;
    for (let t = 0; t < sel.length; t++) if (sel[t]) area += base.areas[t];
    parts.push(`selected ${area < 100 ? area.toFixed(1) : Math.round(area).toLocaleString()} mm²`);
  } else parts.push('nothing selected');
  if (hovered >= 0 && params.selMode === 'surface') parts.push(`hover: surface ${hovered + 1}`);
  $('status').textContent = parts.join('  ·  ');
}

// ---------------------------------------------------------------- texture UI
$('btnImportImg').addEventListener('click', () => $('fileImg').click());
$('fileImg').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) openImage(f); e.target.value = ''; });
document.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => setPreset(b.dataset.preset)));
$('btnAutoLevels').addEventListener('click', () => {
  if (!analysis) return;
  ctlInputs.black(analysis.p02, false);
  ctlInputs.white(Math.max(analysis.p02 + 0.05, analysis.p98 + 1 / 64), false);
  saveParams();
  computeHeight(); displaceNow();
});
$('btnSuggestRes').addEventListener('click', () => { if (analysis) ctlInputs.resolution(suggestedRes(), true); });

/**
 * Decode an image at its native resolution and bit depth. PNGs are decoded
 * directly (keeps 16-bit height maps); other formats go through the browser
 * decoder with colour management and alpha premultiplication turned off, so
 * the grey values are exactly what the file holds.
 */
async function decodeImage(file) {
  const buf = await file.arrayBuffer();
  const u8 = new Uint8Array(buf);
  const isPng = u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47;
  if (isPng) {
    try {
      const png = decodePng(u8);
      const r = png.resolution;
      const ppi = r && r.unit === 1 && r.x > 0 ? r.x * 0.0254 : null;
      if (!png.palette && png.depth >= 8) {
        return { data: png.data, w: png.width, h: png.height, channels: png.channels, maxVal: 2 ** png.depth - 1, bits: png.depth, ppi };
      }
    } catch (e) { console.warn('PNG decoder fallback', e); }
  }
  const bmp = await createImageBitmap(new Blob([buf]), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  bmp.close();
  return { data: d, w: c.width, h: c.height, channels: 4, maxVal: 255, bits: 8, ppi: jpegPpi(u8) };
}

/** DPI from a JPEG's JFIF header, if present. */
function jpegPpi(u8) {
  if (u8[0] !== 0xff || u8[1] !== 0xd8 || u8[2] !== 0xff || u8[3] !== 0xe0) return null;
  if (String.fromCharCode(u8[6], u8[7], u8[8], u8[9]) !== 'JFIF') return null;
  const unit = u8[13], x = (u8[14] << 8) | u8[15];
  if (!x || x === 1) return null;
  return unit === 1 ? x : unit === 2 ? x * 2.54 : null;
}

function openImage(file) {
  busy('Reading image…', () => decodeImage(file))
    .then((p) => p)
    .then((px) => busy('Analyzing texture…', () => setImage(px, file.name)))
    .catch((e) => setStatus('Could not read image ' + file.name + ': ' + (e && e.message)));
}

// ---------------------------------------------------------------- files
$('btnImportStl').addEventListener('click', () => $('fileStl').click());
$('fileStl').addEventListener('change', async (e) => { const f = e.target.files[0]; if (f) openModel(f); e.target.value = ''; });
$('btnRemesh').addEventListener('click', () => tessellateStep(true));
async function openModel(f) {
  if (/\.(step|stp)$/i.test(f.name)) {
    if (host) {
      // The Claude viewer cannot load the CAD kernel (WebAssembly); the
      // installable app at PWA_URL can.
      setStatus('STEP import needs the CAD kernel, which this viewer cannot load. Use “Get the app” (top right) for STEP files, or import an STL here.');
      $('lnkPwa').classList.add('attention');
      return;
    }
    return loadSTEP(await f.arrayBuffer(), f.name);
  }
  return loadSTL(await f.arrayBuffer(), f.name);
}
$('btnExportStl').addEventListener('click', openExport);

// When hosted as a Claude artifact, saving goes through the `downloads`
// capability (STL is not an allowed extension there, so it is zipped).
let downloads = null;
const host = window.claude;
if (host && typeof host.use === 'function') {
  host.use('downloads').then((d) => { downloads = d; }).catch(() => {});
  host.use('desktop').then(async (d) => {
    if (!d || !d.install) return;
    const st = await d.install.state();
    const btn = $('btnInstall');
    if (st === 'available') { btn.textContent = 'Install app'; btn.onclick = () => d.install.request().catch(() => {}); btn.classList.remove('hidden'); }
    else if (st === 'installed' && d.install.open) { btn.textContent = 'Open desktop app'; btn.onclick = () => d.install.open(); btn.classList.remove('hidden'); }
  }).catch(() => {});
}

// ---------------------------------------------------------------- export tool
const exOpts = () => ({
  matrix: $('exTransform').checked ? (model.updateMatrixWorld(true), model.matrixWorld.elements) : null,
  dropToPlate: $('exDrop').checked,
  unit: $('exUnit').value,
  onlySelected: $('exInclude').value === 'selected',
});
let exCheckTimer = 0;

function openExport() {
  if (!work || !workMesh) return;
  if (!$('exName').value || $('exName').dataset.model !== base.name) {
    $('exName').value = (base.name || 'model').replace(/\.(stl|step|stp)$/i, '') + '_textured';
    $('exName').dataset.model = base.name;
  }
  $('exSettingsRow').style.display = downloads ? '' : 'none';
  $('exportDlg').classList.remove('hidden');
  refreshExportCheck();
  $('exName').focus();
  $('exName').select();
}
function closeExport() { $('exportDlg').classList.add('hidden'); }

/** Mesh check and size preview for the current options. */
function refreshExportCheck() {
  clearTimeout(exCheckTimer);
  const dl = $('exCheck');
  dl.innerHTML = '<dt>Checking…</dt><dd></dd>';
  exCheckTimer = setTimeout(() => withExportWork((ew) => {
    const o = exOpts();
    const b = buildExport(ew.scratch, ew.indices, ew.triSel, o);
    const chk = checkMesh(ew.indices, b.kept, ew.scratch);
    const ascii = $('exFormat').value === 'ascii';
    const bytes = estimateSize(b.count, ascii);
    const u = o.unit, d = u === 'in' ? 3 : u === 'm' ? 4 : 2;
    const mb = bytes / 1048576;
    const row = (k, v, cls = '') => `<dt>${k}</dt><dd class="${cls}">${v}</dd>`;
    const textured = heightMap && selCount() && params.height;
    dl.innerHTML = [
      row('Size', `${b.bbox.x.toFixed(d)} × ${b.bbox.y.toFixed(d)} × ${b.bbox.z.toFixed(d)} ${u}`),
      row('Triangles', b.count.toLocaleString()),
      row('File size', mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`, mb > 500 ? 'warn' : ''),
      row('Watertight', chk.watertight ? 'yes' : o.onlySelected ? 'no (open shell, as chosen)' : `no: ${chk.open} open, ${chk.nonManifold} non-manifold edges`, chk.watertight ? 'ok' : o.onlySelected || !base.inputCheck.watertight ? 'warn' : 'bad'),
      row('Imported STL', base.inputCheck.watertight ? 'watertight' : `already had ${base.inputCheck.open} open edges`, base.inputCheck.watertight ? 'ok' : 'warn'),
      row('Degenerate triangles', chk.degenerate ? chk.degenerate.toLocaleString() : 'none', chk.degenerate ? 'warn' : 'ok'),
      row('Texture applied', textured ? 'yes' : 'no: select an area and load a texture', textured ? 'ok' : 'warn'),
    ].join('');
    $('exNote').textContent = downloads
      ? 'The STL is saved inside a .zip file (this viewer cannot save .stl files directly). Unzip it before slicing.'
      : '';
    $('exportDlg').dataset.ready = '1';
  }), 30);
}
for (const id of ['exFormat', 'exUnit', 'exInclude', 'exTransform', 'exDrop']) $(id).addEventListener('change', refreshExportCheck);
$('exCancel').addEventListener('click', closeExport);
$('exportDlg').addEventListener('click', (e) => { if (e.target === $('exportDlg')) closeExport(); });
$('exportDlg').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeExport(); } });
$('exportForm').addEventListener('submit', (e) => { e.preventDefault(); exportSTL(); });

function exportSTL() {
  if (!workMesh) return;
  const stem = ($('exName').value.trim() || 'model_textured').replace(/\.stl$/i, '').replace(/[\\/:*?"<>|]+/g, '_');
  const ascii = $('exFormat').value === 'ascii';
  const o = exOpts();
  closeExport();
  withExportWork((ew) => {
    const b = buildExport(ew.scratch, ew.indices, ew.triSel, o);
    const bytes = ascii ? writeAsciiSTL(b.soup, stem.replace(/\s+/g, '_')) : writeBinarySTL(b.soup);
    if (downloads) {
      const files = [{ name: stem + '.stl', data: bytes }];
      if ($('exSettings').checked) {
        const meta = { app: 'TXTUR_MKR', model: base.name, texture: texLabel, units: o.unit, settings: params };
        files.push({ name: stem + '_settings.json', data: new TextEncoder().encode(JSON.stringify(meta, null, 2)) });
      }
      downloads.save({ filename: stem + '.zip', data: zipStore(files) })
        .then(() => setStatus(`Saved ${stem}.zip (contains ${stem}.stl, ${b.count.toLocaleString()} triangles)`))
        .catch((e) => setStatus(e && e.code === 'declined' ? 'Export cancelled' : 'Export failed: ' + ((e && e.message) || e)));
      return;
    }
    if (host) { setStatus('Saving files is not available in this view'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], { type: 'model/stl' }));
    a.download = stem + '.stl';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    setStatus(`Exported ${stem}.stl (${b.count.toLocaleString()} triangles)`);
  }, 'Exporting STL…');
}

// ---------------------------------------------------------------- texture creator
// The pattern generator / image prep tool. "Use on model" loads its height
// map into the Texture panel exactly like an imported image.
const creator = createCreator($('creatorHost'), {
  getDownloads: () => downloads,
  hosted: !!host,
  close: () => creator.close(),
  onClose: () => { $('btnCreator').classList.remove('active'); requestRender(); },
  onUse: (px, label) => {
    creator.close();
    busy('Applying texture…', () => setImage(px, label))
      .then(() => setStatus(selCount()
        ? `${label} applied to the selected surfaces`
        : base ? `${label} loaded. Select surfaces to apply it.` : `${label} loaded. Import an STL or STEP to apply it.`))
      .catch((e) => setStatus('Could not use the texture: ' + (e && e.message)));
  },
});
const toggleCreator = () => {
  if (creator.isOpen()) { creator.close(); return; }
  creator.open();
  $('btnCreator').classList.add('active');
};
$('btnCreator').addEventListener('click', toggleCreator);
$('btnCreateTex').addEventListener('click', toggleCreator);

window.addEventListener('dragover', (e) => { if (creator.isOpen()) return; e.preventDefault(); $('drop').classList.remove('hidden'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').classList.add('hidden'); });
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  if (creator.isOpen()) return;
  $('drop').classList.add('hidden');
  for (const f of e.dataTransfer.files) {
    if (/\.(stl|step|stp)$/i.test(f.name)) await openModel(f);
    else if (f.type.startsWith('image/')) openImage(f);
  }
});

window.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea') || !$('exportDlg').classList.contains('hidden')) return;
  if (creator.isOpen()) return; // the creator handles its own keys
  const k = e.key.toLowerCase();
  if (k === 'c' && !e.ctrlKey && !e.metaKey && !e.altKey) { toggleCreator(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'o') { e.preventDefault(); $('fileStl').click(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 's') { e.preventDefault(); openExport(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'a') { e.preventDefault(); selectAll(); return; }
  if (e.ctrlKey || e.metaKey) return;
  if (polyActive() && polyPts.length) {
    if (k === 'enter') { e.preventDefault(); polyApply(e.altKey ? 'remove' : e.shiftKey ? 'add' : 'replace'); return; }
    if (k === 'backspace' || k === 'delete') { e.preventDefault(); polyPts.pop(); drawPoly(); updatePolyButtons(); return; }
    if (k === 'escape') { polyClear(); return; }
  }
  if (k === 's') setTool('select');
  else if (k === 'w') setTool('translate');
  else if (k === 'e') setTool('rotate');
  else if (k === 'r') setTool('scale');
  else if (k === 'f') frame();
  else if (k === 'o') setProjection(camera !== orthoCam);
  else if (k === 't') setView('top');
  else if (k === 'i') selectInvert();
  else if (k === 'escape') selectClear();
  else if (k === '1') setSelMode('surface');
  else if (k === '2') setSelMode('fill');
  else if (k === '3') setSelMode('brush');
  else if (k === '4') setSelMode('marquee');
  else if (k === '[' ) ctlInputs.brushRadius(params.brushRadius / 1.2, true);
  else if (k === ']') ctlInputs.brushRadius(params.brushRadius * 1.2, true);
});

// ---------------------------------------------------------------- collapsible panel sections
// Click a section header to collapse/expand it; Alt+click shows only that
// section. The open/closed state is remembered between visits.
{
  const KEY = 'txtur-collapsed';
  let closed = [];
  try { closed = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { /* ignore */ }
  const sections = [...document.querySelectorAll('#panel section')];
  const save = () => {
    const names = sections.filter((x) => x.classList.contains('collapsed')).map((x) => x.querySelector('h2').textContent);
    try { localStorage.setItem(KEY, JSON.stringify(names)); } catch { /* ignore */ }
  };
  for (const sec of sections) {
    const h = sec.querySelector('h2');
    h.tabIndex = 0;
    h.setAttribute('role', 'button');
    const sync = () => h.setAttribute('aria-expanded', String(!sec.classList.contains('collapsed')));
    if (closed.includes(h.textContent)) sec.classList.add('collapsed');
    sync();
    const toggle = (only) => {
      if (only) for (const o of sections) { o.classList.toggle('collapsed', o !== sec); o.querySelector('h2').setAttribute('aria-expanded', String(o === sec)); }
      else { sec.classList.toggle('collapsed'); sync(); }
      save();
      if (!sec.classList.contains('collapsed') && sec.querySelector('#cvTiling')) scheduleTilingPreview();
    };
    h.addEventListener('click', (e) => toggle(e.altKey));
    h.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(e.altKey); } });
  }
}

// ---------------------------------------------------------------- installable web app (PWA)
// Hosted copy that Chrome/Edge can install to the taskbar, dock or Chrome apps.
const PWA_URL = 'https://n2thewild.github.io/TXTUR_MKR/';
{
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const canSW = 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost') && !host;
  if (canSW) navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('Service worker not registered', e));
  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    if (!standalone) $('btnPwaInstall').classList.remove('hidden');
  });
  $('btnPwaInstall').addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    const choice = await deferred.userChoice.catch(() => null);
    deferred = null;
    if (choice && choice.outcome === 'accepted') $('btnPwaInstall').classList.add('hidden');
  });
  window.addEventListener('appinstalled', () => { $('btnPwaInstall').classList.add('hidden'); setStatus('TXTUR_MKR installed. Launch it from your taskbar, dock or chrome://apps.'); });
  // Inside the Claude viewer or the desktop build, point to the installable copy.
  if ((host || location.protocol === 'file:') && !standalone) {
    const a = $('lnkPwa');
    a.href = PWA_URL;
    a.classList.remove('hidden');
  }
  // Opening .stl files from the OS once installed (file_handlers).
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => {
      for (const h of params.files || []) {
        const f = await h.getFile();
        if (/\.(stl|step|stp)$/i.test(f.name)) await openModel(f);
      }
    });
  }
}

// Exposed for automated testing.
window.__txtur = { mesh: { subdivide }, get base() { return base; }, loadSTL, setPreset, selectAll, params, get work() { return work; }, get selected() { return selCount(); }, select: (ids) => { const set = new Set(ids); for (let t = 0; t < sel.length; t++) sel[t] = set.has(base.surfaceOf[t]) ? 1 : 0; updateSelectionHighlight(); return rebuildNow(); }, setSelMode, exportSTL };

updateLight();
updateStats();
setTool('select');
setSelMode(params.selMode || 'surface');
updateModelInfo();

// ---------------------------------------------------------------- my patterns
// Save the current texture (its height map plus every height-map, tiling,
// mapping and displacement setting) to the browser, and bring it back later.
{
  let current = null; // id of the pattern last applied or saved
  const status = (t) => { setStatus(t); setTimeout(() => setStatus(), 3000); };
  const fail = (what) => (e) => status(`${what}: ${(e && e.message) || e}`);
  const safeName = (n) => n.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'pattern';

  function snapshot() {
    const s = {};
    for (const k of PATTERN_KEYS) s[k] = params[k];
    return s;
  }
  function applySettings(st) {
    const rebuild = ['falloffPos', 'falloffStop'].some((k) => k in st && st[k] !== params[k]);
    for (const k of PATTERN_KEYS) {
      if (!(k in st)) continue;
      const v = st[k];
      params[k] = v;
      if (ctlInputs[k]) { ctlInputs[k](v, false); continue; }
      const el = $(k);
      if (el && el.type === 'checkbox') el.checked = !!v;
      else if (el && el.tagName === 'SELECT') el.value = v;
    }
    setTileDir(params.offsetDir || 'rows');
    setFalloffPos(params.falloffPos || 'inside');
    updateBlendVisibility();
    saveParams();
    return rebuild;
  }
  function canvasUrl(src, max) {
    if (!src || !src.width) return null;
    const s = Math.min(1, max / Math.max(src.width, src.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(src.width * s)); c.height = Math.max(1, Math.round(src.height * s));
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  }
  const loadImg = (url) => new Promise((res) => {
    if (!url) { res(null); return; }
    const im = new Image();
    im.onload = () => {
      const c = document.createElement('canvas');
      c.width = im.naturalWidth; c.height = im.naturalHeight;
      c.getContext('2d').drawImage(im, 0, 0);
      res(c);
    };
    im.onerror = () => res(null);
    im.src = url;
  });

  async function save() {
    if (!rawMap) { status('Pick a preset or import an image first, then save it as a pattern'); return; }
    const list = await listPatterns().catch(fail('Could not open pattern storage'));
    if (!list) return;
    let name = $('patName').value.trim();
    if (!name) {
      const stem = (texLabel || 'Pattern').replace(/\.[a-z0-9]+$/i, '');
      let i = 1; name = stem;
      while (list.some((p) => p.name === name)) name = `${stem} ${++i}`;
    }
    const same = list.find((p) => p.name === name);
    const now = Date.now();
    try { drawTilingPreview(); } catch { /* preview only */ }
    const rec = {
      id: same ? same.id : 'p' + now.toString(36) + Math.random().toString(36).slice(2, 6),
      name, label: texLabel || '', settings: snapshot(),
      map: packMap(downsampleArea(rawMap, 2048)),
      preview: canvasUrl(srcCanvas, 512),
      thumb: canvasUrl($('cvTiling') && $('cvTiling').width ? $('cvTiling') : $('cvHeight'), 160),
      created: same ? same.created : now, updated: now,
    };
    await busy('Saving pattern…', () => putPattern(rec))
      .then(() => { current = rec.id; $('patName').value = ''; status(`${same ? 'Updated' : 'Saved'} pattern "${name}"`); render(); })
      .catch(fail('Could not save the pattern'));
  }

  async function apply(id) {
    const p = await getPattern(id).catch(fail('Could not read the pattern'));
    if (!p) return;
    const canvas = await loadImg(p.preview);
    busy('Applying pattern…', () => {
      const rebuild = applySettings(p.settings || {});
      rawMap = unpackMap(p.map);
      srcImage = null;
      srcCanvas = canvas || (() => {
        const c = document.createElement('canvas');
        c.width = rawMap.w; c.height = rawMap.h;
        c.getContext('2d').putImageData(new ImageData(toRGBA(rawMap), rawMap.w, rawMap.h), 0, 0);
        return c;
      })();
      texLabel = p.name;
      current = p.id;
      textureChanged(`Pattern: ${p.name}${p.label ? ` (from ${p.label})` : ''} · ${rawMap.w}×${rawMap.h}px`);
      updateStats();
      if (rebuild) scheduleRebuild();
      scheduleTilingPreview();
    }).then(() => { render(); status(`Applied pattern "${p.name}"`); });
  }

  async function exportOne(id) {
    const p = await getPattern(id).catch(fail('Could not read the pattern'));
    if (!p) return;
    const blob = patternZip(p);
    const fn = `${safeName(p.name)}.txtur-pattern.zip`;
    if (downloads) {
      downloads.save({ filename: fn, data: blob }).then(() => status(`Saved ${fn}`))
        .catch((e) => status(e && e.code === 'declined' ? 'Export cancelled' : 'Export failed: ' + ((e && e.message) || e)));
      return;
    }
    if (host) { status('Saving files is not available in this view'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = fn; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    status(`Exported ${fn}`);
  }

  async function importFile(f) {
    try {
      const rec = patternFromZip(await f.arrayBuffer());
      const list = await listPatterns();
      let name = rec.name, i = 1;
      while (list.some((p) => p.name === name)) name = `${rec.name} (${++i})`;
      rec.name = name;
      await putPattern(rec);
      await render();
      apply(rec.id);
    } catch (e) { status(`Could not import ${f.name}: ${(e && e.message) || e}`); }
  }

  async function rename(id, el) {
    const p = await getPattern(id);
    if (!p) return;
    const inp = document.createElement('input');
    inp.value = p.name; inp.maxLength = 80;
    el.replaceChildren(inp);
    inp.focus(); inp.select();
    let done = false;
    const finish = async (ok) => {
      if (done) return; done = true;
      const v = inp.value.trim();
      if (ok && v && v !== p.name) { p.name = v; p.updated = Date.now(); await putPattern(p).catch(fail('Could not rename')); }
      render();
    };
    inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
    inp.addEventListener('blur', () => finish(true));
    inp.addEventListener('click', (e) => e.stopPropagation());
  }

  async function render() {
    const box = $('patList');
    let list;
    try { list = await listPatterns(); } catch (e) {
      box.innerHTML = '<p class="muted">Saving patterns needs browser storage, which is not available in this view. Use the installed app.</p>';
      return;
    }
    if (!list.length) { box.innerHTML = '<p class="muted">Patterns you save appear here. Click one to apply it.</p>'; return; }
    box.replaceChildren(...list.map((p) => {
      const d = document.createElement('div');
      d.className = 'pat' + (p.id === current ? ' current' : '');
      d.title = `${p.name}${p.label ? `\nfrom ${p.label}` : ''}\nClick to apply`;
      const img = document.createElement('img');
      img.alt = ''; if (p.thumb || p.preview) img.src = p.thumb || p.preview;
      const nm = document.createElement('div');
      nm.className = 'nm'; nm.textContent = p.name;
      const acts = document.createElement('div');
      acts.className = 'acts';
      const mk = (txt, title, fn) => { const b = document.createElement('button'); b.textContent = txt; b.title = title; b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); }); return b; };
      acts.append(
        mk('✎', 'Rename', () => rename(p.id, nm)),
        mk('⤓', 'Export as a .zip file (to back up or share)', () => exportOne(p.id)),
        mk('✕', 'Delete', (b) => {
          if (!d.classList.contains('confirm')) {
            d.classList.add('confirm'); b.classList.add('danger'); b.textContent = 'Delete?';
            setTimeout(() => { if (b.isConnected) { d.classList.remove('confirm'); b.classList.remove('danger'); b.textContent = '✕'; } }, 3000);
            return;
          }
          deletePattern(p.id).then(() => { if (current === p.id) current = null; status(`Deleted pattern "${p.name}"`); render(); }).catch(fail('Could not delete'));
        }),
      );
      d.append(img, nm, acts);
      d.addEventListener('click', () => apply(p.id));
      return d;
    }));
  }

  $('btnPatSave').addEventListener('click', save);
  $('patName').addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') save(); });
  $('btnPatImport').addEventListener('click', () => $('filePat').click());
  $('filePat').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importFile(f); e.target.value = ''; });
  window.__txtur && (window.__txtur.patterns = { save, apply, render, listPatterns });
  render();
}
