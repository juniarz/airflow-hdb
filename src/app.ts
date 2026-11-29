import raw from './plan/floorplan.json';
import { validateFloorplan } from './plan/schema';
import { setOpening, voxelize, type Grid } from './plan/voxelize';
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
import { createPanel, type SmokeMode } from './ui/panel';
import { defaultScenario, type Scenario } from './ui/scenario';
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

  // Scenario: wind, openings (fans arrive in Task 12). applyScenario diffs against the previous one.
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
  let scenario = defaultScenario(plan);
  applyScenario(scenario, null, true);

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
  });
  if (import.meta.env.DEV) {
    (window as unknown as { __app: unknown }).__app = {
      getScenario: () => scenario,
      applyScenario: (s: Scenario) => setScenario(s),
      isOpeningVisualOpen: (id: string) => visualOpen.get(id),
    };
    (window as unknown as { __debug: unknown }).__debug = {
      particleStats: () => particles.stats(),
      glyphCount: () => glyphs.count,
    };
  }

  // Click an opening in 3D to toggle it (a drag is an orbit, not a click).
  let down: { x: number; y: number } | null = null;
  canvas.addEventListener('pointerdown', (ev) => { down = { x: ev.clientX, y: ev.clientY }; });
  canvas.addEventListener('pointerup', (ev) => {
    const d = down;
    down = null;
    if (!d || ev.button !== 0 || Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 5) return;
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
  let statsBusy = false, lastStats = -Infinity;
  const refreshStats = async (): Promise<void> => {
    // both copies are queued synchronously, right behind the latest steps
    const [cellsData, sliceData] = await Promise.all([solver.readCells(gatherIdx), solver.readSlice(statsK)]);
    const flows = openingFlows(fluxSamples, cellsData.subarray(0, 4 * fluxIdx.length), units, g);
    const faceFlow = interfaceFlows(faceSamples, cellsData.subarray(4 * fluxIdx.length), units);
    const st = roomStats(plan, g, flows, sliceData, statsK, units, faceSamples, faceFlow);
    panel.setStats(st);
    labels.update(st);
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
