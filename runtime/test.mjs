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
import { compose } from "./render.mjs";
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
  "render.mjs", "scheduler.mjs", "server.mjs", "stubs.mjs", "verify.mjs", "test.mjs",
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

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
