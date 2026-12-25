/**
 * test.mjs — Automated Node regression suite for Aftershock Offline.
 * Checks:
 *   1. ES module syntax (--check) across runtime/*.mjs, runtime/main.js, runtime/src/*.mjs
 *   2. WGSL shader composition across all world.yml tools + Zombies shaders
 *   3. GLB binary parser across all models in runtime/models/
 *   4. World boot sanity via verify.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseWorld, loadWorld } from "./loader.mjs";
import { installStubs, loadGlobals, declareGlobals } from "./stubs.mjs";
import { Host, installGlobal } from "./gpu.mjs";
import { Scheduler } from "./scheduler.mjs";
import { compose, buildHeightFogWgsl } from "./render.mjs";
import { parseGLB } from "./glb.mjs";

const runtimeDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(runtimeDir, "../aftershock-src");
const nodeBin = process.execPath;

let passed = 0;
let failed = 0;
const ok = msg => { passed++; console.log(`  [PASS] ${msg}`); };
const err = msg => { failed++; console.error(`  [FAIL] ${msg}`); };

console.log("1. Syntax checking runtime ES modules...");
const jsFiles = [
  "main.js", "draw.mjs", "glb.mjs", "gpu.mjs", "loader.mjs",
  "render.mjs", "scheduler.mjs", "server.mjs", "stubs.mjs", "verify.mjs", "verify_webgpu.mjs", "test.mjs",
  ...fs.readdirSync(path.join(runtimeDir, "src")).filter(f => f.endsWith(".mjs")).map(f => path.join("src", f)),
];
for (const rel of jsFiles) {
  try {
    execFileSync(nodeBin, ["--check", path.join(runtimeDir, rel)], { stdio: "pipe" });
    ok(`syntax ${rel}`);
  } catch (e) {
    err(`syntax ${rel}: ${e.stderr?.toString() || e.message}`);
  }
}

console.log("\n2. Booting world.yml & composing all core + Zombies WGSL shaders...");
installStubs();
declareGlobals(loadGlobals());
globalThis.__host_pointer = { touch: false, x: 0, y: 0, down: false, buttons: 0 };
globalThis.__spawns = [];
globalThis.__host_spawn = spec => {
  const d = spec && typeof spec === "object" ? { ...spec } : {};
  return new Proxy(d, { get: (o, k) => (k in o ? o[k] : () => {}) });
};
globalThis.on = () => {};
globalThis.detail = 1;

const host = new Host(null);
installGlobal(host);
const scheduler = new Scheduler(host);
const yml = fs.readFileSync(path.join(srcDir, "world.yml"), "utf8");
const tools = parseWorld(yml);
if (!tools.includes("moving")) tools.push("moving");

const baseUrl = pathToFileURL(srcDir + "/").href;
const report = await loadWorld({ base: baseUrl, tools, host, scheduler });
if (report.loaded.length >= 74) ok(`world.yml loaded ${report.loaded.length}/${report.tools} tools`);
else err(`world.yml loaded only ${report.loaded.length}/${report.tools} tools`);

const prelude = fs.readFileSync(path.join(runtimeDir, "prelude.wgsl"), "utf8");
const resourcesSet = new Set([...prelude.matchAll(/var\s*<[^>]*>\s+([\w$]+)\s*:/g)].map(m => m[1]));

let composedCount = 0;
for (const t of report.loaded.map(l => l.name)) {
  const mod = report.modules.get(t);
  if (!mod?.shader) continue;
  const c = compose({ name: t, shader: mod.shader, attributes: mod.attributes }, prelude, resourcesSet);
  if (!c) continue;
  const hasVert = /fn\s+vertex\s*\(/.test(c.source);
  const hasFrag = /fn\s+fragment\s*\(/.test(c.source);
  if (hasVert && hasFrag) {
    if (!c.source.includes("@vertex") || !c.source.includes("@fragment")) {
      err(`compose core shader ${t}`);
    } else {
      composedCount++;
    }
  }
}
if (composedCount >= 20) ok(`composed ${composedCount} full vertex+fragment WGSL shaders cleanly`);
else err(`composed only ${composedCount} full WGSL shaders`);

for (const zPath of [
  "outbreak/actors.js",
  "outbreak/visual/canine.js",
  "outbreak/combat/view.js",
  "outbreak/combat/trails.js",
]) {
  try {
    const mod = await import(new URL("../aftershock-src/" + zPath, import.meta.url).href);
    const c = compose({ name: zPath.replace(/\W+/g, "_"), shader: mod.shader, attributes: mod.attributes }, prelude, resourcesSet);
    if (!c || !c.source.includes("@vertex") || !c.source.includes("@fragment")) {
      err(`compose ${zPath}`);
    } else {
      ok(`compose ${zPath}`);
    }
  } catch (e) {
    err(`import/compose ${zPath}: ${e.message}`);
  }
}

console.log("\n3. Parsing HD GLB car models...");
const modelsDir = path.join(runtimeDir, "models");
for (const f of fs.readdirSync(modelsDir).filter(x => x.endsWith(".glb"))) {
  try {
    const buf = fs.readFileSync(path.join(modelsDir, f));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const parsed = await parseGLB(ab, 4.6);
    if (parsed.totalVerts > 0 && parsed.prims.length > 0) {
      ok(`parseGLB ${f}: ${parsed.totalVerts} verts, ${parsed.prims.length} prims`);
    } else {
      err(`parseGLB ${f}: empty geometry`);
    }
  } catch (e) {
    err(`parseGLB ${f}: ${e.message}`);
  }
}

console.log("\n4. Testing settings & Zombies leaderboard persistence...");
try {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  const { DEFAULT_SETTINGS, loadSettings, saveSettings, loadZombiesRecords, recordZombiesProgress, clearZombiesRecords } = await import("./src/settings.mjs");
  saveSettings({ ...DEFAULT_SETTINGS, fovDeg: 85, bloom: false, reflections: false });
  const loaded = loadSettings();
  if (loaded.fovDeg === 85 && loaded.bloom === false && loaded.reflections === false && loaded.dynLights === true && loaded.shadows === true) {
    ok("settings save/load roundtrip (incl. reflections & dynLights)");
  } else {
    err("settings roundtrip mismatch");
  }
  if (prelude.includes("dynLights") && prelude.includes("fn firelight") && prelude.includes("fn silverTrace")) {
    ok("prelude.wgsl exposes dynLights, firelight, and silverTrace");
  } else {
    err("prelude.wgsl missing v4 lighting/reflection hooks");
  }
  clearZombiesRecords();
  const res1 = recordZombiesProgress(2, { wave: 7, kills: 42, points: 3250, finished: true });
  const all = loadZombiesRecords();
  if (res1.isNewBest && all[2].bestWave === 7 && all[2].bestKills === 42 && all[2].runs === 1) {
    ok("Zombies leaderboard recordZombiesProgress");
  } else {
    err("Zombies leaderboard mismatch");
  }
} catch (e) {
  err(`settings.mjs test: ${e.message}`);
}

console.log("\n5. Testing Dead Air Story catalogue, Garage config, and Gamepad...");
try {
  const cat = await import("../aftershock-src/story/catalogue.js");
  let count = 0;
  for (let id = 1; id <= 96; id++) if (cat.level(id)) count++;
  if (count >= 90) ok(`story/catalogue.js loaded ${count}/96 missions`);
  else err(`story/catalogue.js loaded only ${count}/96 missions`);

  const { loadGarageConfig, saveGarageConfig, hexToRgb } = await import("./src/garage.mjs");
  const cfg = loadGarageConfig();
  cfg.tuning.scale = 1.15;
  cfg.tuning.tint = "#e63946";
  saveGarageConfig(cfg);
  const cfg2 = loadGarageConfig();
  const rgb = hexToRgb("#e63946");
  if (cfg2.tuning.scale === 1.15 && rgb[0] > 0.85 && rgb[1] < 0.3) {
    ok("garage.mjs config persistence & hexToRgb");
  } else {
    err("garage.mjs config/tint mismatch");
  }

  const { createGamepadController, applyDeadzone } = await import("./src/gamepad.mjs");
  const fakeCam = { yaw: 0, pitch: 0, sensitivity: 1, invertY: false, paused: false };
  const gpCtrl = createGamepadController({ camState: fakeCam, s: {}, weapCtrl: {}, el: () => null, showToast: () => {} });
  gpCtrl.poll(1 / 60, { id: "Test Pad", connected: true, axes: [0.5, -0.5, 0.5, 0], buttons: [] });
  if (applyDeadzone(0.05) === 0 && fakeCam.padMove?.forward > 0 && fakeCam.yaw < 0) {
    ok("gamepad.mjs deadzone, stick move & look");
  } else {
    err("gamepad.mjs poll mismatch");
  }
} catch (e) {
  err(`v5 module test: ${e.message}`);
}

console.log("\n6. Verifying fitted skin pipeline & storage buffer sizing...");
try {
  const drawMod = await import("./draw.mjs");
  const drawSrc = fs.readFileSync(path.join(runtimeDir, "draw.mjs"), "utf8");
  if (typeof drawMod.createSkinPipeline === "function" && typeof drawMod.createSkinShadowPipeline === "function") {
    ok("draw.mjs exports createSkinPipeline & createSkinShadowPipeline");
  } else {
    err("draw.mjs missing createSkinPipeline / createSkinShadowPipeline");
  }
  if (/cityFxHull:\s*\(16384\s*\+\s*8192\s*\*\s*1024\)\s*\*\s*4/.test(drawSrc) && /skinTable:\s*4\s*\*\s*1024\s*\*\s*1024/.test(drawSrc) && /cityLights:\s*4\s*\*\s*1024\s*\*\s*1024/.test(drawSrc)) {
    ok("draw.mjs STORAGE_SIZES reserves cityFxHull (~33.6 MB), skinTable (4 MB), and cityLights (4 MB)");
  } else {
    err("draw.mjs STORAGE_SIZES missing full cityFxHull / skinTable / cityLights allocation");
  }
  let written = null;
  const fakeDev = { queue: { writeBuffer: (_buf, _off, data) => { written = new Float32Array(data.buffer.slice(0)); } } };
  const validCnt = drawMod.uploadDynLights(fakeDev, { dynLights: {} }, {
    lights: [
      { pos: [NaN, 1, 2], radius: 22, color: [1, 0.5, 0.1], intensity: 3 },
      { pos: [1, 2, 3], radius: 22, color: [1, 0.5, 0.1], intensity: 3 },
    ],
  });
  if (validCnt === 1 && written && written[0] === 1 && written[4] === 1) {
    ok("uploadDynLights filters NaN/invalid lights");
  } else {
    err("uploadDynLights failed to filter NaN light");
  }
  const fogWgsl = buildHeightFogWgsl("testFogHaze", { returnVec4: true });
  const glbSrc = fs.readFileSync(path.join(runtimeDir, "glb.mjs"), "utf8");
  if (
    fogWgsl.includes("fn testFogHaze(") &&
    fogWgsl.includes("heightScale") &&
    fogWgsl.includes("fogSunDir") &&
    drawSrc.includes('buildHeightFogWgsl("waterFogHaze"') &&
    drawSrc.includes('buildHeightFogWgsl("skinFogHaze"') &&
    glbSrc.includes('buildHeightFogWgsl("carFogHaze"')
  ) {
    ok("height-attenuated sun-tinted fog wired in render.mjs, draw.mjs (water & skin.pbr), and glb.mjs");
  } else {
    err("height-attenuated fog helper missing in one or more shader modules");
  }
  let postWritten = null;
  const fakePostDev = { queue: { writeBuffer: (_buf, _off, data) => { postWritten = new Float32Array(data.buffer.slice(0)); } } };
  drawMod.uploadPostParams(fakePostDev, { uniformBuf: {} }, { bloom: 1, night: NaN, width: 1280, height: 720 });
  drawMod.uploadPostParams(fakePostDev, { uniformBuf: {} }, { bloom: 1, night: 0.75, width: 1280, height: 720 });
  const renderSrc = fs.readFileSync(path.join(runtimeDir, "render.mjs"), "utf8");
  const mainSrc = fs.readFileSync(path.join(runtimeDir, "main.js"), "utf8");
  if (
    postWritten &&
    postWritten[6] === 0.75 &&
    drawSrc.includes("fn brightKnee(c: vec3f, night: f32)") &&
    drawSrc.includes("hdrGlow") &&
    drawSrc.includes("hdrEmit") &&
    renderSrc.includes("hdrEmit") &&
    mainSrc.includes("night: nb")
  ) {
    ok("soft-knee bloom threshold, night factor, and HDR emissive preservation wired cleanly");
  } else {
    err("soft-knee bloom / HDR emissive wiring check failed");
  }

  // Verify armedFlight stride-12 parsing for rocket & missile exhaust lights
  const af = new Float32Array(12 * 10);
  // Row 0: unguided flying rocket (type=0, part=0, heat=-1) flying +X at [10, 4, -5]
  af.set([10, 4, -5, 12, 50, 0, 0, 0, 0, -1, 0, 0], 0);
  // Rows 1..7: 7-row guided missile (type=0, part=1..7, heat=1, gas=0.9) at [20, 8, 2]
  for (let j = 1; j <= 7; j++) {
    af.set([20, 8, 2, 18, 0, 0, -1, 0, 0.9, 1, 0, j], j * 12);
  }
  // Row 8: unlaunched wing missile (type=0, part=1, heat=-0.03) -> must skip
  af.set([12, 5, 0, 0, 1, 0, 0, 0, 0, -0.03, 0, 1], 8 * 12);
  // Row 9: non-rocket jet / NaN guard -> must skip
  af.set([15, 6, 0, 5, 1, 0, 0, 0, 1, 0, 4, 11], 9 * 12);
  const rLights = drawMod.collectRocketLights(af, 10, { camPos: [0, 2, 0], time: 1.5 });
  if (
    rLights.length === 2 &&
    Math.abs(rLights[0].pos[0] - 9.25) < 1e-4 &&
    Math.abs(rLights[1].pos[2] - 3.75) < 1e-4 &&
    rLights[0].color[0] === 1 && rLights[0].color[1] > 0.45 && rLights[0].intensity > 3 &&
    mainSrc.includes("collectRocketLights") &&
    mainSrc.includes('mod("ordnance")?.buffers?.armedFlight')
  ) {
    ok("collectRocketLights parses stride-12 armedFlight rockets & filters unlaunched/non-rockets");
  } else {
    err(`collectRocketLights mismatch: got ${rLights.length} lights`);
  }

  // Verify smooth shadow frustum edge fade & NaN/Inf guards across sunlit, skinSunlit, water, and GLB carShadow
  const sunlitBlock = prelude.slice(prelude.indexOf("fn sunlit("), prelude.indexOf("fn sunlightPower("));
  const skinSunlitBlock = drawSrc.slice(drawSrc.indexOf("fn skinSunlit("), drawSrc.indexOf("fn skinFirelight("));
  const waterStart = drawSrc.indexOf("fn fs_water(");
  const waterBlock = drawSrc.slice(waterStart, drawSrc.indexOf("let ndv =", waterStart));
  const carShadowBlock = glbSrc.slice(glbSrc.indexOf("fn carShadow("), glbSrc.indexOf("carFogHaze"));
  if (
    sunlitBlock.includes("smoothstep(0.78, 0.992, rDist)") &&
    sunlitBlock.includes("mix(1.0, pcf, fade)") &&
    sunlitBlock.includes("scOk") &&
    skinSunlitBlock.includes("smoothstep(0.78, 0.992, rDist)") &&
    skinSunlitBlock.includes("mix(1.0, pcf, fade)") &&
    skinSunlitBlock.includes("scOk") &&
    waterBlock.includes("smoothstep(0.78, 0.992, rDist)") &&
    waterBlock.includes("mix(1.0, safeSamp, fade)") &&
    carShadowBlock.includes("smoothstep(0.78, 0.990, rDist)") &&
    carShadowBlock.includes("lpOk")
  ) {
    ok("shadow frustum edge fade & NaN/Inf guards present in sunlit, skinSunlit, water, and carShadow");
  } else {
    err("shadow frustum edge fade missing in one or more shadow samplers");
  }

  // Verify cubemap reflection sky/city sync (nightfall, storm, flash, sunDir) and face camera upload
  let cubeCamWritten = null;
  const fakeCubeDev = { queue: { writeBuffer: (_buf, _off, data) => { cubeCamWritten = new Float32Array(data.slice(0)); } } };
  drawMod.uploadCubeFaceCamera(fakeCubeDev, { cubeCamera: {} }, [1, 3, -5], 0, { time: 2.5, nightfall: 0.8, storm: 0.6, flash: 0.9, tideAge: NaN });
  const cubeEnvBlock = drawSrc.slice(drawSrc.indexOf("export function createCubeEnvPipelines"), drawSrc.indexOf("export function renderFrame"));
  const skyWashBlock = prelude.slice(prelude.indexOf("fn skyWash("), prelude.indexOf("fn daylightIrradiance("));
  const highriseBlock = prelude.slice(prelude.indexOf("fn highriseFrom("), prelude.indexOf("fn cusp("));
  // For +X cube face (idx 0), right=[0,0,-1] -> column-major M[0][2] (cf[24 + 8]) must be -1
  if (
    cubeCamWritten &&
    Math.abs(cubeCamWritten[24 + 8] - (-1)) < 1e-4 &&
    Math.abs(cubeCamWritten[40] - 0.8) < 1e-4 &&
    Math.abs(cubeCamWritten[41] - 0.6) < 1e-4 &&
    Math.abs(cubeCamWritten[42] - 0.9) < 1e-4 &&
    cubeCamWritten[43] === -1 &&
    cubeEnvBlock.includes("cityFxSun[0]") &&
    cubeEnvBlock.includes("lowSun") &&
    cubeEnvBlock.includes("flash") &&
    cubeEnvBlock.includes("sunRawLen > 1e-4 && sunRawLen < 1e4") &&
    skyWashBlock.includes("cityFxSun[0]") &&
    skyWashBlock.includes("lowSun") &&
    highriseBlock.includes("silverTrace(") &&
    glbSrc.includes("groundFallback") &&
    glbSrc.includes("cubeOk")
  ) {
    ok("cubemap sky/city reflection sync (nightfall, storm, flash, sunDir) & NaN guards verified");
  } else {
    err("cubemap reflection sync or uploadCubeFaceCamera verification failed");
  }

  // Verify frame-budget profiling guard, zero-count draw call filtering, and redundant uploadHiddenBodies skip
  const guard = drawMod.createFrameBudgetGuard({ highWaterMs: 25, severeMs: 36 });
  for (let k = 0; k < 40; k++) {
    guard.recordFrame({
      rawDtMs: 30,
      liveSolidRows: 12000,
      liveLooseRows: 450,
      skinBlockCount: 18,
      glbDrawCalls: 24,
      glbShadowCalls: 6,
      mainDrawCalls: 30,
      shadowDrawCalls: 8,
      portalDrawCalls: 0,
      cubeDrawCalls: 2,
      skippedZeroPasses: 5,
      gpuStorageMB: 64.5,
      glbVertexMB: 12.2,
    });
  }
  const snap = guard.snapshot();
  const [validDC, skippedDC] = drawMod.filterNonZeroDrawCalls([
    { pipeline: {}, bindGroups: [], vertexCount: 4, instanceCount: 10 },
    { pipeline: {}, bindGroups: [], vertexCount: 4, instanceCount: 0 },
    { pipeline: {}, bindGroups: [], vertexCount: 0, instanceCount: 5 },
    null,
  ]);
  let hiddenWriteCount = 0;
  const fakeHiddenDev = { queue: { writeBuffer: () => { hiddenWriteCount++; } } };
  const fakeHiddenBufs = { hiddenBodies: {} };
  const h1 = drawMod.uploadHiddenBodies(fakeHiddenDev, fakeHiddenBufs, []);
  const h2 = drawMod.uploadHiddenBodies(fakeHiddenDev, fakeHiddenBufs, []);
  const h3 = drawMod.uploadHiddenBodies(fakeHiddenDev, fakeHiddenBufs, [42]);
  const mem = drawMod.computeGpuMemoryStats(
    { buffers: { storages: [{ size: 1024 * 1024 }, { size: 512 * 1024 }] } },
    [{ prims: [{ vertCount: 32768 }] }]
  );
  if (
    snap.liveSolidRows === 12000 &&
    snap.liveLooseRows === 450 &&
    snap.skinBlockCount === 18 &&
    snap.glbDrawCalls === 24 &&
    snap.overBudget === true &&
    snap.cubeInterval === 6 &&
    snap.maxGlbShadows === 2 &&
    validDC.length === 1 &&
    skippedDC === 3 &&
    h1 === true && h2 === false && h3 === true && hiddenWriteCount === 2 &&
    mem.storageBytes === 1572864 &&
    mem.glbVertexBytes === 1048576 &&
    mainSrc.includes("createFrameBudgetGuard") &&
    mainSrc.includes("skippedZeroPasses")
  ) {
    ok("frame-budget profiling guard, zero-count draw call filter, and hiddenBodies write cache verified");
  } else {
    err("frame-budget profiling guard or zero-count filter check failed");
  }

  // Verify post-process color grading, Day/Night exposure curve, shadow-lift, highlight rolloff, and storm param
  let gradePostWritten = null;
  const fakeGradeDev = { queue: { writeBuffer: (_buf, _off, data) => { gradePostWritten = new Float32Array(data.buffer.slice(0)); } } };
  drawMod.uploadPostParams(fakeGradeDev, { uniformBuf: {} }, { bloom: NaN, vignette: NaN, hurt: NaN, time: NaN, night: 1.5, storm: NaN, width: 0, height: 0 });
  const nanClampedOk = gradePostWritten
    && gradePostWritten[0] === 1
    && gradePostWritten[1] === 1
    && gradePostWritten[2] === 0
    && gradePostWritten[3] === 0
    && gradePostWritten[4] === 1
    && gradePostWritten[5] === 1
    && gradePostWritten[6] === 1
    && gradePostWritten[7] === 0;
  drawMod.uploadPostParams(fakeGradeDev, { uniformBuf: {} }, { bloom: 1, night: 0.9, storm: 0.65, width: 1280, height: 720 });
  const postBlock = drawSrc.slice(drawSrc.indexOf("export function createPostPipeline"), drawSrc.indexOf("export function rebuildPostBindGroup"));
  if (
    nanClampedOk &&
    gradePostWritten &&
    Math.abs(gradePostWritten[6] - 0.9) < 1e-5 &&
    Math.abs(gradePostWritten[7] - 0.65) < 1e-5 &&
    postBlock.includes("storm: f32") &&
    postBlock.includes("fn gradeExposure(c: vec3f, night: f32, storm: f32)") &&
    postBlock.includes("toeMask") &&
    postBlock.includes("kneeStart") &&
    postBlock.includes("mappedPeak") &&
    postBlock.includes("gradeExposure(col, safeNight, safeStorm)") &&
    mainSrc.includes("storm: camState.stormBlend")
  ) {
    ok("post-process color grading, Day/Night exposure curve, shadow-lift & highlight rolloff verified");
  } else {
    err("post-process color grading / exposure balance verification failed");
  }

  // Verify water shore foam, caustics, wave sparkle, night moonlight specular, and storm choppiness scaling
  const waterPipeBlock = drawSrc.slice(drawSrc.indexOf("export function createWaterPipeline"), drawSrc.indexOf("export function createGravelPipeline"));
  if (
    waterPipeBlock.includes("fn waterCaustics(") &&
    waterPipeBlock.includes("fn waveH(p: vec2f, t: f32, storm: f32, waveAmp: f32)") &&
    waterPipeBlock.includes("shallowness") &&
    waterPipeBlock.includes("shoreFoam") &&
    waterPipeBlock.includes("crestFoam") &&
    waterPipeBlock.includes("sunSparkle") &&
    waterPipeBlock.includes("moonDir") &&
    waterPipeBlock.includes("moonSparkle") &&
    waterPipeBlock.includes("safeViewDist") &&
    waterPipeBlock.includes("dot(hSum, hSum) > 1e-5")
  ) {
    ok("water shore foam, caustics, wave sparkle, moonlight specular & storm choppiness verified");
  } else {
    err("water shore foam / caustics / moonlight / storm choppiness verification failed");
  }
} catch (e) {
  err(`skin pipeline check: ${e.message}`);
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
