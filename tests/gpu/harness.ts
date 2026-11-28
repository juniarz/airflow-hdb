import raw from '../../src/plan/floorplan.json';
import { validateFloorplan, type Floorplan } from '../../src/plan/schema';
import { CellType, idx, setOpening, voxelize, type Grid } from '../../src/plan/voxelize';
import { assignWindBoundaries, windVectorPlan } from '../../src/sim/boundaries';
import { LbmSolver, type SolverParams } from '../../src/sim/lbm';
import { buildFluxSamples, buildInterfaceSamples, heightToK, interfaceFlows, interfaceIndices, openingFlows, roomStats, sampleIndices } from '../../src/sim/stats';
import { makeUnits, type Units } from '../../src/sim/units';

declare global {
  interface Window {
    gpuTests: Record<string, (opts?: any) => Promise<object>>;
    gpuReady: boolean;
  }
}

let devicePromise: Promise<GPUDevice> | undefined;

function getDevice(): Promise<GPUDevice> {
  devicePromise ??= (async () => {
    if (!navigator.gpu) throw new Error('navigator.gpu missing (WebGPU not exposed)');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('requestAdapter returned null');
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
      },
    });
    device.addEventListener('uncapturederror', (e) => console.error('WebGPU error:', (e as GPUUncapturedErrorEvent).error.message));
    return device;
  })();
  return devicePromise;
}

/**
 * Step in chunks so no single submit runs long enough to trip a GPU watchdog,
 * waiting for the queue every `awaitEvery` chunks (and at the end).
 */
async function run(device: GPUDevice, solver: LbmSolver, steps: number, chunk = 250, awaitEvery = 4) {
  let chunks = 0;
  for (let done = 0; done < steps; done += chunk) {
    solver.step(Math.min(chunk, steps - done));
    if (++chunks % awaitEvery === 0) await device.queue.onSubmittedWorkDone();
  }
  await device.queue.onSubmittedWorkDone();
}

/** Solver overrides for diagnostic sweeps (set via gpuTests.configure); empty in the spec. */
let overrides: Partial<SolverParams> = {};

interface FlatSim {
  device: GPUDevice;
  plan: Floorplan;
  grid: Grid;
  units: Units;
  solver: LbmSolver;
}

/** Real flat at 10 cm with Smagorinsky on; wind boundaries assigned for `fromDeg` and wind set to `speed` m/s. */
async function flatSim(speed: number, fromDeg: number, allOpen = false): Promise<FlatSim> {
  const device = await getDevice();
  const plan = validateFloorplan(raw);
  const grid = voxelize(plan, 0.1);
  const units = makeUnits(0.1);
  const solver = await LbmSolver.create(device, grid, { units, ...overrides });
  if (allOpen) {
    plan.openings.forEach((op, o) => {
      if (op.initiallyOpen) return;
      const { indices, types } = setOpening(grid, plan, o, true);
      solver.setCellTypes(indices, types);
    });
  }
  applyWind(solver, plan, units, speed, fromDeg);
  return { device, plan, grid, units, solver };
}

/** assignWindBoundaries + setCellTypes + setWind for a wind of `speed` m/s from compass bearing `fromDeg`. */
function applyWind(solver: LbmSolver, plan: Floorplan, units: Units, speed: number, fromDeg: number): number {
  const dir = windVectorPlan(fromDeg, plan.northAngleDeg);
  const changed = assignWindBoundaries(solver.grid, dir);
  const types = new Uint8Array(changed.length);
  for (let n = 0; n < changed.length; n++) types[n] = solver.grid.cellType[changed[n]];
  solver.setCellTypes(changed, types);
  const s = speed / units.uScale;
  solver.setWind([s * dir[0], s * dir[1], 0]);
  return changed.length;
}

/** Non-finite count over non-SOLID cells; max |u| (lattice) and sum rho over FLUID cells. */
function scan(grid: Grid, field: Float32Array) {
  let nonFinite = 0, maxU = 0, mass = 0;
  for (let c = 0; c < grid.cellType.length; c++) {
    const t = grid.cellType[c];
    if (t === CellType.SOLID) continue;
    const s = Math.hypot(field[4 * c], field[4 * c + 1], field[4 * c + 2]);
    const rho = field[4 * c + 3];
    if (!Number.isFinite(s) || !Number.isFinite(rho)) { nonFinite++; continue; }
    if (t === CellType.FLUID) {
      maxU = Math.max(maxU, s);
      mass += rho;
    }
  }
  return { nonFinite, maxU: nonFinite ? Infinity : maxU, mass };
}

function emptyGrid(nx: number, ny: number, nz: number): Grid {
  const n = nx * ny * nz;
  return {
    nx, ny, nz, dx: 0.1, margin: 0,
    cellType: new Uint8Array(n), roomId: new Uint8Array(n),
    openingId: new Uint16Array(n), structural: new Uint8Array(n),
  };
}

window.gpuTests = {
  async adapter() {
    const device = await getDevice();
    return {
      ok: true,
      maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
      maxBufferSize: device.limits.maxBufferSize,
    };
  },

  async rest(opts: { boundaries?: boolean } = {}) {
    const device = await getDevice();
    const plan = validateFloorplan(raw);
    const grid = voxelize(plan, 0.1);
    const units = makeUnits(0.1);
    const solver = await LbmSolver.create(device, grid, { units });
    let changedCells = 0;
    if (opts.boundaries) changedCells = applyWind(solver, plan, units, 0, 225);
    const fluidMass = (field: Float32Array) => {
      let m = 0;
      for (let c = 0; c < grid.cellType.length; c++) if (grid.cellType[c] === CellType.FLUID) m += field[4 * c + 3];
      return m;
    };
    const m0 = fluidMass(await solver.readField());
    await run(device, solver, 1000);
    const field = await solver.readField();
    let maxSpeed = 0, nonFinite = 0;
    for (let c = 0; c < grid.cellType.length; c++) {
      if (grid.cellType[c] === CellType.SOLID) continue;
      const ux = field[4 * c], uy = field[4 * c + 1], uz = field[4 * c + 2];
      const s = Math.hypot(ux, uy, uz);
      if (!Number.isFinite(s) || !Number.isFinite(field[4 * c + 3])) nonFinite++;
      else maxSpeed = Math.max(maxSpeed, s);
    }
    const m1 = fluidMass(field);
    return {
      nx: grid.nx, ny: grid.ny, nz: grid.nz, t: solver.t, changedCells,
      maxSpeed: nonFinite ? Infinity : maxSpeed,
      massDrift: Math.abs(m1 - m0) / m0,
      nonFinite,
    };
  },

  async poiseuille() {
    const device = await getDevice();
    const nx = 4, ny = 4, nz = 34;
    const grid = emptyGrid(nx, ny, nz);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      grid.cellType[idx(grid, i, j, 0)] = CellType.SOLID;
      grid.cellType[idx(grid, i, j, nz - 1)] = CellType.SOLID;
    }
    const tau0 = 0.8, Fx = 1e-6, steps = 20000;
    const solver = await LbmSolver.create(device, grid, {
      units: makeUnits(0.1), tau0, cs: 0, wrap: true, bodyForce: [Fx, 0, 0],
    });
    await run(device, solver, steps, 1000);
    const field = await solver.readField();
    const nu = (tau0 - 0.5) / 3;
    const analytic = (z: number) => (Fx / (2 * nu)) * (z - 0.5) * (nz - 1.5 - z);
    const uMax = analytic((nz - 1) / 2);
    let maxRelError = 0;
    const profile: number[] = [];
    for (let k = 1; k < nz - 1; k++) {
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const ux = field[4 * idx(grid, i, j, k)];
        const e = Math.abs(ux - analytic(k)) / uMax;
        maxRelError = Number.isFinite(e) ? Math.max(maxRelError, e) : Infinity;
      }
      profile.push(field[4 * idx(grid, 0, 0, k)]);
    }
    return { t: solver.t, uMax, uCentre: field[4 * idx(grid, 0, 0, 16)], maxRelError, profile };
  },

  async configure(o: Partial<SolverParams> = {}) {
    overrides = o;
    return { overrides };
  },

  /** Diagnostic: mean rho over FLUID cells every `every` steps (pressure ringing). */
  async densityTrace(opts: { speed: number; fromDeg: number; steps: number; every: number }) {
    const { device, grid, solver } = await flatSim(opts.speed, opts.fromDeg);
    const trace: number[] = [];
    for (let t = 0; t < opts.steps; t += opts.every) {
      await run(device, solver, opts.every);
      const f = await solver.readField();
      let m = 0, n = 0;
      for (let c = 0; c < grid.cellType.length; c++) if (grid.cellType[c] === CellType.FLUID) { m += f[4 * c + 3]; n++; }
      trace.push(m / n);
    }
    return { trace };
  },

  /** Open an initially closed opening on a rested grid; rho of its now-FLUID cells right after reinit. */
  async firstOpen(opts: { opening: string }) {
    const device = await getDevice();
    const plan = validateFloorplan(raw);
    const grid = voxelize(plan, 0.1);
    const solver = await LbmSolver.create(device, grid, { units: makeUnits(0.1) });
    await run(device, solver, 10);
    const o = plan.openings.findIndex((x) => x.id === opts.opening);
    if (o < 0) throw new Error(`no opening ${opts.opening}`);
    const { indices, types } = setOpening(grid, plan, o, true);
    solver.setCellTypes(indices, types);
    const fluid = indices.filter((_, n) => types[n] === CellType.FLUID);
    const f = await solver.readCells(fluid);
    let maxRhoError = 0, rhoMin = Infinity;
    for (let n = 0; n < fluid.length; n++) {
      const rho = f[4 * n + 3];
      rhoMin = Math.min(rhoMin, rho);
      maxRhoError = Number.isFinite(rho) ? Math.max(maxRhoError, Math.abs(rho - 1)) : Infinity;
    }
    return { cells: fluid.length, maxRhoError, rhoMin };
  },

  async stability(opts: { speed: number; fromDeg: number; steps: number }) {
    const { device, grid, units, solver } = await flatSim(opts.speed, opts.fromDeg, true);
    await device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    await run(device, solver, opts.steps);
    const elapsedMs = performance.now() - t0;
    const r = scan(grid, await solver.readField());
    const simulatedS = opts.steps * units.dt;
    return {
      t: solver.t, nonFinite: r.nonFinite, maxSpeedMs: r.maxU * units.uScale,
      elapsedMs, simulatedS, realTimeFactor: simulatedS / (elapsedMs / 1000),
      mlups: (grid.cellType.length * opts.steps) / (elapsedMs * 1000),
    };
  },

  async indoorWind(opts: { speed: number; fromDeg: number; seconds: number; room: string; k: number }) {
    const { device, plan, grid, units, solver } = await flatSim(opts.speed, opts.fromDeg);
    const steps = Math.round(opts.seconds * units.stepsPerSecond);
    await run(device, solver, steps);
    const r = scan(grid, await solver.readField());
    const roomTag = plan.rooms.findIndex((x) => x.id === opts.room) + 1;
    if (roomTag === 0) throw new Error(`no room ${opts.room}`);
    const slice = await solver.readSlice(opts.k);
    const plane = grid.nx * grid.ny;
    let sum = 0, count = 0;
    for (let c = 0; c < plane; c++) {
      const g = c + opts.k * plane;
      if (grid.roomId[g] !== roomTag || grid.cellType[g] !== CellType.FLUID) continue;
      sum += Math.hypot(slice[4 * c], slice[4 * c + 1], slice[4 * c + 2]);
      count++;
    }
    return { t: solver.t, cells: count, meanSpeedMs: (sum / count) * units.uScale, nonFinite: r.nonFinite, maxSpeedMs: r.maxU * units.uScale };
  },

  async toggleStorm(opts: { speed: number; fromDeg: number; toggles: number; steps: number; control?: boolean; spinup?: number }) {
    // control: same run without toggling; spinup: steps of wind before the storm starts (diagnostics).
    const { device, plan, grid, units, solver } = await flatSim(opts.speed, opts.fromDeg);
    if (opts.spinup) await run(device, solver, opts.spinup);
    const m0 = scan(grid, await solver.readField()).mass;
    const open = plan.openings.map((o) => o.initiallyOpen);
    const per = Math.round(opts.steps / opts.toggles);
    let changedCells = 0; // cells setOpening reported (includes casement cells that stay SOLID)
    for (let r = 0; r < opts.toggles; r++) {
      for (let o = 0; o < open.length && !opts.control; o++) {
        open[o] = !open[o];
        const { indices, types } = setOpening(grid, plan, o, open[o]);
        solver.setCellTypes(indices, types);
        changedCells += indices.length;
      }
      await run(device, solver, per);
    }
    const r = scan(grid, await solver.readField());
    return {
      t: solver.t, changedCells, nonFinite: r.nonFinite,
      massDrift: Math.abs(r.mass - m0) / m0, maxSpeedMs: r.maxU * units.uScale,
    };
  },

  /**
   * Flux balance: spin up `spinup` s, then average opening flows over `average` s (sampled every 100 steps).
   * ratio = |net into flat| / total inflow over the openings that touch 'outside'.
   */
  async fluxBalance(opts: { speed: number; fromDeg: number; spinup: number; average: number; k?: number }) {
    const { device, plan, grid, units, solver } = await flatSim(opts.speed, opts.fromDeg, true);
    await run(device, solver, Math.round(opts.spinup * units.stepsPerSecond));
    const samples = buildFluxSamples(plan, grid);
    const indices = sampleIndices(samples);
    const sampleEvery = 100;
    const n = Math.max(1, Math.round((opts.average * units.stepsPerSecond) / sampleEvery));
    const mean = new Float64Array(samples.length);
    const inflowSeries: number[] = [];
    for (let s = 0; s < n; s++) {
      await run(device, solver, sampleEvery);
      const flows = openingFlows(samples, await solver.readCells(indices), units, grid);
      flows.forEach((f, o) => { mean[o] += f / n; });
      let inflow = 0;
      plan.openings.forEach((op, o) => {
        const out0 = op.rooms[0] === 'outside', out1 = op.rooms[1] === 'outside';
        if (out0 === out1) return;
        inflow += Math.max(0, out0 ? flows[o] : -flows[o]);
      });
      inflowSeries.push(inflow);
    }
    let net = 0, inflow = 0;
    const perOpening: Record<string, number> = {};
    plan.openings.forEach((op, o) => {
      perOpening[op.id] = mean[o];
      const out0 = op.rooms[0] === 'outside', out1 = op.rooms[1] === 'outside';
      if (out0 === out1) return;
      const into = out0 ? mean[o] : -mean[o];
      net += into;
      inflow += Math.max(0, into);
    });
    const k = opts.k ?? heightToK(grid, 1.1);
    // interface faces are internal: one end-of-window snapshot, kept out of the flux-balance ratio
    const faces = buildInterfaceSamples(plan, grid);
    const faceFlows = interfaceFlows(faces, await solver.readCells(interfaceIndices(faces)), units);
    const rooms = roomStats(plan, grid, mean, await solver.readSlice(k), k, units, faces, faceFlows).map((r) => ({
      id: r.roomId, meanSpeed: +r.meanSpeed.toFixed(3), ach: +r.ach.toFixed(1), rating: r.rating,
    }));
    return { t: solver.t, samples: n, net, inflow, ratio: inflow > 0 ? Math.abs(net) / inflow : Infinity, perOpening, rooms, inflowSeries };
  },

  async windChange(opts: { speed: number; fromDeg: number; toDeg: number; stepsBefore: number; stepsAfter: number }) {
    const { device, plan, grid, units, solver } = await flatSim(opts.speed, opts.fromDeg);
    await run(device, solver, opts.stepsBefore);
    const mid = scan(grid, await solver.readField());
    const changedCells = applyWind(solver, plan, units, opts.speed, opts.toDeg);
    await run(device, solver, opts.stepsAfter);
    const r = scan(grid, await solver.readField());
    return {
      t: solver.t, changedCells, nonFiniteMid: mid.nonFinite, maxSpeedMidMs: mid.maxU * units.uScale,
      nonFinite: r.nonFinite, maxSpeedMs: r.maxU * units.uScale,
    };
  },
};
window.gpuReady = true;
