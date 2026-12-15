# Aftershock — local host bootstrap

Runs Spawn's *world* off Spawn. The repo is the game; the engine is what reads
`world.yml` and acts on each tool's exports. This is that engine's skeleton.

## The contract, as measured

```js
export const schema        = "bool" | { col: "u32" | "f32" | "float32x3" | … };
export const local         = true;              // simulated client-side
export const pointerEvents = "none";
export const vertexCount   = 4;
export const pipeline      = { topology: "triangle-strip" };
export const instances     = "slab_facets";     // draw another table's instances
export const attributes    = { capstanN: "float32x3", … };
export const buffers       = { capstanPose: Float32Array | sizeThunk };
export const textures      = { treeWind: { format: "rgba16float", size: [256, 448, 1] } };
export const passes        = [{ label, shader, target, ahead, count(), times, camera, ran }];
export const shader        = `…`;               // WGSL, often a concatenation of chunks
export function mesh(target, lod) { … }
export function step() { … }
```

One direct call reaches the host — `send.js` and `shapes.js` both use it:

```js
gpu.writeBuffer(table, offset, count, words);
```

`count()` on a pass is a thunk re-evaluated every frame, returning `0` to skip.
Shaders read `passes[0].ran`, so `ran` is writable state on the pass object.
`target` may be a single texture or an array of them.

## Run it

**Browser** (real DOM, real Workers, WebGPU when present):

```
cd <sandbox dir>
python -m http.server 8765
open http://localhost:8765/runtime/
```

**Node** (no GPU, no DOM — stubs stand in):

```
node runtime/verify.mjs
```

## Files

| file | role |
|---|---|
| `gpu.mjs` | tables, textures, `writeBuffer`, the `gpu` global, 8 formats / 10 attr types |
| `loader.mjs` | `world.yml` → tool modules → descriptors → allocation |
| `scheduler.mjs` | the pass graph: ahead-first ordering, thunk counts, MRT targets |
| `prelude.wgsl` | `vec2f/vec3f/vec4f` aliases the shaders assume |
| `main.js` + `index.html` | browser harness and report |
| `verify.mjs` + `stubs.mjs` | headless Node proof |

## What is still the engine's

1. **Shader composition and compilation** — chunks concatenate at import, so each
   tool's `shader` is finished source; it still needs a WGSL prelude, the game's
   helper types (`Storey`, `obSolar`, `nightfall`, …) and a pipeline cache.
2. **Drawing** — instanced draws from `schema` tables, LOD from `mesh(target, lod)`.
3. **Ping-pong targets** — `air.js` runs ~20 fluid passes over 3D textures
   (`driftAir`/`flowAir`/`eddyField`); those need read/write pairs.
4. **Workers** — `shapes.js` builds shape tables in `tables.js`; `display.js` loads
   a base64 **WASM** module and views its memory as typed arrays.
5. **Room transport** — `send.js` + `seat.js` lockstep. Skippable single-player.
