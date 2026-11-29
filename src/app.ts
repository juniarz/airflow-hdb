import raw from './plan/floorplan.json';
import { validateFloorplan } from './plan/schema';
import { idx, setOpening, voxelize, type Grid } from './plan/voxelize';
import { Vector3 } from 'three/webgpu';
import { planToWorld } from './render/coords';
import { assignWindBoundaries, windVectorPlan } from './sim/boundaries';
import { LbmSolver } from './sim/lbm';
import {
  buildFluxSamples, buildInterfaceSamples, heightToK, interfaceFlows, interfaceIndices, openingFlows, roomStats, sampleIndices,
} from './sim/stats';
import { makeUnits, type Units } from './sim/units';
import { checkGpuSupport, chooseDx, parseDxOverride } from './gpu';
import { createScene } from './render/scene';
import { createSlice } from './render/slice';
import { GpuPacer, StepClock } from './loop';
import { createLabels } from './render/labels';
import { createParticles } from './render/particles';
import { createGlyphs } from './render/glyphs';
import { fanToGpu, makeFan, type FanKind } from './sim/fans';
import { canPlaceFan, canPlaceWindowFan, dirToYawTilt, newFanId, showToast, yawToDir } from './ui/fans';
import { createPanel, type SmokeMode } from './ui/panel';
import {
  buildHash, createSlots, decodeScenario, defaultScenario, parseHash, type Scenario, type SlotName,
} from './ui/scenario';
import './ui/panel.css';
import {
  APP_MARGIN, BENCH_STEPS, MAX_BATCHES_IN_FLIGHT, MAX_STEPS_PER_FRAME, SLICE_HEIGHT, SLICE_READ_MS, STATS_HEIGHT, STATS_READ_MS,
} from './config';

const $ = (id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`index.html is missing #${id}`);
  return el;
};

function showError(message: string): void {
  $('status').hidden = true;
  $('error-msg').textContent = message;
  $('error').hidden = false;
}

function status(text: string): Promise<void> {
  $('status').textContent = text;
  // let the browser paint the message before the next blocking step
  return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

const cellsOf = (g: Grid) => g.nx * g.ny * g.nz;

/** Real-time factor (simulated s per wall s) of BENCH_STEPS steps on `g`, timed with onSubmittedWorkDone. */
async function benchmark(device: GPUDevice, g: Grid, units: Units): Promise<number> {
  // No wind ramp, so step() submits in one go as it does in steady running.
  const solver = await LbmSolver.create(device, g, { units, windRampS: 0 });
  try {
    solver.step(10); // warm-up: pipeline compile and first-touch costs
    await device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    solver.step(BENCH_STEPS);
    await device.queue.onSubmittedWorkDone();
    const wallS = (performance.now() - t0) / 1000;
    return (BENCH_STEPS * units.dt) / wallS;
  } finally {
    solver.destroy();
  }
}

async function main(): Promise<void> {
  const plan = validateFloorplan(raw);
  const override = parseDxOverride(location.search);

  await status('Checking WebGPU…');
  const adapter = navigator.gpu ? await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }) : null;

  let dx: 0.1 | 0.125 = override ?? 0.1;
  let g = voxelize(plan, dx, APP_MARGIN);
  let check = checkGpuSupport(adapter, cellsOf(g));
  let fellBack = false;
  if (!check.ok && adapter && override === undefined) {
    // Too big at 10 cm: the 12.5 cm grid may still fit.
    const g125 = voxelize(plan, 0.125, APP_MARGIN);
    const c125 = checkGpuSupport(adapter, cellsOf(g125));
    if (c125.ok) { dx = 0.125; g = g125; check = c125; fellBack = true; }
  }
  if (!check.ok) throw new UserFacingError(check.reason);
  if (!adapter) throw new UserFacingError('WebGPU is not available in this browser.');

  const device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
    },
  });

  if (override === undefined && !fellBack) {
    await status('Measuring GPU speed…');
    const rt = await benchmark(device, g, makeUnits(dx));
    console.info(`benchmark at dx ${dx}: real-time factor ${rt.toFixed(2)}`);
    dx = chooseDx(rt);
    if (dx !== g.dx) {
      await status('Building the 12.5 cm grid…');
      g = voxelize(plan, dx, APP_MARGIN);
    }
  }

  const units = makeUnits(dx);
  const solver = await LbmSolver.create(device, g, { units });

  const canvas = $('view') as HTMLCanvasElement;
  const view = await createScene(canvas, plan, g, device);
  const slice = createSlice(view.scene, g);
  let sliceZ = SLICE_HEIGHT;
  slice.setHeight(sliceZ);
  const particles = createParticles(view, solver);
  const glyphs = createGlyphs(view.scene, g);
  let lastSlice: { data: Float32Array; z: number } | null = null;

  // Scenario: wind, openings, fans. applyScenario diffs against the previous one.
  let selectedFan: string | null = null;
  let appliedFans: Scenario['fans'] | null = null;
  const visualOpen = new Map<string, boolean>(plan.openings.map((o) => [o.id, o.initiallyOpen]));
  const applyScenario = (next: Scenario, prev: Scenario | null, forceWind = false): void => {
    plan.openings.forEach((op, o) => {
      const want = next.open[op.id] ?? op.initiallyOpen;
      if (visualOpen.get(op.id) === want) return;
      const { indices, types } = setOpening(g, plan, o, want);
      solver.setCellTypes(indices, types);
      view.setOpeningVisual(o, want);
      visualOpen.set(op.id, want);
    });
    if (next.fans !== appliedFans) {
      appliedFans = next.fans;
      solver.setFans(next.fans.map((f) => fanToGpu(f, g)));
      if (selectedFan !== null && !next.fans.some((f) => f.id === selectedFan)) selectedFan = null;
      view.setFans(next.fans, selectedFan);
    }
    const dirChanged = !prev || prev.windFromDeg !== next.windFromDeg;
    const dir = windVectorPlan(next.windFromDeg, plan.northAngleDeg);
    if (dirChanged) {
      const changed = assignWindBoundaries(g, dir);
      const types = new Uint8Array(changed.length);
      for (let n = 0; n < changed.length; n++) types[n] = g.cellType[changed[n]];
      if (changed.length) solver.setCellTypes(changed, types);
    }
    if (forceWind || dirChanged || !prev || prev.windSpeed !== next.windSpeed) {
      const s = next.windSpeed / units.uScale;
      solver.setWind([s * dir[0], s * dir[1], 0]);
    }
  };
  // URL state: `#s=<current>&a=<slot A>&b=<slot B>`, decoded on top of the defaults.
  const urlState = parseHash(location.hash);
  let scenario = urlState.s ? decodeScenario(urlState.s, plan) : defaultScenario(plan);
  applyScenario(scenario, null, true);
  const slots = createSlots();
  for (const [name, enc] of [['A', urlState.a], ['B', urlState.b]] as const) {
    if (enc) slots.save(name, decodeScenario(enc, plan));
  }
  // Slot last loaded or saved; Swap loads the other one. After a reload there is none, so Swap loads A.
  let lastSlot: SlotName | null = null;
  let hashTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleHash = (): void => {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => history.replaceState(null, '', buildHash(scenario, slots.load('A'), slots.load('B'))), 300);
  };

  // Smoke: re-seeded when the mode changes, and when the seeding opening opens or closes.
  const smoke = { mode: 'off' as SmokeMode, opening: -1, seededOpen: false };
  const applySmoke = (): void => {
    particles.setVisible(smoke.mode !== 'off');
    let note = '';
    if (smoke.mode === 'everywhere') particles.seedEverywhere();
    else if (smoke.mode === 'opening') {
      const op = plan.openings[smoke.opening];
      smoke.seededOpen = op !== undefined && particles.seedFromOpening(smoke.opening);
      if (!op) particles.seedEverywhere();
      if (!smoke.seededOpen) note = `${op ? op.id : 'No opening'} is closed: smoke from everywhere.`;
    }
    panel.setSmokeNote(note);
  };

  const sim = { playing: true, speed: 1 };
  let simBase = 0; // completed steps at the last reset
  let inFlightSteps = 0;
  const labels = createLabels($('labels'), plan, view.camera);
  const setScenario = (next: Scenario): void => {
    applyScenario(next, scenario);
    scenario = next;
    panel.sync(next);
    scheduleHash();
    if (smoke.mode === 'opening') {
      const op = plan.openings[smoke.opening];
      if (op && (next.open[op.id] ?? op.initiallyOpen) !== smoke.seededOpen) applySmoke();
    }
  };
  const panel = createPanel($('panel'), plan, scenario, SLICE_HEIGHT, {
    onScenario: setScenario,
    onSliceHeight: (z) => { sliceZ = z; slice.setHeight(z); },
    onPlay: (p) => { sim.playing = p; },
    onSimSpeed: (f) => { sim.speed = f; },
    onReset: () => {
      solver.reset();
      simBase = pacer.completedSteps + inFlightSteps;
      applyScenario(scenario, null, true);
      if (smoke.mode !== 'off') applySmoke(); // particles from the old flow would otherwise linger
      devHistory.length = 0; // __app.averaged() must not mix pre-reset samples in
    },
    onSmoke: (mode, opening) => {
      smoke.mode = mode;
      smoke.opening = opening;
      applySmoke();
    },
    onArrows: (on) => {
      glyphs.setVisible(on);
      if (on && lastSlice) glyphs.update(lastSlice.data, lastSlice.z, units.uScale);
    },
    onPlaceMode: (kind) => setPlacing(kind),
    onAddWindowFan: (openingId) => {
      const r = canPlaceWindowFan(openingId, plan, scenario.open, scenario.fans);
      if (!r.ok) { showToast(r.reason); return; }
      const fan = { ...makeFan('window', [0, 0], plan, openingId), id: newFanId(scenario.fans) };
      setScenario({ ...scenario, fans: [...scenario.fans, fan] });
      selectFan(fan.id);
    },
    onSelectFan: (id) => selectFan(id),
    onSaveSlot: (slot) => {
      slots.save(slot, scenario);
      lastSlot = slot;
      panel.setSlots({ A: slots.load('A') !== null, B: slots.load('B') !== null });
      scheduleHash();
    },
    onLoadSlot: (slot) => loadSlot(slot),
    onSwapSlots: () => loadSlot(slots.swap(lastSlot ?? 'B')),
  });
  panel.setSlots({ A: slots.load('A') !== null, B: slots.load('B') !== null });
  const loadSlot = (slot: SlotName): void => {
    const s = slots.load(slot);
    if (!s) return;
    lastSlot = slot;
    setScenario(s); // a fresh object with a fresh fans array: openings, wind boundaries and fans all re-diff
  };
  const selectFan = (id: string | null): void => {
    selectedFan = id;
    panel.setSelectedFan(id);
    view.setFans(scenario.fans, id);
  };
  let placing: Exclude<FanKind, 'window'> | null = null;
  const setPlacing = (kind: Exclude<FanKind, 'window'> | null): void => {
    placing = kind;
    panel.setPlacing(kind);
    canvas.style.cursor = kind ? 'crosshair' : '';
  };
  window.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && placing) setPlacing(null); });
  if (import.meta.env.DEV) {
    (window as unknown as { __app: unknown }).__app = {
      getScenario: () => scenario,
      applyScenario: (s: Scenario) => setScenario(s),
      setView: (v: 'top' | 'isoNE' | 'isoSW' | 'front') => view.setView(v),
      /** Mean over the last `windowS` simulated seconds of exterior-opening flows (m3/s, + = into the flat) and room stats. */
      averaged: (windowS: number) => {
        if (devHistory.length === 0) return null;
        const tEnd = devHistory[devHistory.length - 1].t;
        const h = devHistory.filter((e) => e.t >= tEnd - windowS);
        const flows: Record<string, number> = {};
        for (const id of Object.keys(h[0].flows)) flows[id] = h.reduce((a, e) => a + e.flows[id], 0) / h.length;
        const rooms = h[0].rooms.map((r, i) => ({
          roomId: r.roomId,
          meanSpeed: h.reduce((a, e) => a + e.rooms[i].meanSpeed, 0) / h.length,
          ach: h.reduce((a, e) => a + e.rooms[i].ach, 0) / h.length,
        }));
        return { tEnd, samples: h.length, flows, rooms };
      },
      isOpeningVisualOpen: (id: string) => visualOpen.get(id),
      /** Client (CSS px) coordinates of a plan point (x, y, height), for driving real clicks. */
      planToClient: (x: number, y: number, z = 0) => {
        const r = canvas.getBoundingClientRect();
        const v = new Vector3(...planToWorld([x, y, z])).project(view.camera);
        return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height };
      },
      /** Speed (m/s) in the cell containing plan point (x, y, height). */
      speedAt: async (x: number, y: number, z: number) => {
        const i = Math.floor((x + g.margin) / g.dx), j = Math.floor((y + g.margin) / g.dx), k = Math.floor(z / g.dx) + 1;
        const c = await solver.readCells(new Uint32Array([idx(g, i, j, k)]));
        return Math.hypot(c[0], c[1], c[2]) * units.uScale;
      },
    };
    (window as unknown as { __debug: unknown }).__debug = {
      particleStats: () => particles.stats(),
      glyphCount: () => glyphs.count,
    };
  }

  // Pointer handling on the canvas: aim-drag a standing fan's arrow tip, place a fan, or toggle an opening.
  // A drag past 5 px is an orbit, not a click. The aim drag disables OrbitControls and re-enables it on release.
  let down: { x: number; y: number } | null = null;
  let aiming: string | null = null;
  const aimTo = (ev: PointerEvent): void => {
    const fan = scenario.fans.find((f) => f.id === aiming);
    const at = view.pickFloor(ev);
    if (!fan || !at) return;
    const yaw = (Math.atan2(at[1] - fan.pos[1], at[0] - fan.pos[0]) * 180) / Math.PI;
    setScenario({ ...scenario, fans: scenario.fans.map((f) => (f.id === fan.id ? { ...f, dir: yawToDir(yaw, dirToYawTilt(f.dir).tilt) } : f)) });
  };
  // Capture on the parent so this runs before OrbitControls' own pointerdown on the canvas.
  canvas.parentElement?.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || placing) return;
    const id = view.pickFanTip(ev);
    if (id === null) return;
    aiming = id;
    view.controls.enabled = false;
    ev.stopPropagation();
    selectFan(id);
  }, true);
  window.addEventListener('pointermove', (ev) => { if (aiming) aimTo(ev); });
  const endAim = (): void => {
    if (!aiming) return;
    aiming = null;
    view.controls.enabled = true;
  };
  window.addEventListener('pointerup', endAim);
  window.addEventListener('pointercancel', endAim);
  canvas.addEventListener('pointerdown', (ev) => { down = { x: ev.clientX, y: ev.clientY }; });
  canvas.addEventListener('pointerup', (ev) => {
    const d = down;
    down = null;
    if (!d || ev.button !== 0 || Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 5) return;
    if (placing) {
      const at = view.pickFloor(ev);
      if (!at) return;
      const r = canPlaceFan(placing, at, plan, g, scenario.fans.length);
      if (!r.ok) { showToast(r.reason); return; }
      const fan = { ...makeFan(placing, at, plan), id: newFanId(scenario.fans) };
      setPlacing(null);
      setScenario({ ...scenario, fans: [...scenario.fans, fan] });
      selectFan(fan.id);
      return;
    }
    const o = view.pickOpening(ev);
    if (o === null) return;
    const id = plan.openings[o].id;
    setScenario({ ...scenario, open: { ...scenario.open, [id]: !(scenario.open[id] ?? plan.openings[o].initiallyOpen) } });
  });

  // Room stats: opening and interface samples gathered in one read, plus the 1.1 m slice, every STATS_READ_MS.
  const fluxSamples = buildFluxSamples(plan, g);
  const faceSamples = buildInterfaceSamples(plan, g);
  const fluxIdx = sampleIndices(fluxSamples), faceIdx = interfaceIndices(faceSamples);
  const gatherIdx = new Uint32Array(fluxIdx.length + faceIdx.length);
  gatherIdx.set(fluxIdx, 0);
  gatherIdx.set(faceIdx, fluxIdx.length);
  const statsK = heightToK(g, STATS_HEIGHT);
  const devHistory: { t: number; flows: Record<string, number>; rooms: ReturnType<typeof roomStats> }[] = [];
  let statsBusy = false, lastStats = -Infinity;
  const refreshStats = async (): Promise<void> => {
    // both copies are queued synchronously, right behind the latest steps
    const [cellsData, sliceData] = await Promise.all([solver.readCells(gatherIdx), solver.readSlice(statsK)]);
    const flows = openingFlows(fluxSamples, cellsData.subarray(0, 4 * fluxIdx.length), units, g);
    const faceFlow = interfaceFlows(faceSamples, cellsData.subarray(4 * fluxIdx.length), units);
    const st = roomStats(plan, g, flows, sliceData, statsK, units, faceSamples, faceFlow);
    panel.setStats(st);
    labels.update(st);
    if (import.meta.env.DEV) {
      // dev hook history: flows by opening id, positive = INTO the flat for exterior openings
      const byId: Record<string, number> = {};
      plan.openings.forEach((op, n) => { byId[op.id] = op.rooms[1] === 'outside' ? -flows[n] : flows[n]; });
      devHistory.push({ t: Math.max(0, pacer.completedSteps - simBase) * units.dt, flows: byId, rooms: st });
      if (devHistory.length > 400) devHistory.shift();
    }
  };

  $('status').hidden = true;
  $('dx').textContent = `${dx * 100} cm`;
  const cells = cellsOf(g);
  const clock = new StepClock(MAX_STEPS_PER_FRAME);

  const pacer = new GpuPacer(MAX_BATCHES_IN_FLIGHT);

  let last = performance.now();
  let lastRead = -Infinity, reading = false;
  let failed = false;
  const fail = (e: unknown) => {
    if (failed) return;
    failed = true;
    view.renderer.setAnimationLoop(null);
    showError(`The simulation stopped: ${e instanceof Error ? e.message : String(e)}`);
    console.error(e);
  };
  device.lost.then((info) => {
    if (info.reason !== 'destroyed') fail(new Error(`the GPU device was lost (${info.message || 'no reason given'}). Reload the page to restart.`));
  });

  view.renderer.setAnimationLoop(() => {
    try {
      const now = performance.now();
      const frameDt = Math.min(0.25, (now - last) / 1000);
      last = now;
      // Submit only while fewer than MAX_BATCHES_IN_FLIGHT batches are outstanding. A blocked frame
      // still adds its time to the clock, whose budget is capped at one batch (64 steps), so the
      // next batch catches up within that cap and a slow GPU shows real time < 1, not a backlog.
      if (sim.playing) clock.advance(sim.speed, units.stepsPerSecond, frameDt);
      if (sim.playing && pacer.canSubmit()) {
        const steps = clock.take();
        if (steps > 0) {
          solver.step(steps);
          particles.advance(steps);
          pacer.submitted(steps);
          inFlightSteps += steps;
          device.queue.onSubmittedWorkDone().then(() => { pacer.completed(steps); inFlightSteps -= steps; }, fail);
        }
      }

      const sample = pacer.sample(now, cells, units.dt);
      if (sample) {
        $('mlups').textContent = sample.mlups.toFixed(0);
        $('rtf').textContent = sample.realTime.toFixed(2);
      }
      $('simt').textContent = (Math.max(0, pacer.completedSteps - simBase) * units.dt).toFixed(1);

      if (!statsBusy && now - lastStats >= STATS_READ_MS) {
        statsBusy = true;
        lastStats = now;
        refreshStats().catch(fail).finally(() => { statsBusy = false; });
      }

      // Slice readback: the copy is queued right behind this frame's steps; the result lands
      // in a later frame. Never more than one in flight.
      if (!reading && now - lastRead >= SLICE_READ_MS) {
        reading = true;
        lastRead = now;
        const k = slice.k, z = sliceZ;
        solver.readSlice(k)
          .then((data) => {
            if (slice.k !== k) return;
            slice.update(data, units.uScale);
            lastSlice = { data, z };
            glyphs.update(data, z, units.uScale);
          })
          .catch(fail)
          .finally(() => { reading = false; });
      }

      view.render();
      labels.frame();
    } catch (e) {
      fail(e);
    }
  });
}

class UserFacingError extends Error {}

main().catch((e: unknown) => {
  if (e instanceof UserFacingError) { showError(e.message); return; }
  console.error(e);
  showError(`Start-up failed: ${e instanceof Error ? e.message : String(e)}`);
});
