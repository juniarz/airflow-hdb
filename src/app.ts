import raw from './plan/floorplan.json';
import { validateFloorplan } from './plan/schema';
import { voxelize, type Grid } from './plan/voxelize';
import { assignWindBoundaries, windVectorPlan } from './sim/boundaries';
import { LbmSolver } from './sim/lbm';
import { makeUnits, type Units } from './sim/units';
import { checkGpuSupport, chooseDx, parseDxOverride } from './gpu';
import { createScene } from './render/scene';
import { createSlice } from './render/slice';
import { GpuPacer, StepClock } from './loop';
import {
  APP_MARGIN, BENCH_STEPS, MAX_BATCHES_IN_FLIGHT, MAX_STEPS_PER_FRAME, SLICE_HEIGHT, SLICE_READ_MS, WIND_FROM_DEG, WIND_SPEED_MS,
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
  slice.setHeight(SLICE_HEIGHT);

  // Fixed SW monsoon until the UI (Task 10).
  const dir = windVectorPlan(WIND_FROM_DEG, plan.northAngleDeg);
  const changed = assignWindBoundaries(g, dir);
  const types = new Uint8Array(changed.length);
  for (let n = 0; n < changed.length; n++) types[n] = g.cellType[changed[n]];
  solver.setCellTypes(changed, types);
  const s = WIND_SPEED_MS / units.uScale;
  solver.setWind([s * dir[0], s * dir[1], 0]);

  $('status').hidden = true;
  $('dx').textContent = `${dx * 100} cm`;
  const cells = cellsOf(g);
  const speedFactor = 1;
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
      clock.advance(speedFactor, units.stepsPerSecond, frameDt);
      if (pacer.canSubmit()) {
        const steps = clock.take();
        if (steps > 0) {
          solver.step(steps);
          pacer.submitted(steps);
          device.queue.onSubmittedWorkDone().then(() => pacer.completed(steps), fail);
        }
      }

      const sample = pacer.sample(now, cells, units.dt);
      if (sample) {
        $('mlups').textContent = sample.mlups.toFixed(0);
        $('rtf').textContent = sample.realTime.toFixed(2);
        $('simt').textContent = (pacer.completedSteps * units.dt).toFixed(1);
      }

      // Slice readback: the copy is queued right behind this frame's steps; the result lands
      // in a later frame. Never more than one in flight.
      if (!reading && now - lastRead >= SLICE_READ_MS) {
        reading = true;
        lastRead = now;
        const k = slice.k;
        solver.readSlice(k)
          .then((data) => { if (slice.k === k) slice.update(data, units.uScale); })
          .catch(fail)
          .finally(() => { reading = false; });
      }

      view.render();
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
