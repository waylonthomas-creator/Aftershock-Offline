
import { installStubs, declareGlobals, loadGlobals } from "./stubs.mjs";
installStubs(); declareGlobals(loadGlobals());
globalThis.__host_pointer={touch:false};
globalThis.__host_spawn=()=>({count:0});
const { masonry } = await import("../aftershock-src/stone.js");
const src = masonry();
process.stdout.write(src);
