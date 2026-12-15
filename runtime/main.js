/**
 * main.js — Aftershock Offline WebGPU Runtime.
 * Connects the full offline game: stage.js + kiln workers (all 6 maps),
 * standing city (fixed), collapsing debris & vehicles (moving),
 * explosions/fire/smoke + procedural Web Audio (bursts + audio.js),
 * flying rockets & shells (ordnance), real demolition strikes, and fly/walk controls.
 */
import { parseWorld, loadWorld } from "./loader.mjs";
import { Host, installGlobal } from "./gpu.mjs";
import { Scheduler } from "./scheduler.mjs";
import { compose } from "./render.mjs";
import { buildBindGroups, uploadCamera, createPipeline, createShadowPipeline, createWaterPipeline, createGravelPipeline, createSkyPipeline, createPortalPipeline, uploadPortalCamera, buildMeshBuffers, renderFrame } from "./draw.mjs";
import { createGlbCarRenderer } from "./glb.mjs";

const SRC = "../aftershock-src/";
const el = id => document.getElementById(id);
const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(2) + " M" : n >= 1e3 ? (n / 1e3).toFixed(1) + " k" : String(n | 0);

const log = [];
const say = m => {
  log.push(m);
  const node = el("log");
  if (node) { node.textContent = log.join("\n"); node.scrollTop = 1e9; }
};

// Wrap Worker so Aftershock's relative worker paths ("kiln.js", "polish.js",
// "taskPeer.js", "tables.js", "kilns/...") resolve inside ../aftershock-src/ as ES modules.
const NativeWorker = globalThis.Worker;
const activeWorkers = new Set();
let activeDevice = null;
globalThis.Worker = function PatchedWorker(url, opts) {
  let resolved = url;
  if (typeof url === "string" && !/^(https?:|blob:|data:|\/|\.\.)/.test(url)) {
    resolved = new URL(SRC + url, window.location.href).href;
  }
  say("spawn Worker: " + url);
  const w = new NativeWorker(resolved, { ...(opts || {}), type: "module" });
  activeWorkers.add(w);
  const origTerm = w.terminate.bind(w);
  w.terminate = () => { activeWorkers.delete(w); return origTerm(); };
  w.addEventListener("error", e => {
    const loc = e.filename ? ` @${e.filename.split("/").pop()}:${e.lineno}` : "";
    say(`worker error (${url}): ${e.message || "unknown"}${loc}`);
  });
  return w;
};
window.addEventListener("beforeunload", () => {
  for (const w of activeWorkers) { try { w.terminate(); } catch {} }
  try { activeDevice?.destroy?.(); } catch {}
});

// Wrap [x, y, z] rotation tuples so both index access and .x/.y/.z work.
function wrapVec3(v) {
  if (!Array.isArray(v)) return v;
  const arr = [...v];
  Object.defineProperties(arr, {
    x: { get() { return this[0]; }, set(val) { this[0] = val; }, enumerable: true },
    y: { get() { return this[1]; }, set(val) { this[1] = val; }, enumerable: true },
    z: { get() { return this[2]; }, set(val) { this[2] = val; }, enumerable: true },
  });
  return arr;
}
function wrapAt(v) {
  if (!Array.isArray(v)) return v;
  const arr = [...v];
  Object.defineProperties(arr, {
    space: { get() { return this[0]; }, set(val) { this[0] = val; }, enumerable: true },
    x:     { get() { return this[1]; }, set(val) { this[1] = val; }, enumerable: true },
    y:     { get() { return this[2]; }, set(val) { this[2] = val; }, enumerable: true },
    z:     { get() { return this[3]; }, set(val) { this[3] = val; }, enumerable: true },
  });
  return arr;
}

const WEAPONS = [
  { key: "1", code: "Digit1", tool: 0,  name: "Rocket",  mat: 0, desc: "Rocket Launcher — Press Tab or pick a variant (Rocket / Meteor / Faultline / Deep Bore / Ray Gun / Nuke)!" },
  { key: "2", code: "Digit2", tool: 1,  name: "Cutter",  mat: 0, desc: "Laser cutter — Hold Left-click to slice cleanly through walls and columns." },
  { key: "3", code: "Digit3", tool: 2,  name: "Torch",   mat: 0, desc: "Flamethrower — Hold Left-click to scorch, ignite structures, and shatter glass." },
  { key: "4", code: "Digit4", tool: 3,  name: "Vortex",  mat: 0, desc: "Gravity well — Pulls loose building chunks in and hurls them outward." },
  { key: "5", code: "Digit5", tool: 4,  name: "Charge",  mat: 0, desc: "Remote C4 — Left-click to plant charges; press E or Right-click to detonate!" },
  { key: "6", code: "Digit6", tool: 5,  name: "Build",   mat: 7, desc: "Material brush — Left-click to place, Right-click to erase; Tab cycles material." },
  { key: "7", code: "Digit7", tool: 6,  name: "Orbital", mat: 0, desc: "Orbital strike — Calls down a massive multi-stage bombardment on the target." },
  { key: "8", code: "Digit8", tool: 7,  name: "Sledge",  mat: 0, desc: "Sledgehammer — Heavy close-range structural smash." },
  { key: "9", code: "Digit9", tool: 9,  name: "Cannon",  mat: 0, desc: "Heavy penetrator cannon — Fires high-velocity armor-piercing shells." },
  { key: "Z", code: "KeyZ",   tool: 13, name: "Sling",   mat: 0, desc: "Telekinetic Sling — Left-click to lift/hurl whole cars & building chunks; Right-click to drop." },
  { key: "0", code: "Digit0", tool: 10, name: "Winch",   mat: 0, desc: "Harpoon cable winch — Left-click twice to anchor & pull surfaces together; Right-click to cut." },
  { key: "P", code: "KeyP",   tool: 11, name: "Portals", mat: 0, desc: "Portal gun — Left-click for Cyan portal, Right-click for Coral portal (live portal vision!)." },
  { key: "G", code: "KeyG",   tool: 12, name: "Gravity", mat: 0, desc: "Gravity gun — Right-click to grab/drop cars & debris; Left-click to punt or hurl!" },
  { key: "K", code: "KeyK",   tool: 8,  name: "Demo",    mat: 0, desc: "Controlled demolition / Dam breach / Sink ship — Triggers signature map destruction." },
];

const BUILD_MATERIALS = [
  { mat: 7,  name: "Brick" },
  { mat: 5,  name: "Concrete" },
  { mat: 6,  name: "Reinf. Conc" },
  { mat: 11, name: "Steel" },
  { mat: 8,  name: "Timber" },
  { mat: 10, name: "Glass" },
  { mat: 17, name: "Explosive Fuel" },
  { mat: 57, name: "Neon" },
];

const MAP_VIEWS = {
  2:   { name: "Meridian",     at: [0, 32, -55],     yaw: 0,     pitch: -0.30, walkAt: [18.39, 1.8, 11.52] },
  102: { name: "Miami",        at: [0, 34, -68],     yaw: 0,     pitch: -0.28, walkAt: [0, 2.2, 0] },
  4:   { name: "Riptide",      at: [-10, 38, -72],   yaw: 0.12,  pitch: -0.32, walkAt: [0, 12, -20] },
  5:   { name: "Capsize",      at: [-148, 54, -138], yaw: 0.78,  pitch: -0.24, walkAt: [0, 20, 0] },
  101: { name: "Sweet Hollow", at: [0, 30, -52],     yaw: 0,     pitch: -0.32, walkAt: [0, 2.2, 0] },
  100: { name: "Twin Spires",  at: [0, 52, -88],     yaw: 0,     pitch: -0.24, walkAt: [0, 2.2, -30] },
};

const MAP_LANDMARKS = {
  2: [
    { name: "Downtown Skyline",  at: [0, 32, -55],     yaw: 0,     pitch: -0.30 },
    { name: "North Pier & Crane",at: [13, 30, -2],     yaw: 3.14,  pitch: -0.18 },
    { name: "Meridian Hotel",    at: [-2.2, 16, 18],   yaw: 3.14,  pitch: -0.24 },
    { name: "Exchange Bank",     at: [30, 18, -10],    yaw: 3.14,  pitch: -0.26 },
    { name: "Southgate Plaza",   at: [14, 18, 52],     yaw: -0.35, pitch: -0.18 },
    { name: "Helipad Roof",      at: [-22, 42, -16],   yaw: 0.9,   pitch: -0.34 },
  ],
  4: [
    { name: "Bay & Red Span",    at: [-10, 38, -72],   yaw: 0.12,  pitch: -0.32 },
    { name: "Crown Dam Crest",   at: [24, 52, -58],    yaw: -2.4,  pitch: -0.34 },
    { name: "Marina Promenade",  at: [-38, 12, 42],    yaw: 0.85,  pitch: -0.12 },
    { name: "Cable Car Ridge",   at: [48, 36, 10],     yaw: -1.65, pitch: -0.28 },
  ],
  5: [
    { name: "Odyssey Full Hull", at: [-148, 54, -138], yaw: 0.78,  pitch: -0.24 },
    { name: "Sun Deck & Slides", at: [24, 56, -42],    yaw: -0.45, pitch: -0.32 },
    { name: "Rooftop Pool",      at: [34, 52, -10],    yaw: -1.55, pitch: -0.28 },
    { name: "Stern & Wake",      at: [0, 38, 215],     yaw: 3.14,  pitch: -0.18 },
  ],
  102: [
    { name: "Ocean Drive",       at: [46, 14, 13],     yaw: 0.21,  pitch: -0.12 },
    { name: "Sail Club Sky Pool",at: [36.5, 45, -63],  yaw: -1.28, pitch: -0.20 },
    { name: "South Beach",       at: [88, 24, 42],     yaw: -1.0,  pitch: -0.18 },
    { name: "Biscayne Panorama", at: [72, 58, 143],    yaw: -2.7,  pitch: -0.30 },
    { name: "Port Miami",        at: [-92, 26, 74],    yaw: 2.15,  pitch: -0.22 },
  ],
  101: [
    { name: "Main Street",       at: [0, 30, -52],     yaw: 0,     pitch: -0.32 },
    { name: "Diner & Bus Stop",  at: [-24, 10, -14],   yaw: 0.72,  pitch: -0.15 },
    { name: "Hillside Overlook", at: [42, 34, 48],     yaw: -2.35, pitch: -0.30 },
  ],
  100: [
    { name: "Twin Spires Plaza", at: [0, 52, -88],     yaw: 0,     pitch: -0.24 },
    { name: "Waterfront Canal",  at: [58, 26, -24],    yaw: -1.45, pitch: -0.18 },
    { name: "High Roof View",    at: [-46, 74, 44],    yaw: 2.35,  pitch: -0.42 },
  ],
};

let toastTimer = 0;
function showToast(msg) {
  const node = el("toast");
  if (!node) return;
  node.textContent = msg;
  node.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("show"), 2200);
}

async function boot() {
  // ---- Real local entity store for spawn() / having() / changed() / destroy()
  const entitiesByComp = new Map();
  const changedByComp = new Map();
  const spawnedByKey = new Map();

  globalThis.pointer = { touch: false, x: 0, y: 0, down: false, buttons: 0 };
  globalThis.__spawns = [];
  globalThis.__spawnedByKey = spawnedByKey;
  globalThis.spawn = spec => {
    const d = spec && typeof spec === "object" ? { ...spec } : {};
    if (Array.isArray(d.at)) d.at = wrapAt(d.at);
    if (Array.isArray(d.rotation)) d.rotation = wrapVec3(d.rotation);
    if (d.eye && typeof d.eye === "object" && !d.eye.look) {
      d.eye.look = { turn: 0, tilt: 0, locked: false };
    }
    const key = d.stage ? "stage" : d.bursts ? "bursts" : d.ordnance ? "ordnance"
              : d.rotor ? "rotor" : d.colony ? "colony" : d.warning ? "warning"
              : d.cord ? "cord" : d.crowd ? "crowd" : d.aperture ? "aperture"
              : d.flow ? "flow" : d.survey ? "survey" : d.weather ? "weather"
              : d.eye ? "eye" : d.looseView ? "looseView" : Object.keys(d)[0] || "anon";
    globalThis.__spawns.push(key);
    const obj = { key, ...d, count: 0 };
    const proxy = new Proxy(obj, {
      get: (o, k) => (k in o ? o[k] : () => {}),
      set: (o, k, v) => {
        if (k === "at" && Array.isArray(v)) o[k] = wrapAt(v);
        else if (k === "rotation" && Array.isArray(v)) o[k] = wrapVec3(v);
        else o[k] = v;
        return true;
      },
    });
    if (!spawnedByKey.has(key)) spawnedByKey.set(key, proxy);
    for (const k of Object.keys(d)) {
      let set = entitiesByComp.get(k);
      if (!set) { set = new Set(); entitiesByComp.set(k, set); }
      set.add(proxy);
      let ch = changedByComp.get(k);
      if (!ch) { ch = []; changedByComp.set(k, ch); }
      ch.push(proxy);
    }
    return proxy;
  };
  globalThis.destroy = entity => {
    for (const set of entitiesByComp.values()) set.delete(entity);
  };
  const eventListeners = new Map();
  globalThis.on = (ev, fn) => {
    if (typeof fn !== "function") return;
    let list = eventListeners.get(ev);
    if (!list) { list = []; eventListeners.set(ev, list); }
    list.push(fn);
  };
  globalThis.having = comp => [...(entitiesByComp.get(comp) || [])];
  globalThis.haptic = () => {};
  globalThis.changed = comp => {
    const ch = changedByComp.get(comp);
    if (!ch || !ch.length) return [];
    changedByComp.set(comp, []);
    return ch;
  };
  globalThis.canvas = el("gl");
  globalThis.__host_pointer = globalThis.pointer;
  globalThis.__host_spawn = globalThis.spawn;
  // Support ?map=<id> URL parameter for clean fresh-tab boot of large maps (e.g. ?map=102 for Miami)
  const urlParams = new URLSearchParams(window.location.search);
  const initialMapId = Number(urlParams.get("map")) || 2;
  const initialZombies = urlParams.get("zombies") === "1";
  const initPrefix = initialMapId >= 100 ? "m" + initialMapId.toString(36) + "-" : initialMapId === 5 ? "cap-" : initialMapId === 4 ? "rip-" : "";
  globalThis.room = {
    name: initialZombies
      ? `.solo-z${initialMapId}-00000000000000000000000000000000`
      : `.solo-${initPrefix}offline00000000000000000000000000`,
    owner: true,
    build: true,
  };
  globalThis.me = { id: "local", builds: true, reduceFlashing: false };
  globalThis.detail = 1;
  globalThis.time = { now: 0, scale: 1 };
  globalThis.mainCamera = {
    at: { x: 0, y: 32, z: -55 },
    forward: { x: 0, y: -0.30, z: 0.95 },
    up: { x: 0, y: 0.95, z: 0.30 },
    right: { x: -1, y: 0, z: 0 },
    fov: 1.05,
    resolution: { x: 1280, y: 720 },
  };

  // ---- WebGPU init (before loadWorld so early Worker/buffer writes flow to GPU!)
  let device = null, gpuName = "no WebGPU";
  try {
    const a = await navigator.gpu?.requestAdapter();
    if (a) {
      const requiredLimits = {};
      if (a.limits?.maxStorageBuffersPerShaderStage >= 16) {
        requiredLimits.maxStorageBuffersPerShaderStage = 16;
      } else if (a.limits?.maxStorageBuffersPerShaderStage > 8) {
        requiredLimits.maxStorageBuffersPerShaderStage = a.limits.maxStorageBuffersPerShaderStage;
      }
      device = await a.requestDevice({ requiredLimits });
      activeDevice = device;
      device.addEventListener?.("uncapturederror", e => say("gpu error: " + e.error.message));
      gpuName = (a.info?.description || "WebGPU").slice(0, 64);
    }
  } catch (e) { say("adapter: " + e.message); }
  say("device: " + gpuName);

  // Keep Host metadata-only (null device) so loadWorld() doesn't double-allocate ~350 MB of unused GPU buffers/textures
  const host = new Host(null);
  installGlobal(host);
  const scheduler = new Scheduler(host);

  // Allocate shared WebGPU resources early so tables.js / stage.js writes land on GPU immediately
  const res = device ? buildBindGroups(device) : null;
  const arrayToName = new WeakMap();
  const earlyWrites = [];
  let bootDone = false;
  let liveSolidRows = 0;
  let liveLooseRows = 0;
  let liveGreenRows = 0;
  let livePaneRows = 0;
  let syncedPaneRows = 0;
  let liveBankRows = 0;
  let liveGranuleRows = 0;

  function performGpuWrite(target, offset = 0, count, words) {
    if (!res || !device) return host.writeBuffer(target, offset, count, words);
    const name = typeof target === "string" ? target : arrayToName.get(target);
    if (!name) {
      // Buffer not yet mapped (e.g. shapes.js tables.js finished during loadWorld); save & replay once!
      if (!bootDone && words && words.byteLength > 0 && words.byteLength < 16 * 1024 * 1024) {
        const copy = new Uint8Array(words.byteLength);
        copy.set(new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        earlyWrites.push({ target, offset, count, words: new words.constructor(copy.buffer) });
      }
      return host.writeBuffer(target, offset, count, words);
    }
    const gpuBuf = res.buffers.byName.get(name);
    if (!gpuBuf) return 0;
    const src = words || (ArrayBuffer.isView(target) ? target : null);
    if (!src) return 0;
    const bpe = src.BYTES_PER_ELEMENT || 4;
    const elems = count != null ? (count | 0) : (src.length - (words ? 0 : (offset | 0)));
    const srcByteOff = words ? src.byteOffset : src.byteOffset + (offset | 0) * bpe;
    const dstByteOff = (offset | 0) * bpe;
    const byteLen = Math.min(elems * bpe, gpuBuf.size - dstByteOff, src.buffer.byteLength - srcByteOff);
    if (byteLen > 0 && dstByteOff >= 0 && dstByteOff < gpuBuf.size) {
      device.queue.writeBuffer(gpuBuf, dstByteOff, src.buffer, srcByteOff, byteLen);
      if (name === "cityFxSolids") {
        const endRow = Math.ceil((dstByteOff + byteLen) / 16);
        if (endRow > liveSolidRows) liveSolidRows = endRow;
      } else if (name === "cityFxLoose") {
        const endRow = Math.ceil((dstByteOff + byteLen) / 16);
        if (endRow > liveLooseRows) liveLooseRows = endRow;
      } else if (name === "cityFxGreen") {
        const endRow = Math.ceil((dstByteOff + byteLen) / 16);
        if (endRow > liveGreenRows) liveGreenRows = endRow;
      } else if (name === "cityFxPanes") {
        const endRow = Math.ceil((dstByteOff + byteLen) / 16);
        if (endRow > livePaneRows) livePaneRows = endRow;
      } else if (name === "cityFxBank") {
        const endRow = Math.ceil((dstByteOff + byteLen) / 12);
        if (endRow > liveBankRows) liveBankRows = endRow;
      } else if (name === "cityFxGranules") {
        const endRow = Math.ceil((dstByteOff + byteLen) / 12);
        if (endRow > liveGranuleRows) liveGranuleRows = endRow;
      }
    }
    return elems;
  }
  globalThis.gpu.writeBuffer = performGpuWrite;

  // ---- Load world.yml + moving.js
  const yml = await (await fetch(SRC + "world.yml")).text();
  const tools = parseWorld(yml);
  if (!tools.includes("moving")) tools.push("moving");
  say(`world.yml -> ${tools.length} tools (incl. moving)`);

  const t0 = performance.now();
  const report = await loadWorld({ base: SRC, tools, host, scheduler });
  report.ms = performance.now() - t0;
  say(`loaded ${report.loaded.length}/${report.tools} in ${report.ms.toFixed(0)} ms`);

  // ---- Compile every shader the tools export (reusing exact modules loaded by loadWorld!)
  const prelude = await (await fetch("./prelude.wgsl")).text();
  const shaders = new Map();
  const modules = report.modules;
  const compileReport = { ok: [], failed: [], total: 0 };
  window.__compileReport = compileReport;
  if (device) {
    const resources = new Set([...prelude.matchAll(/var\s*<[^>]*>\s+([\w$]+)\s*:/g)].map(m => m[1]));
    const pending = [];
    for (const t of report.loaded.map(l => l.name)) {
      const mod = modules.get(t);
      if (!mod) continue;
      const c = compose({ name: t, shader: mod.shader, attributes: mod.attributes }, prelude, resources);
      if (!c) continue;
      compileReport.total++;
      try {
        const sm = device.createShaderModule({ code: c.source, label: t });
        shaders.set(t, { sm, source: c.source, mod, vertexAttrs: c.vertexAttrs });
        pending.push({ name: t, sm, lines: c.source.split("\n") });
      } catch (e) {
        say(`compile ${t}: ${e.message}`);
        compileReport.failed.push({ name: t, errors: [{ line: 0, msg: e.message, code: "" }] });
      }
    }
    for (const p of pending) {
      const info = await p.sm.getCompilationInfo();
      const errs = info.messages.filter(m => m.type === "error");
      if (errs.length) {
        compileReport.failed.push({
          name: p.name,
          errors: errs.map(e => ({
            line: e.lineNum, col: e.linePos, msg: e.message,
            code: (p.lines[e.lineNum - 1] || "").trim().slice(0, 140),
          })),
        });
      } else {
        compileReport.ok.push(p.name);
      }
    }
    say(`compiled ${compileReport.ok.length}/${compileReport.total} clean (${compileReport.failed.length} failed)`);
    for (const f of compileReport.failed) {
      say(`FAIL ${f.name}: ` + f.errors.slice(0, 3).map(e => `L${e.line}: ${e.msg} [${e.code}]`).join(" | "));
    }
  }

  // ---- Canvas & auto-resize
  const canvas = el("gl");
  const ctx = canvas.getContext("webgpu");
  let format = "bgra8unorm";
  const depthFormat = "depth24plus";
  let depthTex = null, depthView = null;

  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.max(320, Math.floor(window.innerWidth * dpr));
    const h = Math.max(240, Math.floor(window.innerHeight * dpr));
    if (canvas.width === w && canvas.height === h && depthView) return;
    canvas.width = w;
    canvas.height = h;
    if (device) {
      depthTex?.destroy?.();
      depthTex = device.createTexture({
        size: [w, h], format: depthFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      depthView = depthTex.createView();
    }
  }
  if (ctx && device) {
    format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: "opaque" });
  }
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);

  // ---- Interactive camera + Fly/Walk physics state
  const initPreset = MAP_VIEWS[initialMapId] || MAP_VIEWS[2];
  const camState = {
    at: [...initPreset.at],
    vel: [0, 0, 0],
    yaw: initPreset.yaw,
    pitch: initPreset.pitch,
    fov: 1.05,
    fly: !initialZombies,
    night: initialZombies,
    nightBlend: initialZombies ? 1 : 0,
    storm: false,
    stormBlend: 0,
    flash: 0,
    nextFlashAt: 4,
    slow: false,
    viewIdx: 0,
    grapple: null,
    loads: false,
    glbCars: true,
    shadows: true,
    zombies: initialZombies,
    soundOn: true,
    keys: new Set(),
    dragging: false,
    lastX: 0,
    lastY: 0,
    mouseDownL: false,
    mouseDownR: false,
    fireCooldown: 0,
  };

  function buildCamera() {
    const cy = Math.cos(camState.yaw), sy = Math.sin(camState.yaw);
    const cp = Math.cos(camState.pitch), sp = Math.sin(camState.pitch);
    const forward = [sy * cp, sp, cy * cp];
    // Right-handed basis: right = normalize(forward x worldUp), up = right x forward (+Y up)
    const right = [-cy, 0, sy];
    const up = [
      right[1] * forward[2] - right[2] * forward[1],
      right[2] * forward[0] - right[0] * forward[2],
      right[0] * forward[1] - right[1] * forward[0],
    ];
    return {
      at: [...camState.at],
      forward,
      up,
      right,
      fov: camState.fov,
      aspect: canvas.width / canvas.height,
      near: 0.02,
      far: 2500,
      time: globalThis.time.now,
      nightfall: camState.nightBlend,
      storm: camState.stormBlend,
      flash: camState.flash,
      resolution: [canvas.width, canvas.height],
    };
  }

  // ---- One frame (scheduler report)
  let frame = { ran: 0, skipped: 0, total: 0 };
  try { frame = scheduler.frame(1 / 60); } catch (e) { say("frame: " + e.message); }
  say(`frame 1: ${frame.ran} ran / ${frame.skipped} skipped`);

  // ---- Build pipelines + connect buffers + start game loop
  const drawInfo = { pipelines: 0, drawCalls: 0, errors: [] };
  const stateMod = await import(SRC + "state.js");
  const s = stateMod.state;
  const stageMod = modules.get("stage");
  const burstsMod = modules.get("bursts");
  const ordnanceMod = modules.get("ordnance");
  const crowdMod = modules.get("crowd");
  const rotorMod = modules.get("rotor");
  const colonyMod = modules.get("colony");
  const warningMod = modules.get("warning");
  const cordMod = modules.get("cord");
  const apertureMod = modules.get("aperture");
  const flowMod = modules.get("flow");
  const surveyMod = modules.get("survey");
  const weatherMod = modules.get("weather");
  const seawayMod = modules.get("seaway");
  const launcherMod = modules.get("launcher");
  const vectorMod = modules.get("vector");
  const winchMod = modules.get("winch");
  const eyeMod = modules.get("eye");
  const outbreakEnterMod = await import(SRC + "outbreak/enter.js").catch(() => null);
  const arsenalMod = await import(SRC + "games/arsenal.js").catch(() => null);

  function updateMapButtons(id) {
    el("mapSelect").value = String(id);
    el("btnDemo").textContent = id === 4 ? "Breach Dam [K]" : id === 5 ? "Sink Ship [K]" : "Demo [K]";
    el("btnDozer").textContent = id === 5 ? "Pumps [B]" : id === 4 ? "Car [B]" : "Dozer [B]";
    el("btnJet").textContent = id === 5 ? "Pool [J]" : id === 2 ? "Jet [J]" : "Orbital [J]";
    el("btnHeli").style.display = id === 2 ? "" : "none";
  }

  // Reflect initial URL map/mode in HUD controls
  updateMapButtons(initialMapId);
  if (initialZombies) {
    el("btnZombies").textContent = "Zombies";
    el("btnZombies").classList.add("on");
    el("btnMode").textContent = "Walk [F]";
    el("btnMode").classList.remove("on");
    el("btnNight").textContent = "Night [N]";
    el("btnNight").classList.add("on");
  }

  // Weapon selection, Launcher Variants (Rocket..Nuke), & Build Material Picker
  let activeWeaponIdx = 0;
  let activeBuildMatIdx = 0;
  const weaponBar = el("weaponBar");
  const variantBar = el("variantBar");
  const weaponDesc = el("weaponDesc");

  function renderVariantBar() {
    const w = WEAPONS[activeWeaponIdx];
    variantBar.innerHTML = "";
    if (w.tool === 0 && arsenalMod?.launchers) {
      variantBar.classList.add("open");
      const cur = arsenalMod.currentLauncher();
      for (const l of arsenalMod.launchers) {
        const pill = document.createElement("button");
        pill.className = "varpill" + (cur.key === l.key ? " active" : "");
        pill.textContent = l.name;
        pill.title = l.description;
        pill.addEventListener("click", () => {
          arsenalMod.equipLauncher(l.key);
          renderVariantBar();
          showToast(`Launcher: ${l.name} — ${l.description}`);
        });
        variantBar.appendChild(pill);
      }
      weaponDesc.textContent = `${cur.name} Launcher — ${cur.description} (Tab to cycle)`;
    } else if (w.tool === 5) {
      variantBar.classList.add("open");
      BUILD_MATERIALS.forEach((m, i) => {
        const pill = document.createElement("button");
        pill.className = "varpill" + (activeBuildMatIdx === i ? " active" : "");
        pill.textContent = m.name;
        pill.addEventListener("click", () => {
          activeBuildMatIdx = i;
          renderVariantBar();
          showToast(`Build Material: ${m.name}`);
        });
        variantBar.appendChild(pill);
      });
      weaponDesc.textContent = `Build (${BUILD_MATERIALS[activeBuildMatIdx].name}) — LMB place · RMB erase · Tab cycle material`;
    } else {
      variantBar.classList.remove("open");
      weaponDesc.textContent = `${w.name} — ${w.desc}`;
    }
  }

  function cycleVariant() {
    const w = WEAPONS[activeWeaponIdx];
    if (w.tool === 0 && arsenalMod?.cycleLauncher) {
      const next = arsenalMod.cycleLauncher();
      renderVariantBar();
      showToast(`Launcher: ${next.name} — ${next.description}`);
    } else if (w.tool === 5) {
      activeBuildMatIdx = (activeBuildMatIdx + 1) % BUILD_MATERIALS.length;
      renderVariantBar();
      showToast(`Build Material: ${BUILD_MATERIALS[activeBuildMatIdx].name}`);
    }
  }

  function selectWeapon(idx) {
    activeWeaponIdx = Math.max(0, Math.min(WEAPONS.length - 1, idx));
    const w = WEAPONS[activeWeaponIdx];
    // Map Sling UI tool 13 -> engine s.tool 9
    s.tool = w.tool === 13 ? 9 : w.tool;
    renderVariantBar();
    [...weaponBar.children].forEach((b, i) => b.classList.toggle("active", i === activeWeaponIdx));
  }
  WEAPONS.forEach((w, i) => {
    const btn = document.createElement("button");
    btn.className = "wep" + (i === 0 ? " active" : "");
    btn.innerHTML = `<kbd>${w.key}</kbd><span>${w.name}</span>`;
    btn.addEventListener("click", () => selectWeapon(i));
    weaponBar.appendChild(btn);
  });
  renderVariantBar();

  // Strike dispatcher -> feeds directly into stage.js -> kiln.js solid/tools.js!
  let strikeSeed = 1000;
  function aimRaycast(cam, maxDist = 400) {
    try {
      const h = stageMod?.grid?.ray?.(
        cam.at[0], cam.at[1], cam.at[2],
        cam.forward[0], cam.forward[1], cam.forward[2],
        maxDist
      );
      if (h && Number.isFinite(h.d)) {
        return {
          hit: true,
          d: h.d,
          x: cam.at[0] + cam.forward[0] * h.d,
          y: cam.at[1] + cam.forward[1] * h.d,
          z: cam.at[2] + cam.forward[2] * h.d,
          nx: h.nx ?? 0,
          ny: h.ny ?? 1,
          nz: h.nz ?? 0,
        };
      }
    } catch {}
    const d = 110;
    return {
      hit: false,
      d,
      x: cam.at[0] + cam.forward[0] * d,
      y: Math.max(0.5, cam.at[1] + cam.forward[1] * d),
      z: cam.at[2] + cam.forward[2] * d,
      nx: 0, ny: 1, nz: 0,
    };
  }

  function fireTool(toolOverride = null, alt = false) {
    const w = toolOverride != null
      ? (WEAPONS.find(x => x.tool === toolOverride) || { tool: toolOverride, mat: 0 })
      : WEAPONS[activeWeaponIdx];
    const cam = buildCamera();
    const aim = aimRaycast(cam, w.tool === 7 ? 12 : 400);
    // Muzzle slightly below/right of camera eye
    const ox = cam.at[0] + cam.right[0] * 0.22 - cam.up[0] * 0.18 + cam.forward[0] * 0.4;
    const oy = cam.at[1] + cam.right[1] * 0.22 - cam.up[1] * 0.18 + cam.forward[1] * 0.4;
    const oz = cam.at[2] + cam.right[2] * 0.22 - cam.up[2] * 0.18 + cam.forward[2] * 0.4;
    const tick = Math.max(1, Math.floor(globalThis.time.now * 60) + 1);
    const seed = (++strikeSeed * 2654435761) >>> 0;
    const now = globalThis.time.now;
    let wireTool = w.tool;
    let wireMat = w.mat || 0;
    let wireAlt = !!alt;
    let sx = aim.x, sy = aim.y, sz = aim.z;
    let sdx = cam.forward[0], sdy = cam.forward[1], sdz = cam.forward[2];
    let sox = ox, soy = oy, soz = oz;
    if (w.tool === 0 && toolOverride == null) {
      // Use equipped launcher variant code (Rocket 0, Meteor 241, Faultline 242, Deep Bore 243, Ray Gun 244, Nuke 250)
      wireMat = arsenalMod?.currentLauncher?.()?.code || 0;
    } else if (w.tool === 5) {
      wireMat = BUILD_MATERIALS[activeBuildMatIdx]?.mat || 7;
    } else if (w.tool === 1 || w.tool === 2) {
      s.lastShot = now;
      s.workShot = { tool: w.tool, at: now };
    } else if (w.tool === 8 && s.game === 4 && (s.status?.tide?.age ?? -1) < 0) {
      // On Riptide, Demo [K] breaches the Crown Dam spillway!
      wireTool = 29;
      showToast("Crown Dam Breached!");
    } else if (w.tool === 8 && s.game === 5) {
      // On Capsize, Sink Ship [K] triggers hull flooding!
      wireTool = 29; sx = 1; sy = 0; sz = 0;
      showToast("Odyssey Hull Breached — Sinking!");
    } else if (w.tool === 13) {
      // Telekinetic Sling (tool 10 grab / tool 12 throw or drop, mat=0)
      const held = s.status?.hands?.find(h => h.owner === s.owner);
      sox = cam.at[0]; soy = cam.at[1]; soz = cam.at[2];
      if (held) {
        wireTool = 12; wireAlt = !!alt;
        showToast(alt ? "Sling: Dropped" : "Sling: Launched!");
      } else {
        wireTool = 10; wireMat = 0; wireAlt = !!alt;
        showToast("Sling: Lifting target...");
      }
    } else if (w.tool === 10) {
      // Harpoon Cable Winch: LMB = pin/link (24), RMB = cut cable (25)
      wireTool = alt ? 25 : 24;
      sox = cam.at[0]; soy = cam.at[1]; soz = cam.at[2];
      s.rigShot = now;
      s.rigSign = alt ? -1 : 1;
    } else if (w.tool === 11) {
      // Portal Gun: LMB = Cyan portal (45, alt=false), RMB = Coral portal (45, alt=true)
      wireTool = 45;
      sdx = Math.round(aim.nx); sdy = Math.round(aim.ny); sdz = Math.round(aim.nz);
      if (Math.abs(sdx) + Math.abs(sdy) + Math.abs(sdz) !== 1) { sdx = 0; sdy = 1; sdz = 0; }
      s.lastGate = alt ? 1 : 0;
      s.fieldPulse = { t: now, kind: alt ? "coral" : "cyan", at: { x: aim.x, y: aim.y, z: aim.z } };
    } else if (w.tool === 12) {
      // Gravity Gun: if holding -> LMB throw (12, alt=false), RMB drop (12, alt=true)
      //              if empty   -> LMB punt (10, mat=82), RMB grab/hold (10, mat=81)
      const held = s.status?.hands?.find(h => h.owner === s.owner);
      sox = cam.at[0]; soy = cam.at[1]; soz = cam.at[2];
      if (held) {
        wireTool = 12;
        wireAlt = !!alt;
        s.fieldPulse = { t: now, kind: alt ? "drop" : "throw", at: { x: aim.x, y: aim.y, z: aim.z } };
      } else {
        wireTool = 10;
        wireMat = alt ? 81 : 82;
        wireAlt = false;
        sx = 5;
        s.fieldPulse = { t: now, kind: alt ? "grab" : "push", at: { x: aim.x, y: aim.y, z: aim.z } };
      }
    }
    const strike = {
      v: s.game,
      tick,
      issued: Math.floor(Date.now() * 0.001),
      owner: s.owner || 1,
      seed,
      tool: wireTool,
      x: sx, y: sy, z: sz,
      ox: sox, oy: soy, oz: soz,
      dx: sdx, dy: sdy, dz: sdz,
      mat: wireMat,
      alt: wireAlt,
    };
    globalThis.spawn({ strike });
    if (w.tool === 0 || w.tool === 9) s.ignition = now;
    say(`FIRE ${w.name || ("tool " + wireTool)}${alt ? " (ALT)" : ""} -> (${aim.x.toFixed(1)}, ${aim.y.toFixed(1)}, ${aim.z.toFixed(1)}) [${aim.hit ? aim.d.toFixed(1) + "m" : "air"}]`);
  }
  window.__fireTool = fireTool;

  // Map switcher (supports Sandbox and Zombies/Outbreak modes)
  const ZOMBIE_MAPS = new Set([2, 5, 101]);
  function switchMap(gameId, zombiesOverride = null) {
    const id = Number(gameId) || 2;
    const preset = MAP_VIEWS[id] || MAP_VIEWS[2];
    if (zombiesOverride !== null) camState.zombies = !!zombiesOverride;
    const useZombies = camState.zombies && ZOMBIE_MAPS.has(id);
    // Miami (102) is very large: reload cleanly with ?map=102 so the browser frees prior worker RAM
    if ((id === 102 || s.game === 102) && id !== s.game) {
      const qs = `?map=${id}${useZombies ? "&zombies=1" : ""}`;
      window.location.href = window.location.pathname + qs;
      return;
    }
    if (camState.zombies && !useZombies) {
      camState.zombies = false;
      el("btnZombies").textContent = "Sandbox";
      el("btnZombies").classList.remove("on");
    }
    say(`Switching map -> ${preset.name}${useZombies ? " (ZOMBIES)" : ""} (game=${id})`);
    liveSolidRows = 0;
    liveLooseRows = 0;
    liveGreenRows = 0;
    livePaneRows = 0;
    syncedPaneRows = 0;
    liveBankRows = 0;
    liveGranuleRows = 0;
    // Clear old city & debris buffers on GPU so previous map geometry never lingers
    if (device && res) {
      const enc = device.createCommandEncoder();
      for (const bname of ["cityFxSolids", "cityFxLoose", "cityFxGreen", "cityFxPanes", "cityFxBank", "cityFxGranules", "paneSeen", "flecks", "flashes", "armedFlight", "spillway", "foldWindows", "surveyPosts"]) {
        const b = res.buffers.byName.get(bname);
        if (b) enc.clearBuffer(b);
      }
      device.queue.submit([enc.finish()]);
    }
    entitiesByComp.set("strike", new Set());
    changedByComp.set("strike", []);
    if (useZombies) {
      globalThis.room.name = `.solo-z${id}-00000000000000000000000000000000`;
      s.zombies = true;
      camState.fly = false;
      el("btnMode").textContent = "Walk [F]";
      el("btnMode").classList.remove("on");
      outbreakEnterMod?.enterZombies?.();
    } else {
      const prefix = id >= 100 ? "m" + id.toString(36) + "-" : id === 5 ? "cap-" : id === 4 ? "rip-" : "";
      globalThis.room.name = `.solo-${prefix}offline00000000000000000000000000`;
      s.zombies = false;
    }
    s.opted = true;
    s.admitted = true;
    if (s.game === id) {
      s.game = -1;
    }
    s.nextGame = id;
    camState.at = camState.fly ? [...preset.at] : [...preset.walkAt];
    camState.vel = [0, 0, 0];
    camState.yaw = preset.yaw;
    camState.pitch = preset.pitch;
    camState.viewIdx = 0;
    camState.grapple = null;
    s.driving = false;
    s.onboard = false;
    trafficStartedForMap = -1;
    updateMapButtons(id);
    showToast(`Map: ${preset.name}${useZombies ? " (Zombies)" : ""}`);
  }
  window.__switchMap = switchMap;

  // HUD Button Wiring
  el("mapSelect").addEventListener("change", e => switchMap(e.target.value));
  el("btnReset").addEventListener("click", () => switchMap(s.game || 2));
  el("btnDetonate").addEventListener("click", () => fireTool(4, true));
  el("btnDemo").addEventListener("click", () => fireTool(8, false));
  el("btnZombies").addEventListener("click", () => {
    const cur = Number(el("mapSelect").value) || 2;
    const targetMap = ZOMBIE_MAPS.has(cur) ? cur : 2;
    camState.zombies = !camState.zombies;
    el("btnZombies").textContent = camState.zombies ? "Zombies" : "Sandbox";
    el("btnZombies").classList.toggle("on", camState.zombies);
    if (camState.zombies && !camState.night) el("btnNight").click();
    switchMap(targetMap, camState.zombies);
  });
  el("btnShadows").addEventListener("click", () => {
    camState.shadows = !camState.shadows;
    el("btnShadows").classList.toggle("on", camState.shadows);
  });
  el("btnGlbCars").addEventListener("click", () => {
    camState.glbCars = !camState.glbCars;
    el("btnGlbCars").classList.toggle("on", camState.glbCars);
    showToast(camState.glbCars ? "HD GLB Cars ON (drop any .glb onto canvas!)" : "HD GLB Cars OFF (voxel cars)");
  });
  el("btnLoadGlb").addEventListener("click", () => el("glbFileInput")?.click());
  el("btnMode").addEventListener("click", () => {
    camState.fly = !camState.fly;
    el("btnMode").textContent = camState.fly ? "Fly [F]" : "Walk [F]";
    el("btnMode").classList.toggle("on", camState.fly);
    if (!camState.fly) {
      const preset = MAP_VIEWS[s.game] || MAP_VIEWS[2];
      // Drop smoothly near ground if way up in the air
      if (camState.at[1] > 20) camState.at = [...preset.walkAt];
      camState.vel = [0, 0, 0];
    }
  });
  el("btnNight").addEventListener("click", () => {
    camState.night = !camState.night;
    s.night = camState.night;
    el("btnNight").textContent = camState.night ? "Night [N]" : "Day [N]";
    el("btnNight").classList.toggle("on", camState.night);
  });
  el("btnStorm").addEventListener("click", () => {
    camState.storm = !camState.storm;
    s.storm = camState.storm;
    el("btnStorm").textContent = camState.storm ? "Storm [R]" : "Clear [R]";
    el("btnStorm").classList.toggle("on", camState.storm);
    showToast(camState.storm ? "Storm Front Incoming!" : "Weather Cleared");
  });
  el("btnSlow").addEventListener("click", () => {
    camState.slow = !camState.slow;
    s.slow = camState.slow;
    globalThis.time.scale = camState.slow ? 0.25 : 1.0;
    el("btnSlow").textContent = camState.slow ? "0.25x [T]" : "1x [T]";
    el("btnSlow").classList.toggle("on", camState.slow);
    showToast(camState.slow ? "Slow-Motion (0.25x)" : "Normal Speed (1x)");
  });
  el("btnView").addEventListener("click", () => {
    const list = MAP_LANDMARKS[s.game] || MAP_LANDMARKS[2];
    camState.viewIdx = (camState.viewIdx + 1) % list.length;
    const v = list[camState.viewIdx];
    camState.at = [...v.at];
    camState.vel = [0, 0, 0];
    camState.yaw = v.yaw;
    camState.pitch = v.pitch;
    camState.grapple = null;
    showToast(`View: ${v.name}`);
  });
  el("btnLoads").addEventListener("click", () => {
    camState.loads = !camState.loads;
    s.scan = camState.loads;
    el("btnLoads").classList.toggle("on", camState.loads);
    showToast(camState.loads ? "Structural Load X-Ray ON" : "Structural Load X-Ray OFF");
  });
  el("btnDozer").addEventListener("click", () => {
    if (s.game === 5) {
      // On Capsize, toggle Bilge Pumps (tool 29, x=5)
      globalThis.spawn({ strike: { v: s.game, tick: Math.max(1, Math.floor(globalThis.time.now * 60) + 1), issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1, seed: (++strikeSeed * 2654435761) >>> 0, tool: 29, x: 5, y: 0, z: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 1, dz: 0, mat: 0, alt: false } });
      showToast("Odyssey Bilge Pumps Engaged!");
      return;
    }
    const myCar = s.status?.road?.vehicles?.find(v => v.owner === s.owner);
    if (myCar || s.driving) {
      s.driving = false;
      fireTool(23, false); // Exit vehicle
      updateMapButtons(s.game || 2);
      el("btnDozer").classList.remove("on");
      showToast("Exited Vehicle");
    } else if (s.game === 2 || s.game === 102) {
      fireTool(46, false); // Summon Bulldozer
      el("btnDozer").textContent = "Exit Car [B]";
      el("btnDozer").classList.add("on");
      showToast("Bulldozer Ready — WASD drive, Shift/LMB ram!");
    } else {
      fireTool(21, false); // Board nearest car on Riptide/other maps
      showToast("Boarding nearest car...");
    }
  });
  el("btnHeli").addEventListener("click", () => {
    if (s.game !== 2) return;
    const bird = s.status?.bird;
    if (s.onboard || (bird && bird.pilot === s.owner)) {
      s.onboard = false;
      fireTool(19, false); // Eject helicopter
      el("btnHeli").textContent = "Heli [H]";
      el("btnHeli").classList.remove("on");
      showToast("Ejected from Rescue 41");
    } else {
      globalThis.spawn({ strike: { v: s.game, tick: Math.max(1, Math.floor(globalThis.time.now * 60) + 1), issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1, seed: (++strikeSeed * 2654435761) >>> 0, tool: 16, x: 0, y: 0, z: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 1, mat: 1, alt: false } });
      el("btnHeli").textContent = "Eject [H]";
      el("btnHeli").classList.add("on");
      showToast("Boarding Rescue 41 — WASD/Space/C fly, LMB rockets, RMB winch!");
    }
  });
  el("btnJet").addEventListener("click", () => {
    if (s.game === 5) {
      globalThis.spawn({ strike: { v: s.game, tick: Math.max(1, Math.floor(globalThis.time.now * 60) + 1), issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1, seed: (++strikeSeed * 2654435761) >>> 0, tool: 29, x: 2, y: 0, z: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 1, dz: 0, mat: 0, alt: false } });
      showToast("Odyssey Rooftop Pool Breached!");
    } else if (s.game === 2) {
      fireTool(41, false); // Fighter Jet Sortie on Meridian
      showToast("Fighter Jet Sortie Inbound!");
    } else {
      fireTool(6, false); // Orbital strike on other maps
      showToast("Orbital Bombardment Locked!");
    }
  });
  el("btnAudio").addEventListener("click", () => {
    camState.soundOn = !camState.soundOn;
    s.quiet = !camState.soundOn;
    el("btnAudio").textContent = camState.soundOn ? "Audio" : "Muted";
    el("btnAudio").classList.toggle("on", camState.soundOn);
  });
  el("btnInspector").addEventListener("click", () => el("drawer").classList.toggle("open"));
  el("btnCloseDrawer").addEventListener("click", () => el("drawer").classList.remove("open"));

  // Input listeners (Pointer Lock FPS aiming + Drag fallback + Keyboard)
  canvas.addEventListener("mousedown", e => {
    if (e.button === 1) {
      e.preventDefault();
      // Middle-click: Grapple Hook zip toward aimed building!
      const cam = buildCamera();
      const hit = aimRaycast(cam, 140);
      if (hit.hit && hit.d > 2.5) {
        camState.grapple = [hit.x - cam.forward[0] * 1.4, hit.y + 1.4, hit.z - cam.forward[2] * 1.4];
        showToast(`Grappling (${hit.d.toFixed(0)} m)...`);
      }
      return;
    }
    if (e.button === 2) {
      e.preventDefault();
      camState.mouseDownR = true;
      if (s.zombies) return;
      if (s.onboard) { fireTool(28, false); showToast("Rescue 41 Skyhook!"); return; }
      const t = WEAPONS[activeWeaponIdx]?.tool;
      if (t === 4 || t === 5 || t === 10 || t === 11 || t === 12 || t === 13) fireTool(null, true);
      else fireTool(4, true); // Right-click detonates C4 charges by default
      return;
    }
    if (document.pointerLockElement === canvas) {
      camState.mouseDownL = true;
      if (s.zombies) return;
      if (s.onboard) fireTool(18, false); // Helicopter twin rocket pods
      else fireTool();
      camState.fireCooldown = 0.14;
    } else {
      // Request pointer lock on click for smooth FPS aim, and also allow drag-look
      camState.dragging = true;
      camState.lastX = e.clientX;
      camState.lastY = e.clientY;
      try { Promise.resolve(canvas.requestPointerLock?.()).catch(() => {}); } catch {}
    }
  });
  canvas.addEventListener("contextmenu", e => e.preventDefault());
  window.addEventListener("mouseup", e => {
    camState.dragging = false;
    if (e.button === 2) camState.mouseDownR = false;
    else camState.mouseDownL = false;
  });
  window.addEventListener("mousemove", e => {
    if (document.pointerLockElement === canvas) {
      camState.yaw -= (e.movementX || 0) * 0.0024;
      camState.pitch = Math.max(-1.48, Math.min(1.48, camState.pitch - (e.movementY || 0) * 0.0024));
      return;
    }
    if (!camState.dragging) return;
    const dx = e.clientX - camState.lastX, dy = e.clientY - camState.lastY;
    camState.lastX = e.clientX; camState.lastY = e.clientY;
    camState.yaw -= dx * 0.005;
    camState.pitch = Math.max(-1.48, Math.min(1.48, camState.pitch - dy * 0.005));
  });
  canvas.addEventListener("wheel", e => {
    e.preventDefault();
    const cam = buildCamera();
    const step = -Math.sign(e.deltaY) * 6;
    for (let i = 0; i < 3; i++) camState.at[i] += cam.forward[i] * step;
  }, { passive: false });
  window.addEventListener("keydown", e => {
    if (e.target && (e.target.tagName === "SELECT" || e.target.tagName === "INPUT")) return;
    camState.keys.add(e.code);
    const wIdx = WEAPONS.findIndex(w => w.code === e.code);
    if (wIdx >= 0) {
      selectWeapon(wIdx);
      if (e.code === "KeyK") fireTool(8, false);
    } else if (e.code === "Tab") {
      e.preventDefault();
      cycleVariant();
    } else if (e.code === "KeyF") {
      el("btnMode").click();
    } else if (e.code === "KeyN") {
      el("btnNight").click();
    } else if (e.code === "KeyR") {
      el("btnStorm").click();
    } else if (e.code === "KeyT") {
      el("btnSlow").click();
    } else if (e.code === "KeyM") {
      el("btnView").click();
    } else if (e.code === "KeyV") {
      el("btnLoads").click();
    } else if (e.code === "KeyB") {
      el("btnDozer").click();
    } else if (e.code === "KeyH") {
      el("btnHeli").click();
    } else if (e.code === "KeyJ") {
      el("btnJet").click();
    } else if (e.code === "KeyU") {
      const cam = buildCamera();
      const hit = aimRaycast(cam, 140);
      if (hit.hit && hit.d > 2.5) {
        camState.grapple = [hit.x - cam.forward[0] * 1.4, hit.y + 1.4, hit.z - cam.forward[2] * 1.4];
        showToast(`Grappling (${hit.d.toFixed(0)} m)...`);
      }
    } else if (e.code === "KeyY" && s.game === 2) {
      // North Pier Dock Crane Wrecking Ball swing (tool 36 claim + tool 37 release!)
      fireTool(36, false);
      setTimeout(() => fireTool(37, false), 150);
      showToast("North Pier Wrecking Ball Released!");
    } else if (e.code === "KeyX") {
      switchMap(s.game || 2);
    } else if (e.code === "KeyE" && !camState.fly) {
      fireTool(4, true);
    } else if (e.code === "Enter") {
      fireTool();
    }
  });
  window.addEventListener("keyup", e => camState.keys.delete(e.code));

  if (device && res && shaders.size) {
    // 1. Create pipelines for ALL cleanly compiled shaders (this also allocates @group(3) local buffers!)
    const pipelines = new Map();
    const okSet = new Set(compileReport.ok);
    const pipeFailed = [];
    for (const [name, entry] of shaders) {
      if (!okSet.has(name)) continue;
      if (!/fn\s+vertex\s*\(/.test(entry.source) || !/fn\s+fragment\s*\(/.test(entry.source)) continue;
      try {
        const p = createPipeline(
          device,
          { name, pipeline: entry.mod.pipeline, vertexAttrs: entry.vertexAttrs },
          entry.sm,
          entry.source,
          res,
          format,
          depthFormat
        );
        pipelines.set(name, p);
      } catch (e) {
        pipeFailed.push(`${name}: ${e.message}`);
      }
    }
    drawInfo.pipelines = pipelines.size;
    say(`pipelines created: ${pipelines.size}/${okSet.size}` + (pipeFailed.length ? ` (${pipeFailed.length} failed)` : " (0 errors)"));

    // 2. Map every tool's exported `buffers` TypedArrays to our live GPU storage buffers
    for (const [, mod] of modules) {
      if (!mod.buffers || typeof mod.buffers !== "object") continue;
      for (const [bname, bval] of Object.entries(mod.buffers)) {
        if (ArrayBuffer.isView(bval)) {
          arrayToName.set(bval, bname);
          const gpuBuf = res.buffers.byName.get(bname);
          if (gpuBuf && bval.byteLength > 0) {
            const len = Math.min(bval.byteLength, gpuBuf.size);
            device.queue.writeBuffer(gpuBuf, 0, bval.buffer, bval.byteOffset, len);
          }
        }
      }
    }
    // Replay any early Worker writes (e.g. shapes.js tables.js rocketProfile / spalls / clasts)
    bootDone = true;
    const queued = earlyWrites.splice(0);
    for (const ew of queued) performGpuWrite(ew.target, ew.offset, ew.count, ew.words);

    // Initialize default state buffers
    device.queue.writeBuffer(res.buffers.byName.get("shipAboard"), 0, new Uint32Array([0, 0, 0, 0]).buffer);
    device.queue.writeBuffer(res.buffers.byName.get("cityFxSight"), 0, new Uint32Array([0, 393216, 393216, 0]).buffer);
    device.queue.writeBuffer(res.buffers.byName.get("cityFxSun"), 0, new Float32Array([0.45, 0.82, -0.35, 1.0]).buffer);

    // Opt into the city immediately so stage.js boots the selected map's kiln worker
    s.opted = true;
    s.admitted = true;
    s.owner = 1;
    s.tool = 0;
    s.game = initialMapId;
    s.nextGame = initialMapId;
    if (initialZombies) {
      s.zombies = true;
      outbreakEnterMod?.enterZombies?.();
    }

    const fixedPipe = pipelines.get("fixed");
    const movingPipe = pipelines.get("moving");
    const frondsPipe = pipelines.get("fronds");
    const panesPipe = pipelines.get("panes");
    const screePipe = pipelines.get("scree");
    const seawayPipe = pipelines.get("seaway");
    const launcherPipe = pipelines.get("launcher");
    const vectorPipe = pipelines.get("vector");
    const winchPipe = pipelines.get("winch");
    const aperturePipe = pipelines.get("aperture");
    const flowPipe = pipelines.get("flow");
    const surveyPipe = pipelines.get("survey");
    const rotorPipe = pipelines.get("rotor");
    const colonyPipe = pipelines.get("colony");
    const warningPipe = pipelines.get("warning");
    const cordPipe = pipelines.get("cord");
    const crowdPipe = pipelines.get("crowd");
    const companyPipe = pipelines.get("company");
    const burstsPipe = pipelines.get("bursts");
    const ordnancePipe = pipelines.get("ordnance");
    const waterPipe = createWaterPipeline(device, res, format, depthFormat);
    const gravelPipe = createGravelPipeline(device, res, format, depthFormat);
    const skyPipe = createSkyPipeline(device, res, format, depthFormat);
    const glbRenderer = createGlbCarRenderer(device, res, format, depthFormat);
    const glbModels = { sport: null, patrol: null, truck: null, custom: null };
    // Auto-load downloaded realistic .glb car models in the background!
    (async () => {
      const specs = [
        ["sport",  "./models/car_concept.glb",    "Concept Supercar", 4.6],
        ["patrol", "./models/ground_vehicle.glb", "Ground Vehicle",   4.8],
        ["truck",  "./models/milk_truck.glb",     "Delivery Truck",   5.0],
      ];
      for (const [slot, url, label, len] of specs) {
        try {
          const m = await glbRenderer.loadUrl(url, label, len);
          glbModels[slot] = m;
          say(`HD GLB car loaded: ${label} (${fmt(m.totalVerts)} verts)`);
        } catch (e) {
          say(`GLB ${label}: ${e.message}`);
        }
      }
    })();
    async function importCustomGlbFile(file) {
      if (!file) return;
      try {
        showToast(`Loading ${file.name}...`);
        const ab = await file.arrayBuffer();
        const m = await glbRenderer.loadBuffer(ab, file.name, 4.6);
        glbModels.custom = m;
        camState.glbCars = true;
        el("btnGlbCars").classList.add("on");
        say(`Custom GLB car loaded: ${file.name} (${fmt(m.totalVerts)} verts)`);
        showToast(`Loaded ${file.name} (${fmt(m.totalVerts)} verts)!`);
      } catch (e) {
        say(`Custom GLB err: ${e.message}`);
        showToast(`GLB error: ${e.message}`);
      }
    }
    el("glbFileInput")?.addEventListener("change", e => importCustomGlbFile(e.target.files?.[0]));
    window.addEventListener("dragover", e => e.preventDefault());
    window.addEventListener("drop", e => {
      e.preventDefault();
      const f = [...(e.dataTransfer?.files || [])].find(x => /\.glb$/i.test(x.name));
      if (f) importCustomGlbFile(f);
    });

    // Build 3D first-person held weapon meshes once from launcher.js, vector.js & winch.js
    const launcherEntry = shaders.get("launcher");
    let launcherMesh = null;
    if (launcherMod?.mesh && launcherEntry?.vertexAttrs) {
      try {
        launcherMesh = buildMeshBuffers(device, launcherMod.mesh, launcherEntry.vertexAttrs, 0);
        say(`launcher 3D mesh built (${launcherMesh.vertexCount} verts)`);
      } catch (e) { say("launcher mesh error: " + e.message); }
    }
    const vectorEntry = shaders.get("vector");
    let vectorMesh = null;
    if (vectorMod?.mesh && vectorEntry?.vertexAttrs) {
      try {
        vectorMesh = buildMeshBuffers(device, vectorMod.mesh, vectorEntry.vertexAttrs);
        say(`vector 3D mesh built (${vectorMesh.vertexCount} verts)`);
      } catch (e) { say("vector mesh error: " + e.message); }
    }
    const winchEntry = shaders.get("winch");
    let winchMesh = null;
    if (winchMod?.mesh && winchEntry?.vertexAttrs) {
      try {
        winchMesh = buildMeshBuffers(device, winchMod.mesh, winchEntry.vertexAttrs);
        say(`winch 3D mesh built (${winchMesh.vertexCount} verts)`);
      } catch (e) { say("winch mesh error: " + e.message); }
    }

    // Cache for seaway surrounding terrain / harbor / ferry / island GPU meshes
    const seawayEntry = shaders.get("seaway");
    const seawayThings = [...(entitiesByComp.get("seaway") || [])];
    const seawayMeshCache = new Map();
    function getSeawayMesh(coast) {
      if (seawayMeshCache.has(coast)) return seawayMeshCache.get(coast);
      if (!seawayMod?.mesh || !seawayEntry?.vertexAttrs) return null;
      try {
        const built = buildMeshBuffers(device, seawayMod.mesh, seawayEntry.vertexAttrs, 0, { seaway: { coast, tile: coast } });
        seawayMeshCache.set(coast, built);
        return built;
      } catch (e) {
        seawayMeshCache.set(coast, null);
        say(`seaway mesh coast=${coast} err: ${e.message}`);
        return null;
      }
    }

    const resourcesSet = new Set([...prelude.matchAll(/var\s*<[^>]*>\s+([\w$]+)\s*:/g)].map(m => m[1]));
    const dynamicScenery = new Map(); // name -> { mod, pipe, mesh, mapId }
    const sceneryMapsLoaded = new Set();
    const MAP_SCENERY_TOOLS = {
      4:   ["tideFalls", "riptideMist", "riptideGulls", "marinaBow"],
      5:   ["odHull", "odSmoke"],
      102: ["miamiGulls"],
    };
    async function loadSceneryForMap(mapId) {
      const list = MAP_SCENERY_TOOLS[mapId];
      if (!list || sceneryMapsLoaded.has(mapId)) return;
      sceneryMapsLoaded.add(mapId);
      for (const name of list) {
        try {
          const mod = await import(SRC + name + ".js");
          const c = compose({ name, shader: mod.shader, attributes: mod.attributes }, prelude, resourcesSet);
          if (!c) continue;
          const sm = device.createShaderModule({ code: c.source, label: "scenery." + name });
          const info = await sm.getCompilationInfo();
          const errs = info.messages.filter(m => m.type === "error");
          if (errs.length) {
            say(`scenery ${name} wgsl err: ` + errs.slice(0, 2).map(e => `L${e.lineNum}:${e.message}`).join(" | "));
            continue;
          }
          const pipe = createPipeline(device, { name, pipeline: mod.pipeline, vertexAttrs: c.vertexAttrs }, sm, c.source, res, format, depthFormat);
          // Map any exported buffers to our GPU storage buffers
          if (mod.buffers && typeof mod.buffers === "object") {
            for (const [bname, bval] of Object.entries(mod.buffers)) {
              if (ArrayBuffer.isView(bval)) {
                arrayToName.set(bval, bname);
                const gpuBuf = res.buffers.byName.get(bname);
                if (gpuBuf && bval.byteLength > 0) {
                  device.queue.writeBuffer(gpuBuf, 0, bval.buffer, bval.byteOffset, Math.min(bval.byteLength, gpuBuf.size));
                }
              }
            }
          }
          let mesh = null;
          if (mod.mesh && c.vertexAttrs && c.vertexAttrs.length) {
            try { mesh = buildMeshBuffers(device, mod.mesh, c.vertexAttrs); } catch {}
          }
          dynamicScenery.set(name, { name, mod, pipe, mesh, mapId });
          say(`scenery ready: ${name}` + (mesh ? ` (${mesh.vertexCount} verts)` : ""));
        } catch (e) {
          say(`scenery ${name} err: ${e.message}`);
        }
      }
    }
    loadSceneryForMap(initialMapId);
    // ---- Zombies / Outbreak 3D actors + first-person firearms + bullet tracers ----
    let zombieActorsMod = null, zombieActorsPipe = null, zombieLoading = false;
    let zombieViewPipe = null, zombieViewMesh = null;
    let zombieTrailsMod = null, zombieTrailsPipe = null;
    let zombieArsenalMod = null;
    async function ensureZombiesPipeline() {
      if (zombieActorsPipe || zombieLoading) return;
      zombieLoading = true;
      try {
        outbreakEnterMod?.enterZombies?.();
        zombieArsenalMod = await import(SRC + "outbreak/combat/arsenal.js").catch(() => null);
        const mod = await import(SRC + "outbreak/actors.js");
        const c = compose({ name: "outbreak_actors", shader: mod.shader, attributes: mod.attributes }, prelude, resourcesSet);
        if (c) {
          const sm = device.createShaderModule({ code: c.source, label: "outbreak.actors" });
          const info = await sm.getCompilationInfo();
          const errs = info.messages.filter(m => m.type === "error");
          if (errs.length) {
            say("zombies actors wgsl err: " + errs.slice(0, 2).map(e => `L${e.lineNum}:${e.message}`).join(" | "));
          } else {
            zombieActorsPipe = createPipeline(device, { name: "outbreak_actors", pipeline: mod.pipeline, vertexAttrs: c.vertexAttrs }, sm, c.source, res, format, depthFormat);
            if (mod.buffers) {
              for (const [bname, bval] of Object.entries(mod.buffers)) {
                if (ArrayBuffer.isView(bval)) arrayToName.set(bval, bname);
              }
            }
            zombieActorsMod = mod;
            say(`zombies 3D actors ready (${mod.vertexCount} verts, 36 slots)`);
          }
        }
        // Compile 3D first-person Zombies firearm/knife viewmodel (outbreak/combat/view.js)
        try {
          const vmod = await import(SRC + "outbreak/combat/view.js");
          const vc = compose({ name: "outbreak_view", shader: vmod.shader, attributes: vmod.attributes }, prelude, resourcesSet);
          if (vc) {
            const vsm = device.createShaderModule({ code: vc.source, label: "outbreak.view" });
            const vinfo = await vsm.getCompilationInfo();
            if (!vinfo.messages.some(m => m.type === "error")) {
              zombieViewPipe = createPipeline(device, { name: "outbreak_view", pipeline: vmod.pipeline, vertexAttrs: vc.vertexAttrs }, vsm, vc.source, res, format, depthFormat);
              if (vmod.buffers) for (const [bn, bv] of Object.entries(vmod.buffers)) if (ArrayBuffer.isView(bv)) arrayToName.set(bv, bn);
              if (vmod.mesh && vc.vertexAttrs?.length) zombieViewMesh = buildMeshBuffers(device, vmod.mesh, vc.vertexAttrs);
              say(`zombies 3D firearms ready (${zombieViewMesh?.vertexCount || 0} verts)`);
            }
          }
        } catch (ve) { say("zombies view err: " + ve.message); }
        // Compile Zombies bullet tracers & impacts (outbreak/combat/trails.js)
        try {
          const tmod = await import(SRC + "outbreak/combat/trails.js");
          const tc = compose({ name: "outbreak_trails", shader: tmod.shader, attributes: tmod.attributes }, prelude, resourcesSet);
          if (tc) {
            const tsm = device.createShaderModule({ code: tc.source, label: "outbreak.trails" });
            const tinfo = await tsm.getCompilationInfo();
            if (!tinfo.messages.some(m => m.type === "error")) {
              zombieTrailsPipe = createPipeline(device, { name: "outbreak_trails", pipeline: tmod.pipeline, vertexAttrs: tc.vertexAttrs }, tsm, tc.source, res, format, depthFormat);
              if (tmod.buffers) for (const [bn, bv] of Object.entries(tmod.buffers)) if (ArrayBuffer.isView(bv)) arrayToName.set(bv, bn);
              zombieTrailsMod = tmod;
              say("zombies bullet tracers ready");
            }
          }
        } catch (te) { say("zombies trails err: " + te.message); }
      } catch (e) {
        say("zombies pipeline err: " + e.message);
      }
      zombieLoading = false;
    }
    if (initialZombies) ensureZombiesPipeline();

    const zPrevHeld = new Set();
    const zBtn = (name, down) => {
      const was = zPrevHeld.has(name);
      if (down) zPrevHeld.add(name); else zPrevHeld.delete(name);
      return { held: !!down, pressed: !!down && !was };
    };
    const zPlayerThing = {
      at: wrapAt([1, 0, 1.65, 0]),
      rotation: wrapVec3([0, 0, 0]),
      suit: { mode: 0, weapon: 9, pitch: 0, crouch: 0, pace: 0, stride: 0, kick: 0, grapple: 0, radioID: 1, radioAt: 0, loaded: true },
      walk: { layout: "qwerty", pause: { pressed: false, held: false } },
    };
    const zFeet = { x: 0, y: 0, z: 0 };
    const zIssue = e => {
      const tick = Math.max(1, Math.floor(globalThis.time.now * 60) + 1);
      globalThis.spawn({
        strike: {
          v: s.game, tick, issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1,
          seed: (++strikeSeed * 2654435761) >>> 0,
          tool: 0, x: 0, y: 0, z: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 1, mat: 0, alt: false,
          ...e,
        },
      });
    };

    // Depth-only shadow pipelines for real-time 2048x2048 directional sun shadows!
    const fixedEntry = shaders.get("fixed");
    const movingEntry = shaders.get("moving");
    const fixedShadowPipe = fixedEntry ? createShadowPipeline(
      device, { name: "fixed", pipeline: fixedEntry.mod.pipeline }, fixedEntry.sm, fixedEntry.source, res
    ) : null;
    const movingShadowPipe = movingEntry ? createShadowPipeline(
      device, { name: "moving", pipeline: movingEntry.mod.pipeline }, movingEntry.sm, movingEntry.source, res
    ) : null;
    const portalFixedPipe = fixedEntry ? createPortalPipeline(
      device, { name: "fixed", pipeline: fixedEntry.mod.pipeline, vertexAttrs: fixedEntry.vertexAttrs }, fixedEntry.sm, fixedEntry.source, res, depthFormat
    ) : null;
    say("sky + shadow + portal + water pipelines ready (2048x2048 PCF)");

    const stageThing = spawnedByKey.get("stage") || {
      stage: { count: 0, errors: 0 },
      slab: { start: 0, draw: 0, facets: 0 },
    };
    const burstsThing = spawnedByKey.get("bursts") || { bursts: { count: 0 }, at: wrapAt([1, 0, 0, 0]) };
    const ordnanceThing = spawnedByKey.get("ordnance") || { ordnance: { count: 0 }, at: wrapAt([1, 0, 0, 0]) };
    const crowdThing = spawnedByKey.get("crowd") || { crowd: { full: 0, row: 0 } };
    const rotorThing = spawnedByKey.get("rotor") || { rotor: { count: 0 } };
    const colonyThing = spawnedByKey.get("colony") || { colony: { count: 0 }, at: wrapAt([1, 8, 3, 0]), size: [33, 12, 24] };
    const warningThing = spawnedByKey.get("warning") || { warning: { count: 0 } };
    const cordThing = spawnedByKey.get("cord") || { cord: { count: 0 } };
    const apertureThing = spawnedByKey.get("aperture") || { aperture: { count: 0 } };
    const flowThing = spawnedByKey.get("flow") || { flow: { count: 0, front: 0 } };
    const surveyThing = spawnedByKey.get("survey") || { survey: { count: 0 } };
    const weatherThing = spawnedByKey.get("weather") || { weather: true };
    const lensThing = eyeMod?.lens || spawnedByKey.get("eye");
    let gravSteerTick = 0;

    const stepErrs = new Set();
    const safeStep = (label, fn) => {
      if (stepErrs.has(label)) return;
      try { fn(); }
      catch (e) {
        stepErrs.add(label);
        say(`${label} error: ${(e.stack || e.message).split("\n").slice(0, 3).join(" | ")}`);
      }
    };

    // Kick stage.step() immediately to spawn kiln.js
    if (stageMod?.step) {
      safeStep("stage.init", () => {
        stageMod.step(stageThing, 1 / 60);
        say("stage.step() booted kiln.js city worker");
      });
    }

    // Continuous 60fps simulation + render loop
    let lastT = performance.now();
    let fpsFrames = 0, fpsTimer = performance.now(), fpsVal = 60;
    let liveCityLogged = false;
    let trafficStartedForMap = -1;
    let driveSendAt = 0;
    let lastDriveKey = "";
    let heliSendAt = 0;

    function tick(now) {
      const rawDt = Math.max(0.001, Math.min(0.05, (now - lastT) / 1000));
      lastT = now;
      const dt = rawDt * (globalThis.time.scale || 1.0);
      globalThis.time.now += dt;

      // FPS counter
      fpsFrames++;
      if (now - fpsTimer >= 400) {
        fpsVal = Math.round((fpsFrames * 1000) / (now - fpsTimer));
        fpsFrames = 0;
        fpsTimer = now;
      }

      // Camera movement (Helicopter flight vs Driving chase cam vs Grapple zip vs Fly vs Ground Walk)
      const cam0 = buildCamera();
      const shift = camState.keys.has("ShiftLeft") || camState.keys.has("ShiftRight");
      const myCar = s.status?.road?.vehicles?.find(v => v.owner === s.owner);
      const myBird = s.status?.bird && s.status.bird.pilot === s.owner && !s.status.bird.dead ? s.status.bird : null;
      if (myBird) {
        s.onboard = true;
        const thrust = (camState.keys.has("KeyW") ? 1 : 0) - (camState.keys.has("KeyS") ? 1 : 0);
        const slip = (camState.keys.has("KeyD") ? 1 : 0) - (camState.keys.has("KeyA") ? 1 : 0);
        const climb = (camState.keys.has("Space") || camState.keys.has("KeyE") ? 1 : 0) - (camState.keys.has("KeyC") || camState.keys.has("KeyQ") ? 1 : 0);
        const f = Math.sin(camState.yaw), g = Math.cos(camState.yaw);
        const mag = Math.max(1, Math.hypot(thrust, slip));
        const tx = (f * thrust - g * slip) / mag;
        const tz = (g * thrust + f * slip) / mag;
        if (now - heliSendAt > 120) {
          heliSendAt = now;
          globalThis.spawn({
            strike: {
              v: s.game, tick: Math.max(1, Math.floor(globalThis.time.now * 60) + 1),
              issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1,
              seed: (++strikeSeed * 2654435761) >>> 0, tool: 17,
              x: tx, y: climb, z: tz, ox: myBird.x, oy: myBird.y, oz: myBird.z,
              dx: cam0.forward[0], dy: cam0.forward[1], dz: cam0.forward[2],
              mat: 0, alt: !!shift,
            },
          });
        }
        // Smooth helicopter chase cam behind Rescue 41
        const follow = 1 - Math.exp(-rawDt * 7);
        const cx = myBird.x - cam0.forward[0] * 17, cy = myBird.y - cam0.forward[1] * 17 + 4.2, cz = myBird.z - cam0.forward[2] * 17;
        camState.at[0] += (cx - camState.at[0]) * follow;
        camState.at[1] += (cy - camState.at[1]) * follow;
        camState.at[2] += (cz - camState.at[2]) * follow;
      } else if (camState.grapple) {
        const g = camState.grapple;
        const gx = g[0] - camState.at[0], gy = g[1] - camState.at[1], gz = g[2] - camState.at[2];
        const dist = Math.hypot(gx, gy, gz);
        if (dist < 1.8) {
          camState.grapple = null;
        } else {
          const step = Math.min(dist, 58 * rawDt);
          camState.at[0] += (gx / dist) * step;
          camState.at[1] += (gy / dist) * step;
          camState.at[2] += (gz / dist) * step;
        }
      } else if (myCar) {
        s.driving = true;
        const fwd = (camState.keys.has("KeyW") ? 1 : 0) - (camState.keys.has("KeyS") ? 1 : 0);
        const turn = (camState.keys.has("KeyD") ? 1 : 0) - (camState.keys.has("KeyA") ? 1 : 0);
        const jump = camState.keys.has("Space") ? 1 : 0;
        const ram = (shift || camState.mouseDownL) ? 1 : 0;
        const dkey = `${fwd},${turn},${jump},${ram}`;
        if (dkey !== lastDriveKey || now - driveSendAt > 350) {
          lastDriveKey = dkey;
          driveSendAt = now;
          globalThis.spawn({
            strike: {
              v: s.game, tick: Math.max(1, Math.floor(globalThis.time.now * 60) + 1),
              issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1,
              seed: (++strikeSeed * 2654435761) >>> 0, tool: 22,
              x: fwd, y: jump, z: turn, ox: myCar.x, oy: myCar.y, oz: myCar.z,
              dx: ram, dy: 0, dz: 0, mat: 0, alt: !!ram,
            },
          });
        }
        // Smooth third-person chase camera behind the driven bulldozer / car
        const hLen = Math.hypot(myCar.dx || 0, myCar.dz || 0);
        const hx = hLen > 0.1 ? myCar.dx / hLen : Math.sin(camState.yaw);
        const hz = hLen > 0.1 ? myCar.dz / hLen : Math.cos(camState.yaw);
        const back = myCar.dozer ? 8.5 : 7.5;
        const rise = myCar.dozer ? 3.8 : 2.8;
        const tx = myCar.x - hx * back, ty = myCar.y + rise, tz = myCar.z - hz * back;
        const follow = 1 - Math.exp(-dt * 8);
        camState.at[0] += (tx - camState.at[0]) * follow;
        camState.at[1] += (ty - camState.at[1]) * follow;
        camState.at[2] += (tz - camState.at[2]) * follow;
        camState.yaw = Math.atan2(hx, hz);
        camState.pitch = -0.22;
      } else if (camState.fly) {
        const speed = (shift ? 75 : 26) * dt;
        if (camState.keys.has("KeyW")) for (let i = 0; i < 3; i++) camState.at[i] += cam0.forward[i] * speed;
        if (camState.keys.has("KeyS")) for (let i = 0; i < 3; i++) camState.at[i] -= cam0.forward[i] * speed;
        if (camState.keys.has("KeyD")) for (let i = 0; i < 3; i++) camState.at[i] += cam0.right[i] * speed;
        if (camState.keys.has("KeyA")) for (let i = 0; i < 3; i++) camState.at[i] -= cam0.right[i] * speed;
        if (camState.keys.has("KeyE") || camState.keys.has("Space")) camState.at[1] += speed;
        if (camState.keys.has("KeyQ") || camState.keys.has("KeyC")) camState.at[1] -= speed;
      } else if (s.zombies && s.outbreak && !camState.fly) {
        // Zombies mode on-foot movement is driven directly by playSurvival() + Navigation!
      } else {
        // Ground Walk mode using real stage.grid voxel raycasts!
        const speed = (shift ? 16 : 8) * dt;
        const fwdXZ = [Math.sin(camState.yaw), 0, Math.cos(camState.yaw)];
        const rightXZ = [-Math.cos(camState.yaw), 0, Math.sin(camState.yaw)];
        let mx = 0, mz = 0;
        if (camState.keys.has("KeyW")) { mx += fwdXZ[0]; mz += fwdXZ[2]; }
        if (camState.keys.has("KeyS")) { mx -= fwdXZ[0]; mz -= fwdXZ[2]; }
        if (camState.keys.has("KeyD")) { mx += rightXZ[0]; mz += rightXZ[2]; }
        if (camState.keys.has("KeyA")) { mx -= rightXZ[0]; mz -= rightXZ[2]; }
        const ml = Math.hypot(mx, mz);
        if (ml > 0.001) {
          mx = (mx / ml) * speed;
          mz = (mz / ml) * speed;
          camState.at[0] += mx;
          camState.at[2] += mz;
        }
        // Gravity + ground raycast
        camState.vel[1] -= 24 * dt;
        camState.at[1] += camState.vel[1] * dt;
        let floorY = 0;
        try {
          const down = stageMod?.grid?.ray?.(camState.at[0], camState.at[1] + 0.4, camState.at[2], 0, -1, 0, 200);
          if (down && Number.isFinite(down.d)) floorY = (camState.at[1] + 0.4) - down.d;
        } catch {}
        const eyeH = 1.75;
        if (camState.at[1] <= floorY + eyeH) {
          camState.at[1] = floorY + eyeH;
          camState.vel[1] = camState.keys.has("Space") ? 9.5 : 0;
        }
      }

      // Continuous fire for Cutter (1) and Torch (2) when Left-Click held
      if (camState.fireCooldown > 0) camState.fireCooldown -= dt;
      if (camState.mouseDownL && camState.fireCooldown <= 0) {
        const w = WEAPONS[activeWeaponIdx];
        if (w.tool === 1 || w.tool === 2) {
          fireTool();
          camState.fireCooldown = 0.09;
        }
      }

      // Sync live camera globals for stage.js, bursts.js, ordnance.js, audio.js
      const cam = buildCamera();
      globalThis.mainCamera.at = { x: cam.at[0], y: cam.at[1], z: cam.at[2] };
      globalThis.mainCamera.forward = { x: cam.forward[0], y: cam.forward[1], z: cam.forward[2] };
      globalThis.mainCamera.up = { x: cam.up[0], y: cam.up[1], z: cam.up[2] };
      globalThis.mainCamera.right = { x: cam.right[0], y: cam.right[1], z: cam.right[2] };
      globalThis.mainCamera.resolution = { x: canvas.width, y: canvas.height };
      if (lensThing) {
        lensThing.camera = cam.fov;
        s.streetLens = lensThing;
        if (lensThing.at) {
          lensThing.at.x = cam.at[0];
          lensThing.at.y = cam.at[1];
          lensThing.at.z = cam.at[2];
        }
        if (lensThing.rotation) {
          lensThing.rotation.x = camState.pitch;
          lensThing.rotation.y = camState.yaw + Math.PI;
          lensThing.rotation.z = 0;
        }
        if (lensThing.eye && lensThing.eye.look) {
          lensThing.eye.look.turn = camState.yaw + Math.PI;
          lensThing.eye.look.tilt = camState.pitch;
        }
      }

      // Smooth Day / Night & Storm transition + periodic storm lightning flashes + dynamic sun vector
      const targetNight = camState.night ? 1 : 0;
      camState.nightBlend += (targetNight - camState.nightBlend) * Math.min(1, rawDt * 6);
      const targetStorm = camState.storm ? 1 : 0;
      camState.stormBlend += (targetStorm - camState.stormBlend) * Math.min(1, rawDt * 3);
      if (camState.storm) {
        if (globalThis.time.now >= camState.nextFlashAt) {
          camState.flash = 1.0;
          camState.nextFlashAt = globalThis.time.now + 3.5 + Math.random() * 5.5;
        }
        camState.flash *= Math.exp(-rawDt * 8.5);
      } else {
        camState.flash = 0;
      }
      const nb = camState.nightBlend;
      const sunDir = [
        0.48 * (1 - nb) + -0.35 * nb,
        0.78 * (1 - nb) +  0.65 * nb,
        -0.38 * (1 - nb) + 0.55 * nb,
      ];
      device.queue.writeBuffer(res.buffers.byName.get("cityFxSun"), 0, new Float32Array([sunDir[0], sunDir[1], sunDir[2], 1.0]).buffer);

      // 1. Pump stage.step() -> kiln worker physics + city/loose/pose/foliage/panes uploads!
      if (stageMod?.step) safeStep("stage.step", () => stageMod.step(stageThing, dt));
      // 2. Pump ordnance.step() -> flying rockets & cannon rounds
      if (ordnanceMod?.step) safeStep("ordnance.step", () => ordnanceMod.step(ordnanceThing, dt));
      // 3. Pump bursts.step() -> fireballs, smoke, sparks, shockwaves + procedural Web Audio!
      if (burstsMod?.step) safeStep("bursts.step", () => burstsMod.step(burstsThing, dt));
      // 4. Pump crowd, rotor, colony, warning, cord, aperture, flow, survey, weather, seaway
      if (crowdMod?.step) safeStep("crowd.step", () => crowdMod.step(crowdThing, dt));
      if (rotorMod?.step) safeStep("rotor.step", () => rotorMod.step(rotorThing, dt));
      if (colonyMod?.step) safeStep("colony.step", () => colonyMod.step(colonyThing, dt));
      if (warningMod?.step) safeStep("warning.step", () => warningMod.step(warningThing, dt));
      if (cordMod?.step) safeStep("cord.step", () => cordMod.step(cordThing, dt));
      if (apertureMod?.step) safeStep("aperture.step", () => apertureMod.step(apertureThing, dt));
      if (weatherMod?.step) safeStep("weather.step", () => weatherMod.step(dt));
      if (flowMod?.step) safeStep("flow.step", () => flowMod.step(flowThing, dt));
      if (surveyMod?.step) safeStep("survey.step", () => surveyMod.step(surveyThing, dt));
      if (seawayMod?.step) {
        for (const st of seawayThings) safeStep("seaway.step", () => seawayMod.step(st, dt));
      }
      // 5. Load & step dynamic map-specific scenery (Capsize odHull/odSmoke, Riptide tideFalls/mist/gulls/boat, Miami gulls)
      if (MAP_SCENERY_TOOLS[s.game] && !sceneryMapsLoaded.has(s.game)) loadSceneryForMap(s.game);
      for (const sc of dynamicScenery.values()) {
        if (sc.mapId !== s.game || !sc.mod?.step) continue;
        const ents = entitiesByComp.get(sc.name);
        if (!ents || !ents.size) continue;
        for (const ent of ents) safeStep(`scenery.${sc.name}`, () => sc.mod.step(ent, dt));
      }
      // 6. Full Zombies / Outbreak Survival Mode loop (wave spawning, AI, guns, knife, grenades, 3D zombie rigs!)
      const zHudEl = el("zombieHud");
      if (s.zombies) {
        if (!zombieActorsPipe && !zombieLoading) ensureZombiesPipeline();
        if (typeof s.admitted !== "number") s.admitted = Math.max(1, Math.floor(globalThis.time.now * 60) + 1);
        if (!s.touch) s.touch = {};
        if (!s.eye) s.eye = 1.65;
        const zMod = outbreakEnterMod?.zombies?.();
        if (zMod?.playSurvival && s.ready && lensThing) {
          const k = camState.keys;
          const a = {
            move: {
              forward: (k.has("KeyW") ? 1 : 0) - (k.has("KeyS") ? 1 : 0),
              right: (k.has("KeyD") ? 1 : 0) - (k.has("KeyA") ? 1 : 0),
            },
            fire: zBtn("fire", camState.mouseDownL),
            alt: zBtn("alt", camState.mouseDownR),
            det: zBtn("det", k.has("KeyE")),
            jump: zBtn("jump", k.has("Space")),
            lower: zBtn("lower", k.has("KeyC") || k.has("ControlLeft")),
            run: zBtn("run", k.has("ShiftLeft") || k.has("ShiftRight")),
            hook: zBtn("hook", false),
            stunts: zBtn("stunts", false),
            train: zBtn("train", false),
            one: zBtn("one", k.has("Digit1")),
            two: zBtn("two", k.has("Digit2")),
            three: zBtn("three", k.has("Digit3")),
            four: zBtn("four", k.has("Digit4")),
            five: zBtn("five", k.has("Digit5")),
            replay: zBtn("replay", k.has("KeyR")),
            next: zBtn("next", k.has("KeyQ")),
            site: zBtn("site", k.has("KeyV")),
            fly: zBtn("fly", false),
            slow: zBtn("slow", false),
            reset: zBtn("reset", false),
            info: zBtn("info", false),
            inspect: zBtn("inspect", false),
            sling: zBtn("sling", k.has("KeyL")),
            gravity: zBtn("gravity", k.has("KeyG")),
            blockPointer: false,
          };
          safeStep("zombies.playSurvival", () => {
            zMod.playSurvival(s, zPlayerThing, a, zFeet, lensThing.at, lensThing.eye.look, dt, zIssue, 0);
          });
          // Sync camera with Zombies walking/spawn coordinates when on foot in survival
          if (s.outbreak && Number.isFinite(lensThing.at.x) && !camState.fly) {
            camState.at[0] = lensThing.at.x;
            camState.at[1] = lensThing.at.y;
            camState.at[2] = lensThing.at.z;
          }
          // Update live Zombies Survival HUD
          if (zHudEl) {
            zHudEl.classList.add("open");
            el("weaponBar").style.display = "none";
            el("variantBar").style.display = "none";
            const w = s.outbreak;
            const pl = w?.players?.find(q => q.id === w.localId);
            el("zWave").textContent = `Wave ${w?.wave || 1}`;
            el("zHp").textContent = pl ? String(Math.max(0, Math.ceil(pl.hp || 0))) : "100";
            el("zPts").textContent = pl ? String(Math.floor(pl.points || 0)) : "500";
            const aliveZ = (w?.enemies?.filter(e => e.hp > 0).length || 0) + (w?.remaining || 0);
            el("zAlive").textContent = String(aliveZ);
            const g = pl?.gear;
            const slot = g?.slot || 0;
            const gunId = g ? g["g" + slot] : 0;
            const gunTier = g ? g["t" + slot] : 0;
            const gunName = zombieArsenalMod?.stats?.(gunId, gunTier)?.name || "Carbine";
            el("zAmmo").textContent = g ? `${g["a" + slot] ?? 0} / ${g["r" + slot] ?? 0}` : "-- / --";
            el("zGun").textContent = w?.phase === "lost" ? "GAME OVER" : gunName;
            weaponDesc.textContent = w?.phase === "lost"
              ? "Outbreak Overrun — Press Reset [X] to play again."
              : "Outbreak Survival — WASD Move · LMB Shoot · RMB Aim · R Reload · Q Swap · E Buy/Use · V Knife · G Grenade · 5 Stasis";
          }
        }
      } else if (zHudEl && zHudEl.classList.contains("open")) {
        zHudEl.classList.remove("open");
        el("weaponBar").style.display = "";
        el("variantBar").style.display = "";
        renderVariantBar();
        outbreakEnterMod?.zombies?.()?.leaveSurvival?.(s);
      }

      // Fire Spawn `on('frame', ...)` hooks (used by outbreak/combat/knifeHand.js etc.)
      const frameCbs = eventListeners.get("frame");
      if (frameCbs) {
        for (const cb of frameCbs) safeStep("on.frame", () => cb(dt));
      }

      // Keep Gravity Gun (12) and Sling (9) held objects smoothly tracking the player's aim!
      if ((s.tool === 12 || s.tool === 9) && s.status?.hands?.some(h => h.owner === s.owner) && now - gravSteerTick > 50) {
        gravSteerTick = now;
        const tick = Math.max(1, Math.floor(globalThis.time.now * 60) + 1);
        globalThis.spawn({
          strike: {
            v: s.game, tick, issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1,
            seed: (++strikeSeed * 2654435761) >>> 0, tool: 11,
            x: 5, y: 0, z: 0,
            ox: cam.at[0], oy: cam.at[1], oz: cam.at[2],
            dx: cam.forward[0], dy: cam.forward[1], dz: cam.forward[2],
            mat: s.tool === 12 ? 81 : 0, alt: false,
          },
        });
      }

      // Keep paneSeen index table synced whenever cityFxPanes (glass) updates
      if (livePaneRows > 0 && livePaneRows !== syncedPaneRows) {
        const faceCount = Math.min(livePaneRows * 3, 399000);
        const idxBuf = new Uint32Array(faceCount + 1);
        idxBuf[0] = faceCount;
        for (let k = 0; k < faceCount; k++) idxBuf[1 + k] = k;
        device.queue.writeBuffer(res.buffers.byName.get("paneSeen"), 0, idxBuf.buffer);
        syncedPaneRows = livePaneRows;
      }

      if (liveSolidRows > 0 && !liveCityLogged) {
        liveCityLogged = true;
        say(`REAL CITY LOADED: ${liveSolidRows} slabs, ${liveLooseRows} loose, ${liveGreenRows} foliage, ${livePaneRows} glass panes!`);
      }
      // Auto-start live street traffic (tool 20) & Meridian elevated Metro train (tool 13) once ready!
      if (s.ready && trafficStartedForMap !== s.game && !s.zombies && (s.game === 2 || s.game === 4 || s.game === 102)) {
        trafficStartedForMap = s.game;
        const tick = Math.max(1, Math.floor(globalThis.time.now * 60) + 1);
        globalThis.spawn({
          strike: { v: s.game, tick, issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1, seed: (++strikeSeed * 2654435761) >>> 0, tool: 20, x: 0, y: 0, z: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 1, mat: 0, alt: false },
        });
        if (s.game === 2) {
          globalThis.spawn({
            strike: { v: s.game, tick: tick + 2, issued: Math.floor(Date.now() * 0.001), owner: s.owner || 1, seed: (++strikeSeed * 2654435761) >>> 0, tool: 13, x: 0, y: 0, z: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 1, mat: 0, alt: false },
          });
        }
      }

      // Update live HUD readouts & feed crosshair hit to survey.js
      const aim = aimRaycast(cam, 400);
      s.hit = aim.hit ? aim : null;
      el("aimDist").textContent = aim.hit ? `${aim.d.toFixed(1)} m` : "sky";
      el("stSlabs").textContent = fmt(liveSolidRows);
      el("stLoose").textContent = fmt(liveLooseRows);
      el("stAwake").textContent = String(s.stats?.awake || 0);
      const tons = (s.stats?.kg || 0) / 1000;
      el("stRemoved").textContent = tons >= 1 ? `${tons.toFixed(0)} t` : fmt(s.stats?.removed || 0);
      const fxCount = (burstsThing?.bursts?.count || 0) + (ordnanceThing?.ordnance?.count || 0);
      el("stFx").textContent = String(fxCount);
      el("stFps").textContent = String(fpsVal);

      // Upload main camera + orthographic sun shadow camera
      cam.tideAge = s.game === 4 ? (s.status?.tide?.age ?? -1) : -1;
      const sunCenter = [cam.at[0] + cam.forward[0] * 55, 0, cam.at[2] + cam.forward[2] * 55];
      uploadCamera(device, res.buffers, cam, { right: cam.right, up: cam.up, forward: cam.forward, aperture: 0.02 }, { sunDir, center: sunCenter, radius: 165 });

      // Shadow depth pass draw calls (standing city + collapsing debris)
      const shadowDrawCalls = [];
      if (camState.shadows) {
        if (fixedShadowPipe && liveSolidRows > 0) {
          shadowDrawCalls.push({ pipeline: fixedShadowPipe.pipeline, bindGroups: fixedShadowPipe.bindGroups, vertexCount: 4, instanceCount: liveSolidRows * 3 });
        }
        if (movingShadowPipe && liveLooseRows > 0) {
          shadowDrawCalls.push({ pipeline: movingShadowPipe.pipeline, bindGroups: movingShadowPipe.bindGroups, vertexCount: 4, instanceCount: liveLooseRows * 3 });
        }
      }

      // Live 512x512 Portal Render-to-Texture pass whenever a linked portal pair is in view!
      const portalDrawCalls = [];
      if (portalFixedPipe && liveSolidRows > 0 && apertureMod?.apertures?.() > 0 && apertureMod?.buffers?.foldBasis) {
        const fb = apertureMod.buffers.foldBasis;
        const tan = fb[3] || 1.0;
        const pCam = {
          at: [fb[0], fb[1], fb[2]],
          right: [fb[4], fb[5], fb[6]],
          up: [fb[8], fb[9], fb[10]],
          forward: [fb[12], fb[13], fb[14]],
          fov: Math.min(2.4, Math.max(0.4, 2 * Math.atan(tan))),
          time: cam.time,
          nightfall: cam.nightfall,
          storm: cam.storm,
        };
        uploadPortalCamera(device, res.buffers, pCam);
        portalDrawCalls.push({ pipeline: portalFixedPipe.pipeline, bindGroups: portalFixedPipe.bindGroups, vertexCount: 4, instanceCount: liveSolidRows * 3 });
      }

      // Main color pass draw calls: procedural sky -> opaque city -> collapsing debris -> foliage -> water -> glass panes -> rockets -> portals -> fireballs/smoke -> 3D held weapons
      const drawCalls = [];
      if (skyPipe) {
        drawCalls.push({ pipeline: skyPipe.pipeline, bindGroups: skyPipe.bindGroups, vertexCount: 4, instanceCount: 1 });
      }
      if (fixedPipe && liveSolidRows > 0) {
        drawCalls.push({ pipeline: fixedPipe.pipeline, bindGroups: fixedPipe.bindGroups, vertexCount: 4, instanceCount: liveSolidRows * 3 });
      }
      if (movingPipe && liveLooseRows > 0) {
        drawCalls.push({ pipeline: movingPipe.pipeline, bindGroups: movingPipe.bindGroups, vertexCount: 4, instanceCount: liveLooseRows * 3 });
      }
      // Hyper-realistic PBR .glb car models attached to live moving/drivable vehicles!
      if (camState.glbCars && glbRenderer && s.status?.road?.vehicles?.length) {
        glbRenderer.beginFrame([glbModels.custom, glbModels.sport, glbModels.patrol, glbModels.truck]);
        for (const v of s.status.road.vehicles) {
          if (v.dozer) continue;
          const nm = (v.name || "").toLowerCase();
          const m = glbModels.custom
            || (nm.includes("patrol") ? glbModels.patrol : nm.includes("cab") ? glbModels.truck : glbModels.sport)
            || glbModels.sport || glbModels.patrol || glbModels.truck;
          if (!m) continue;
          const hLen = Math.hypot(v.dx || 0, v.dz || 0);
          const heading = hLen > 0.05 ? Math.atan2(v.dx, v.dz) : 0;
          const pitch = Math.asin(Math.max(-0.5, Math.min(0.5, v.dy || 0)));
          const groundY = Math.max(0.02, (v.y || 0.7) - (v.halfH || 0.72));
          glbRenderer.emitDrawCalls(m, [v.x, groundY, v.z], heading, pitch, drawCalls);
        }
      }
      if (frondsPipe && liveGreenRows > 0) {
        drawCalls.push({ pipeline: frondsPipe.pipeline, bindGroups: frondsPipe.bindGroups, vertexCount: 4, instanceCount: Math.min(liveGreenRows * 10, 450000) });
      }
      if (screePipe && liveBankRows > 0) {
        drawCalls.push({ pipeline: screePipe.pipeline, bindGroups: screePipe.bindGroups, vertexCount: 33, instanceCount: Math.min(liveBankRows, 65000) });
      }
      if (gravelPipe && liveGranuleRows > 0) {
        drawCalls.push({ pipeline: gravelPipe.pipeline, bindGroups: gravelPipe.bindGroups, vertexCount: 29, instanceCount: Math.min(liveGranuleRows, 32768) });
      }
      const cordCount = cordThing?.cord?.count || 0;
      if (cordPipe && cordCount > 0) {
        drawCalls.push({ pipeline: cordPipe.pipeline, bindGroups: cordPipe.bindGroups, vertexCount: 48, instanceCount: cordCount });
      }
      const colonyCount = colonyThing?.colony?.count || 0;
      if (colonyPipe && colonyCount > 0) {
        drawCalls.push({ pipeline: colonyPipe.pipeline, bindGroups: colonyPipe.bindGroups, vertexCount: 1488, instanceCount: colonyCount });
      }
      if (crowdPipe && crowdThing?.crowd?.full > 0) {
        drawCalls.push({ pipeline: crowdPipe.pipeline, bindGroups: crowdPipe.bindGroups, vertexCount: 9560, instanceCount: crowdThing.crowd.full });
      }
      if (companyPipe) {
        const compEnts = entitiesByComp.get("company");
        if (compEnts) {
          for (const ce of compEnts) {
            const cnt = ce?.company?.out || 0;
            if (cnt > 0) {
              drawCalls.push({ pipeline: companyPipe.pipeline, bindGroups: companyPipe.bindGroups, vertexCount: 1852, instanceCount: cnt });
            }
          }
        }
      }
      // Animated 3D skeletal Zombies + bullet tracers + first-person 3D firearms in Outbreak / Zombies mode!
      if (s.zombies && zombieActorsPipe && zombieActorsMod) {
        drawCalls.push({
          pipeline: zombieActorsPipe.pipeline,
          bindGroups: zombieActorsPipe.bindGroups,
          vertexCount: zombieActorsMod.vertexCount || 7588,
          instanceCount: 36,
        });
      }
      if (s.zombies && zombieTrailsPipe && zombieTrailsMod) {
        drawCalls.push({
          pipeline: zombieTrailsPipe.pipeline,
          bindGroups: zombieTrailsPipe.bindGroups,
          vertexCount: zombieTrailsMod.vertexCount || 60,
          instanceCount: zombieTrailsMod.instances || 80,
        });
      }
      if (s.zombies && zombieViewPipe && zombieViewMesh && zombieViewMesh.vertexCount > 0) {
        drawCalls.push({
          pipeline: zombieViewPipe.pipeline,
          bindGroups: zombieViewPipe.bindGroups,
          vertexBuffers: zombieViewMesh.vertexBuffers,
          vertexCount: zombieViewMesh.vertexCount,
          instanceCount: 1,
        });
      }
      // Dynamic map-specific scenery draw calls (Capsize 475k-tri Odyssey hull + smoke, Riptide waterfalls/mist/gulls/speedboat, Miami gulls)
      for (const sc of dynamicScenery.values()) {
        if (sc.mapId !== s.game || !sc.pipe) continue;
        const ents = entitiesByComp.get(sc.name);
        if (!ents || !ents.size) continue;
        for (const ent of ents) {
          const rec = ent[sc.name];
          if (sc.mesh) {
            if (rec === false) continue;
            const inst = typeof sc.mod.instances === "number" ? sc.mod.instances : 1;
            drawCalls.push({
              pipeline: sc.pipe.pipeline, bindGroups: sc.pipe.bindGroups,
              vertexBuffers: sc.mesh.vertexBuffers, vertexCount: sc.mesh.vertexCount, instanceCount: inst,
            });
          } else {
            const inst = sc.name === "odHull" ? (rec?.batches || 0) : (rec?.count || rec?.rows || 0);
            if (inst <= 0) continue;
            drawCalls.push({
              pipeline: sc.pipe.pipeline, bindGroups: sc.pipe.bindGroups,
              vertexCount: sc.mod.vertexCount || 4, instanceCount: inst,
            });
          }
        }
      }
      // Surrounding terrain hills, harbor quay, ferry boat & Miami far-bay islands (seaway.js)
      if (seawayPipe && seawayThings.length) {
        for (const st of seawayThings) {
          const coast = st.seaway?.coast;
          if (coast == null || coast === 255 || coast === 254) continue;
          const m = getSeawayMesh(coast);
          if (m && m.vertexCount > 0) {
            drawCalls.push({
              pipeline: seawayPipe.pipeline,
              bindGroups: seawayPipe.bindGroups,
              vertexBuffers: m.vertexBuffers,
              vertexCount: m.vertexCount,
              instanceCount: 1,
            });
          }
        }
      }
      // Animated ocean / bay water on Riptide (4), Capsize (5), and Miami (102)
      if (waterPipe && (s.game === 4 || s.game === 5 || s.game === 102)) {
        const isMiami = s.game === 102;
        const isShip = s.game === 5;
        const floodRise = (s.game === 4 && s.status?.tide?.age > 0) ? Math.min(8.5, s.status.tide.age * 0.4) : 0;
        const level = isShip ? 0.0 : isMiami ? -0.35 : (-1.2 + floodRise);
        const waveAmp = isShip ? 0.42 : isMiami ? 0.22 : 0.14;
        const tropical = isMiami ? 1.0 : 0.2;
        const deep = isMiami ? [0.02, 0.24, 0.34, 1] : isShip ? [0.02, 0.09, 0.18, 1] : [0.04, 0.16, 0.24, 1];
        device.queue.writeBuffer(res.buffers.water, 0, new Float32Array([level, waveAmp, tropical, 0, ...deep]).buffer);
        drawCalls.push({ pipeline: waterPipe.pipeline, bindGroups: waterPipe.bindGroups, vertexCount: 4, instanceCount: 1 });
      }
      if (panesPipe && syncedPaneRows > 0) {
        drawCalls.push({ pipeline: panesPipe.pipeline, bindGroups: panesPipe.bindGroups, vertexCount: 4, instanceCount: Math.min(syncedPaneRows * 3, 399000) });
      }
      const ordCount = ordnanceThing?.ordnance?.count || 0;
      if (ordnancePipe && ordCount > 0) {
        drawCalls.push({
          pipeline: ordnancePipe.pipeline,
          bindGroups: ordnancePipe.bindGroups,
          vertexCount: ordnanceMod?.vertexCount || 256,
          instanceCount: ordCount,
        });
      }
      const rotorCount = rotorThing?.rotor?.count || 0;
      if (rotorPipe && rotorCount > 0) {
        drawCalls.push({ pipeline: rotorPipe.pipeline, bindGroups: rotorPipe.bindGroups, vertexCount: 6, instanceCount: rotorCount });
      }
      const warnCount = warningThing?.warning?.count || 0;
      if (warningPipe && warnCount > 0) {
        drawCalls.push({ pipeline: warningPipe.pipeline, bindGroups: warningPipe.bindGroups, vertexCount: 4, instanceCount: warnCount });
      }
      const flowCount = flowThing?.flow?.count || 0;
      if (flowPipe && flowCount > 0) {
        drawCalls.push({ pipeline: flowPipe.pipeline, bindGroups: flowPipe.bindGroups, vertexCount: 4, instanceCount: Math.min(flowCount, 65000) });
      }
      const apertureCount = apertureThing?.aperture?.count || 0;
      if (aperturePipe && apertureCount > 0) {
        drawCalls.push({ pipeline: aperturePipe.pipeline, bindGroups: aperturePipe.bindGroups, vertexCount: 6, instanceCount: apertureCount });
      }
      const surveyCount = surveyThing?.survey?.count || 0;
      if (surveyPipe && surveyCount > 0) {
        drawCalls.push({ pipeline: surveyPipe.pipeline, bindGroups: surveyPipe.bindGroups, vertexCount: 18, instanceCount: surveyCount });
      }
      const burstCount = burstsThing?.bursts?.count || 0;
      if (burstsPipe && burstCount > 0) {
        drawCalls.push({
          pipeline: burstsPipe.pipeline,
          bindGroups: burstsPipe.bindGroups,
          vertexCount: 6,
          instanceCount: burstCount,
        });
      }
      // First-person 3D held weapons: Rocket (0), Cutter/Torch/Portals/Gravity (1,2,11,12), & Harpoon Winch (10)
      if (!s.zombies && launcherPipe && launcherMesh && launcherMesh.vertexCount > 0 && s.tool === 0) {
        drawCalls.push({
          pipeline: launcherPipe.pipeline,
          bindGroups: launcherPipe.bindGroups,
          vertexBuffers: launcherMesh.vertexBuffers,
          vertexCount: launcherMesh.vertexCount,
          instanceCount: 1,
        });
      }
      if (vectorPipe && vectorMesh && vectorMesh.vertexCount > 0 && (s.tool === 1 || s.tool === 2 || s.tool === 11 || s.tool === 12)) {
        drawCalls.push({
          pipeline: vectorPipe.pipeline,
          bindGroups: vectorPipe.bindGroups,
          vertexBuffers: vectorMesh.vertexBuffers,
          vertexCount: vectorMesh.vertexCount,
          instanceCount: 1,
        });
      }
      if (winchPipe && winchMesh && winchMesh.vertexCount > 0 && s.tool === 10) {
        drawCalls.push({
          pipeline: winchPipe.pipeline,
          bindGroups: winchPipe.bindGroups,
          vertexBuffers: winchMesh.vertexBuffers,
          vertexCount: winchMesh.vertexCount,
          instanceCount: 1,
        });
      }
      drawInfo.drawCalls = drawCalls.length;
      const clearColor = {
        r: 0.45 * (1 - nb) + 0.04 * nb,
        g: 0.62 * (1 - nb) + 0.07 * nb,
        b: 0.82 * (1 - nb) + 0.13 * nb,
        a: 1,
      };
      renderFrame({
        device, context: ctx, depthView,
        shadowDepthView: camState.shadows ? res.shadowDepthView : null,
        shadowDrawCalls,
        portalColorView: portalDrawCalls.length ? res.portalColorView : null,
        portalDepthView: portalDrawCalls.length ? res.portalDepthView : null,
        portalDrawCalls,
        drawCalls,
        clearColor,
      });

      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  renderInspector(report, host, scheduler, { gpuName, frame, shaders, drawInfo, compileReport });
  say("done");
}

function renderInspector(r, host, sch, env) {
  const card = (k, v, sub) => `<div class=c><b>${v}</b><span>${k}</span>${sub ? `<i>${sub}</i>` : ""}</div>`;
  const modBytes = r.shaders.reduce((a, s) => a + s.bytes, 0);
  el("cards").innerHTML = [
    card("tools loaded", r.loaded.length, `of ${r.tools}`),
    card("failed", r.failed.length + r.missing.length, "import or alloc"),
    card("shaders clean", `${env.compileReport.ok.length}/${env.compileReport.total}`, fmt(modBytes) + " B source"),
    card("pipelines", env.drawInfo?.pipelines || 0, "created"),
    card("passes", r.passes, r.ahead + " ahead"),
    card("tables", host.tables.size, fmt(host.stats.tableBytes) + " B"),
    card("textures", host.textures.size, fmt(host.stats.textureBytes) + " B"),
    card("exported fns", r.fns, "step/mesh/…"),
    card("frame 1", env.frame.ran + " ran", env.frame.skipped + " skipped"),
    card("mode", env.gpuName.includes("WebGPU") ? "WebGPU" : "report", env.gpuName),
    card("load time", r.ms.toFixed(0) + " ms", ""),
  ].join("");

  const rows = [...r.loaded].sort((a, b) => b.shaderBytes - a.shaderBytes).map(t =>
    `<tr><td class=m>${t.name}</td><td>${t.keys.map(k => `<em>${k}</em>`).join("")}</td>
      <td class=n>${t.passes}</td><td class=n>${t.tables}</td><td class=n>${t.textures}</td>
      <td class=n>${t.fns}</td><td class=n>${t.shaderBytes ? fmt(t.shaderBytes) : "–"}</td>
      <td class=e>${t.errors.join("; ")}</td></tr>`);
  el("tools").innerHTML = rows.join("");

  const bad = [...r.missing.map(m => [m.tool, m.error]), ...r.failed.map(m => [m.tool, m.error])];
  el("bad").innerHTML = bad.map(([n, e]) => `<tr><td class=m>${n}</td><td class=e>${(e||"").slice(0,200)}</td></tr>`).join("");
  el("count").textContent = r.loaded.length + " / " + r.tools;

  el("passlist").innerHTML = sch.order().map(p =>
    `<tr><td class=m>${p.tool}</td><td>${p.label || ""}</td>
     <td>${p.ahead ? '<em>ahead</em>' : ''}</td>
     <td class=n>${p.ran ? p.n : "–"}</td>
     <td class=e>${(p.targets||[]).join(",")}</td>
     <td class=e>${p.error || ""}</td></tr>`).join("");
}

boot().catch(e => { say("FATAL " + e.message); console.error(e); });
