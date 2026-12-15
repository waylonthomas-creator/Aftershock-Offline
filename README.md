# Aftershock Offline

A fully offline WebGPU build of **Aftershock**, featuring all 6 maps, 13 demolition/build tools + 6 launcher variants, flyable Rescue 41 helicopter, drivable vehicles & live traffic, HD `.glb` PBR car models, HDR bloom post-processing, `512x512` mipmapped procedural PBR, and full **Zombies / Outbreak** survival mode.

> **Architecture & Technical Deep-Dive:** See [HOW_IT_WORKS.md](./HOW_IT_WORKS.md) for a complete explanation of how `aftershock-src/` and `runtime/` work together.

---

## Folder Structure

- **[`aftershock-src/`](./aftershock-src/)** — **Standalone Aftershock source code** (simulation workers, procedural maps, physics, WGSL shaders, audio, and Zombies mode), kept separate from the offline WebGPU harness.
- **[`runtime/`](./runtime/)** — Custom offline WebGPU runtime, WGSL shader composer, `.glb` PBR car renderer, modular subsystems (`runtime/src/`), automated Node test suite (`runtime/test.mjs`), and local HTTP server (`runtime/server.mjs`).

---

## Quick Start

1. Double-click **[`Play Aftershock.bat`](./Play%20Aftershock.bat)** (or run `node runtime/server.mjs`, or `node runtime/server.mjs --lan` for Tailscale/LAN play).
2. Open **http://127.0.0.1:8735/runtime/index.html** in Chrome or Edge (WebGPU enabled).
   - Jump straight into Zombies mode on Meridian: `http://127.0.0.1:8735/runtime/index.html?map=2&zombies=1`
   - Load Miami directly: `http://127.0.0.1:8735/runtime/index.html?map=102`

3. Run the automated Node regression test suite:
   ```powershell
   node runtime/test.mjs
   ```

---

## Controls

| Key / Input | Action |
|---|---|
| `WASD` + Mouse | Move & Look (click canvas for FPS pointer lock) |
| `LMB` / `RMB` | Fire active tool / Secondary action (detonate C4, erase block, grab, portal) |
| `1–9`, `Z`, `0`, `P`, `G`, `K` | Select tools (Rocket, Cutter, Torch, Vortex, C4, Build, Orbital, Sledge, Cannon, Sling, Winch, Portals, Gravity, Demo) |
| `Tab` | Cycle Rocket variants (`Rocket`, `Meteor`, `Faultline`, `Deep Bore`, `Ray Gun`, `Nuke`) or Build materials |
| `F` / `N` / `R` / `T` | Toggle Fly/Walk, Day/Night, Storm/Clear, Slow-Mo (`0.25x`) |
| `H` / `B` / `J` / `Y` | Helicopter (Meridian), Bulldozer/Car, Jet/Pool, Dock Crane Wrecking Ball |
| `U` or `Middle-Click` | Grapple Hook |
| `M` / `V` / `X` | Cycle Landmarks / Structural Load X-Ray / Reset Map |
| Drag & Drop `.glb` | Replace traffic with any custom uncompressed `.glb` car model |

---

## Version History

- **`v1.0.0`** (tag `v1.0.0`, branch `v1`) — Initial working offline Aftershock WebGPU build.
- **`v2.0.0`** (tag `v2.0.0`) — Modular `runtime/src/` split, `runtime/test.mjs`, clean voxel-car suppression under HD GLB cars, GLB shadows & dynamic headlights/brake lights, `rgba16float` HDR bloom & hurt-wash post-processing, `512x512x8` mipmapped anisotropic PBR, Meridian skyline & distance haze, and Zombies hounds/3D signs/`[E]` prompts/hitmarkers/Overrun UI.
- **`v3.0.0`** (tag `v3.0.0`) — Clean single-row top HUD + `Actions ▾` dropdown, `ESC` Pause/Settings/Controls/Records modal (`localStorage` persistence for FOV, mouse sensitivity, Invert Y, shadows, bloom, HD cars, audio, hint), live heading-up circular **Zombies Radar**, safe `#worldSigns` viewport clamping, and **Per-Map Zombies High-Score Leaderboard**.
- **`v4.0.0`** (tag `v4.0.0`) — Amortized `256×256×6` real-time street cubemap reflections (`silverFace`) on glass/metal/HD GLB cars, unified 24-light dynamic lighting engine (`dynLights`: explosion/fire flashes, car headlight spotlights & taillights, Zombies muzzle flash, and player Flashlight `[L]`), Storm rain-wet reflective asphalt puddles, upgraded ocean water with foam crests & cubemap reflections, live Settings toggles (`Reflections`, `Dynamic Lights`), and responsive narrow-window HUD polish.
- **`v5.0.0`** (tag `v5.0.0`, branch `main`) — **Dead Air Story / Heist Campaign** (`runtime/src/story.mjs`: all 96 missions across Acts 1–7 + Side Jobs + Daily Challenge, 3D objective beacons, timers/stars), **HD GLB Car Garage** (`runtime/src/garage.mjs`: IndexedDB custom `.glb` persistence, slot assignments, real-time scale/yaw/paint tuning) + **Sweet Hollow (`101`) native traffic**, **Xbox/PlayStation Gamepad support** (`runtime/src/gamepad.mjs`), **`--lan` Tailscale hosting** (`runtime/server.mjs`), and **1-click [`Play Aftershock.bat`](./Play%20Aftershock.bat)** launcher.
