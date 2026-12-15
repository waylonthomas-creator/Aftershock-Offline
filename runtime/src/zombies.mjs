/**
 * zombies.mjs — Outbreak / Zombies Survival Mode bridge:
 * 3D skeletal zombie actors, first-person firearms, bullet tracers,
 * canine hounds, world-space station signs, [E] prompts, hitmarkers, & Game Over UI.
 */
import { compose } from "../render.mjs";
import { createPipeline, buildMeshBuffers } from "../draw.mjs";
import { wrapAt, wrapVec3 } from "./store.mjs";

export function createZombiesController({
  device, res, sceneFormat, depthFormat, prelude, resourcesSet,
  outbreakEnterMod, mapModuleBuffers, say, srcBase, s, camCtrl, el, nextSeed,
}) {
  const { camState } = camCtrl;
  let zombieActorsMod = null, zombieActorsPipe = null, zombieLoading = false;
  let zombieViewPipe = null, zombieViewMesh = null;
  let zombieTrailsMod = null, zombieTrailsPipe = null;
  let zombieArsenalMod = null;

  async function ensureZombiesPipeline() {
    if (zombieActorsPipe || zombieLoading) return;
    zombieLoading = true;
    try {
      outbreakEnterMod?.enterZombies?.();
      zombieArsenalMod = await import(srcBase + "outbreak/combat/arsenal.js").catch(() => null);
      const mod = await import(srcBase + "outbreak/actors.js");
      const c = compose({ name: "outbreak_actors", shader: mod.shader, attributes: mod.attributes }, prelude, resourcesSet);
      if (c) {
        const sm = device.createShaderModule({ code: c.source, label: "outbreak.actors" });
        const info = await sm.getCompilationInfo();
        const errs = info.messages.filter(m => m.type === "error");
        if (errs.length) {
          say("zombies actors wgsl err: " + errs.slice(0, 2).map(e => `L${e.lineNum}:${e.message}`).join(" | "));
        } else {
          zombieActorsPipe = createPipeline(device, { name: "outbreak_actors", pipeline: mod.pipeline, vertexAttrs: c.vertexAttrs }, sm, c.source, res, sceneFormat, depthFormat);
          mapModuleBuffers(mod, false);
          zombieActorsMod = mod;
          say(`zombies 3D actors ready (${mod.vertexCount} verts, 36 slots)`);
        }
      }
      try {
        const vmod = await import(srcBase + "outbreak/combat/view.js");
        const vc = compose({ name: "outbreak_view", shader: vmod.shader, attributes: vmod.attributes }, prelude, resourcesSet);
        if (vc) {
          const vsm = device.createShaderModule({ code: vc.source, label: "outbreak.view" });
          const vinfo = await vsm.getCompilationInfo();
          if (!vinfo.messages.some(m => m.type === "error")) {
            zombieViewPipe = createPipeline(device, { name: "outbreak_view", pipeline: vmod.pipeline, vertexAttrs: vc.vertexAttrs }, vsm, vc.source, res, sceneFormat, depthFormat);
            mapModuleBuffers(vmod, false);
            if (vmod.mesh && vc.vertexAttrs?.length) zombieViewMesh = buildMeshBuffers(device, vmod.mesh, vc.vertexAttrs);
            say(`zombies 3D firearms ready (${zombieViewMesh?.vertexCount || 0} verts)`);
          }
        }
      } catch (ve) { say("zombies view err: " + ve.message); }
      try {
        const tmod = await import(srcBase + "outbreak/combat/trails.js");
        const tc = compose({ name: "outbreak_trails", shader: tmod.shader, attributes: tmod.attributes }, prelude, resourcesSet);
        if (tc) {
          const tsm = device.createShaderModule({ code: tc.source, label: "outbreak.trails" });
          const tinfo = await tsm.getCompilationInfo();
          if (!tinfo.messages.some(m => m.type === "error")) {
            zombieTrailsPipe = createPipeline(device, { name: "outbreak_trails", pipeline: tmod.pipeline, vertexAttrs: tc.vertexAttrs }, tsm, tc.source, res, sceneFormat, depthFormat);
            mapModuleBuffers(tmod, false);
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
        seed: nextSeed(), tool: 0, x: 0, y: 0, z: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 1, mat: 0, alt: false,
        ...e,
      },
    });
  };

  function stepZombies({ dt, lensThing, renderVariantBar, safeStep }) {
    const zHudEl = el("zombieHud");
    const weaponDesc = el("weaponDesc");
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
        if (s.outbreak && Number.isFinite(lensThing.at.x) && !camState.fly) {
          camState.at[0] = lensThing.at.x;
          camState.at[1] = lensThing.at.y;
          camState.at[2] = lensThing.at.z;
        }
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
  }

  function emitZombiesDrawCalls(drawCalls) {
    if (!s.zombies) return;
    if (zombieActorsPipe && zombieActorsMod) {
      drawCalls.push({
        pipeline: zombieActorsPipe.pipeline,
        bindGroups: zombieActorsPipe.bindGroups,
        vertexCount: zombieActorsMod.vertexCount || 7588,
        instanceCount: 36,
      });
    }
    if (zombieTrailsPipe && zombieTrailsMod) {
      drawCalls.push({
        pipeline: zombieTrailsPipe.pipeline,
        bindGroups: zombieTrailsPipe.bindGroups,
        vertexCount: zombieTrailsMod.vertexCount || 60,
        instanceCount: zombieTrailsMod.instances || 80,
      });
    }
    if (zombieViewPipe && zombieViewMesh && zombieViewMesh.vertexCount > 0) {
      drawCalls.push({
        pipeline: zombieViewPipe.pipeline,
        bindGroups: zombieViewPipe.bindGroups,
        vertexBuffers: zombieViewMesh.vertexBuffers,
        vertexCount: zombieViewMesh.vertexCount,
        instanceCount: 1,
      });
    }
  }

  return {
    ensureZombiesPipeline,
    stepZombies,
    emitZombiesDrawCalls,
    getHurtIntensity() { return 0; },
  };
}
