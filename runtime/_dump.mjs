
import { installStubs, declareGlobals, loadGlobals } from "./stubs.mjs";
installStubs(); declareGlobals(loadGlobals());
globalThis.__host_pointer={touch:false}; globalThis.__host_spawn=()=>({count:0});
const { compose } = await import("./render.mjs");
const fs = await import("node:fs");
const pre = fs.readFileSync(new URL("./prelude.wgsl", import.meta.url), "utf8");
const names = process.argv.slice(2);
for (const n of names) {
  const mod = await import("../aftershock-src/" + n + ".js");
  const c = compose({ name: n, shader: mod.shader }, pre);
  fs.writeFileSync("_c_" + n + ".wgsl", c.source);
  console.log("wrote _c_" + n + ".wgsl  " + c.source.length + " B");
}
