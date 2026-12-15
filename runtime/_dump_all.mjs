
/** Dump composed shaders to _c_*.wgsl for offline inspection. */
import { installStubs, loadGlobals, declareGlobals } from "./stubs.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseWorld, loadWorld } from "./loader.mjs";
import { Host, installGlobal } from "./gpu.mjs";
import { Scheduler } from "./scheduler.mjs";
import { compose } from "./render.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, "../aftershock-src");
const fileURL = pathToFileURL(srcDir + "/").href;
const base = fileURL;

installStubs();
declareGlobals(loadGlobals());
globalThis.__host_pointer = { touch: false, x: 0, y: 0, down: false };
globalThis.__spawns = [];
globalThis.__host_spawn = (spec) => {
  const d = spec && typeof spec === "object" ? spec : {};
  const key = d.looseView ? "looseView" : d.flow ? "flow" : d.warning ? "warning"
          : d.crowd ? "crowd" : d.grounding ? "grounding" : Object.keys(d)[0] || "anon";
  globalThis.__spawns.push(key);
  return new Proxy({ key, at: d.at, size: d.size, count: 0 }, {
    get(o, k) { return k in o ? o[k] : () => {}; },
    set(o, k, v) { o[k] = v; return true; },
  });
};

const yml = readFileSync(path.join(srcDir, "world.yml"), "utf8");
const tools = parseWorld(yml);
const host = new Host(null);
installGlobal(host);
const scheduler = new Scheduler(host);
const r = await loadWorld({ base, tools, host, scheduler });

const prelude = readFileSync(path.resolve(here, "prelude.wgsl"), "utf8");
const resources = new Set([...prelude.matchAll(/var\s*<[^>]*>\s+([\w$]+)\s*:/g)].map(m => m[1]));

let dumped = 0;
for (const t of r.loaded.map(l => l.name)) {
  const mod = await import(pathToFileURL(path.join(srcDir, t + ".js")).href);
  if (!mod.shader || typeof mod.shader !== "string") continue;
  const c = compose({ name: t, shader: mod.shader }, prelude, resources);
  if (!c) continue;
  const outPath = path.resolve(here, "_c_" + t + ".wgsl");
  writeFileSync(outPath, c.source, "utf8");
  dumped++;
}
console.log(`dumped ${dumped} composed shaders`);
