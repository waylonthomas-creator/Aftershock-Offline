/** Dump the real JS exports of the tools the faces depend on. */
import { installStubs } from "./stubs.mjs";
import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "../aftershock-src");
const L = [];
const log = (...a) => L.push(a.join(" "));
installStubs();
// `pointer` and `spawn` are the two globals the game leaves undefined until
// the browser hands them over.
globalThis.spawn = globalThis.spawn || (() => {});
globalThis.pointer = globalThis.pointer || { at: [0, 0, 0], down: false, drag: 0 };
const list = process.argv.slice(2);
const mods = {};
for (const n of list) {
  for (const cand of [path.join(SRC, n + ".js"), path.join(SRC, n, "index.js")]) {
    try { mods[n] = await import(pathToFileURL(cand).href); break; } catch (e) { if (cand.endsWith(".js")) log("!! " + n + " :: " + String(e && e.message).slice(0, 160)); }
  }
}
for (const n in mods) {
  const m = mods[n];
  log("==== " + n);
  for (const k of Object.keys(m)) {
    const v = m[k];
    const t = typeof v;
    if (t === "function") log("  fn " + k + "/" + v.length);
    else if (t === "number") log("  num " + k + " = " + v);
    else if (Array.isArray(v)) log("  arr " + k + " len " + v.length);
    else if (v && typeof v === "object") log("  obj " + k + " {" + Object.keys(v).slice(0, 8).join(",") + "}");
    else if (v && v.buffer) log("  " + v.constructor.name + " " + k + " len " + v.length);
    else log("  " + t + " " + k + " = " + String(v).slice(0, 60));
  }
}
writeFileSync("runtime/_probe2.out", L.join("\n"));
process.stdout.write(L.length + " lines\n");
