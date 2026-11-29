import raw from '../../src/plan/floorplan.json';
import { validateFloorplan, type Floorplan } from '../../src/plan/schema';
import { CellType, cellCenter, idx, openingCells, setOpening, voxelize, type Grid } from '../../src/plan/voxelize';
import { pointInPolygon, wallLength } from '../../src/plan/geometry';
import { AIRCON, fanToGpu, makeFan, nearestWallFace, type Fan, type FanGpu } from '../../src/sim/fans';
import { canPlaceFan } from '../../src/ui/fans';
import { assignWindBoundaries, windVectorPlan } from '../../src/sim/boundaries';
import { LbmSolver, type SolverParams } from '../../src/sim/lbm';
import { buildFluxSamples, buildInterfaceSamples, heightToK, interfaceFlows, interfaceIndices, openingFlows, roomStats, sampleIndices } from '../../src/sim/stats';
import { makeUnits, type Units } from '../../src/sim/units';
import { Tracer, sourceCells } from '../../src/sim/tracer';
import { roomCool } from '../../src/sim/stats';
import { rasterize2d, setOpening2d, type Grid2D } from '../../src/sim2d/rasterize2d';
import { LbmSolver2D, type SolverParams2D } from '../../src/sim2d/lbm2d';
import { makeUnits2d } from '../../src/sim2d/units2d';
import { FAN_FORCE_2D, AIRCON_FORCE_2D, fanToGpu2d, segmentCells } from '../../src/sim2d/fans2d';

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
async function run(device: GPUDevice, solver: { step(n: number): void }, steps: number, chunk = 250, awaitEvery = 4) {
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

/** Real flat at `dx` (default 10 cm) with Smagorinsky on; wind boundaries assigned for `fromDeg` and wind set to `speed` m/s. */
async function flatSim(speed: number, fromDeg: number, allOpen = false, margin = 3, dx = 0.1): Promise<FlatSim> {
  const device = await getDevice();
  const plan = validateFloorplan(raw);
  const grid = voxelize(plan, dx, margin);
  const units = makeUnits(dx);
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

/** Area centroid of a polygon (shoelace). */
function centroid(poly: [number, number][]): [number, number] {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length];
    const c = x1 * y2 - x2 * y1;
    a += c; cx += (x1 + x2) * c; cy += (y1 + y2) * c;
  }
  return [cx / (3 * a), cy / (3 * a)];
}

/** Cells (i, j, k) of a disc, using the kernel's test (axis distance <= radius, plane offset in [-0.5, 0.5)). */
function discCells(grid: Grid, f: FanGpu): number[] {
  const out: number[] = [];
  const R = Math.ceil(f.radius) + 1;
  const [cx, cy, cz] = f.center, [nx, ny, nz] = f.normal;
  for (let k = Math.floor(cz) - R; k <= Math.ceil(cz) + R; k++)
    for (let j = Math.floor(cy) - R; j <= Math.ceil(cy) + R; j++)
      for (let i = Math.floor(cx) - R; i <= Math.ceil(cx) + R; i++) {
        if (i < 0 || j < 0 || k < 0 || i >= grid.nx || j >= grid.ny || k >= grid.nz) continue;
        const d = [i - cx, j - cy, k - cz];
        const along = d[0] * nx + d[1] * ny + d[2] * nz;
        if (along < -0.5 || along >= 0.5) continue;
        const r2 = (d[0] - along * nx) ** 2 + (d[1] - along * ny) ** 2 + (d[2] - along * nz) ** 2;
        if (r2 <= f.radius * f.radius) out.push(idx(grid, i, j, k));
      }
  return out;
}

/**
 * Standing fan in room `roomId`: the cell centre nearest the room's centroid (searching outward up to
 * 1.5 m) whose disc is all FLUID and which has >= `minClear` m of FLUID cells ahead along +x or -x at
 * both hub rows. Returns the fan (snapped to that cell centre, hub 1.0 m) and its clear distance.
 */
function placeStanding(grid: Grid, plan: Floorplan, roomId: string, minClear: number): { fan: Fan; clearM: number; i: number; j: number } {
  const room = plan.rooms.find((r) => r.id === roomId);
  if (!room) throw new Error(`no room ${roomId}`);
  const [x0, y0] = centroid(room.polygon);
  const i0 = Math.round((x0 + grid.margin) / grid.dx - 0.5), j0 = Math.round((y0 + grid.margin) / grid.dx - 0.5);
  const kHub = [Math.floor(1.0 / grid.dx + 0.5), Math.ceil(1.0 / grid.dx + 0.5)]; // rows either side of 1.0 m
  const fluid = (i: number, j: number, k: number) =>
    i >= 0 && j >= 0 && i < grid.nx && j < grid.ny && grid.cellType[idx(grid, i, j, k)] === CellType.FLUID;
  const reach = Math.round(1.5 / grid.dx);
  for (let r = 0; r <= reach; r++) {
    for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue; // ring r only
      const i = i0 + di, j = j0 + dj;
      for (const sx of [1, -1]) {
        let n = 0;
        while (kHub.every((k) => fluid(i + sx * (n + 1), j, k))) n++;
        const clearM = n * grid.dx;
        if (clearM < minClear) continue;
        const [x, y] = cellCenter(grid, i, j, 0);
        const fan: Fan = { ...makeFan('standing', [x, y], plan), dir: [sx, 0, 0], level: 3 };
        if (!discCells(grid, fanToGpu(fan, grid)).every((c) => grid.cellType[c] === CellType.FLUID)) continue;
        return { fan, clearM, i, j };
      }
    }
  }
  throw new Error(`placeStanding: no spot in ${roomId} with ${minClear} m clear`);
}

/**
 * An aircon on a wall of room `roomId`: wall-snaps a click 0.3 m off each wall midpoint (both sides) and
 * keeps the placeable one inside the room with the most FLUID run ahead along its horizontal direction.
 */
function pickAircon(grid: Grid, plan: Floorplan, roomId: string): { fan: Fan; wall: string; clearM: number } {
  const room = plan.rooms.find((r) => r.id === roomId)!;
  const cellOf = (x: number, y: number, z: number): [number, number, number] =>
    [Math.floor((x + grid.margin) / grid.dx), Math.floor((y + grid.margin) / grid.dx), Math.floor(z / grid.dx) + 1];
  const fluid = (i: number, j: number, k: number) =>
    i >= 0 && j >= 0 && k >= 0 && i < grid.nx && j < grid.ny && k < grid.nz && grid.cellType[idx(grid, i, j, k)] === CellType.FLUID;
  let best: { fan: Fan; wall: string; clearM: number } | undefined;
  for (const w of plan.walls) {
    const len = wallLength(w);
    if (len < 0.8) continue;
    const ux = (w.b[0] - w.a[0]) / len, uy = (w.b[1] - w.a[1]) / len;
    for (const side of [1, -1]) {
      const off = w.thickness / 2 + 0.3;
      const at: [number, number] = [(w.a[0] + w.b[0]) / 2 - uy * side * off, (w.a[1] + w.b[1]) / 2 + ux * side * off];
      if (!pointInPolygon(at, room.polygon) || !canPlaceFan('aircon', at, plan, grid).ok) continue;
      const fan: Fan = makeFan('aircon', at, plan);
      if (!pointInPolygon([fan.pos[0], fan.pos[1]], room.polygon)) continue;
      const h = Math.hypot(fan.dir[0], fan.dir[1]);
      let n = 0;
      for (;;) {
        const d = (n + 1) * grid.dx;
        const [i, j, k] = cellOf(fan.pos[0] + (fan.dir[0] / h) * d, fan.pos[1] + (fan.dir[1] / h) * d, fan.pos[2]);
        if (!fluid(i, j, k)) break;
        n++;
      }
      const clearM = n * grid.dx;
      const wall = nearestWallFace(at, plan, AIRCON.snap)!.wall.id; // the wall it snapped to
      if (!best || clearM > best.clearM) best = { fan, wall, clearM };
    }
  }
  if (!best) throw new Error(`pickAircon: no ${roomId} wall accepts an aircon`);
  return best;
}

/** Solver + tracer in app-sized batches: step(batch) then tracer.advance(batch), waiting every few batches. */
async function runTraced(device: GPUDevice, solver: LbmSolver, tracer: Tracer, steps: number, batch = 64, awaitEvery = 8) {
  let n = 0;
  for (let done = 0; done < steps; done += batch) {
    const s = Math.min(batch, steps - done);
    solver.step(s);
    tracer.advance(s);
    if (++n % awaitEvery === 0) await device.queue.onSubmittedWorkDone();
  }
  await device.queue.onSubmittedWorkDone();
}

/** Tracer values over non-SOLID cells: count of non-finite, min, max. */
function scanC(grid: Grid, c: Float32Array) {
  let nonFinite = 0, min = Infinity, max = -Infinity, solidNonZero = 0;
  for (let n = 0; n < c.length; n++) {
    if (grid.cellType[n] === CellType.SOLID) { if (c[n] !== 0) solidNonZero++; continue; }
    const v = c[n];
    if (!Number.isFinite(v)) { nonFinite++; continue; }
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { nonFinite, min, max, solidNonZero };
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

  /**
   * Under wind (so rho_bar != 1 around it), close an open window: every cell that becomes SOLID
   * must hold rho = 1 and u = 0, the SOLID convention.
   */
  async closeToSolid(opts: { opening: string; speed: number; fromDeg: number; steps: number }) {
    const { device, plan, grid, solver } = await flatSim(opts.speed, opts.fromDeg);
    await run(device, solver, opts.steps);
    const o = plan.openings.findIndex((x) => x.id === opts.opening);
    if (o < 0) throw new Error(`no opening ${opts.opening}`);
    const before = await solver.readCells(openingCells(grid, o));
    let maxRhoBefore = 0;
    for (let n = 0; n < before.length / 4; n++) maxRhoBefore = Math.max(maxRhoBefore, Math.abs(before[4 * n + 3] - 1));
    const { indices, types } = setOpening(grid, plan, o, false);
    solver.setCellTypes(indices, types);
    const solid = indices.filter((_, n) => types[n] === CellType.SOLID);
    const f = await solver.readCells(solid);
    let maxRhoError = 0, maxU = 0;
    for (let n = 0; n < solid.length; n++) {
      maxRhoError = Math.max(maxRhoError, Math.abs(f[4 * n + 3] - 1));
      maxU = Math.max(maxU, Math.hypot(f[4 * n], f[4 * n + 1], f[4 * n + 2]));
    }
    return { cells: solid.length, maxRhoDeviationBefore: maxRhoBefore, maxRhoError, maxU };
  },

  async stability(opts: { speed: number; fromDeg: number; steps?: number; seconds?: number; fans?: number; margin?: number; dx?: number }) {
    const margin = opts.margin ?? 3;
    const { device, plan, grid, units, solver } = await flatSim(opts.speed, opts.fromDeg, true, margin, opts.dx ?? 0.1);
    const steps = opts.steps ?? Math.round((opts.seconds ?? 0) / units.dt);
    const fanRooms = ['living_dining', 'main_bed', 'bed2'].slice(0, opts.fans ?? 0);
    const fans = fanRooms.map((room) => placeStanding(grid, plan, room, 0).fan); // level 3, +x or -x
    solver.setFans(fans.map((f) => fanToGpu(f, grid)));
    await device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    await run(device, solver, steps);
    const elapsedMs = performance.now() - t0;
    const field = await solver.readField();
    const r = scan(grid, field);
    let maxIndoorU = 0;
    for (let c = 0; c < grid.cellType.length; c++) {
      if (grid.cellType[c] !== CellType.FLUID || grid.roomId[c] === 0) continue;
      maxIndoorU = Math.max(maxIndoorU, Math.hypot(field[4 * c], field[4 * c + 1], field[4 * c + 2]));
    }
    const simulatedS = steps * units.dt;
    return {
      t: solver.t, steps, dx: grid.dx, fans: fans.length, margin, nx: grid.nx, ny: grid.ny, nz: grid.nz,
      nonFinite: r.nonFinite, maxSpeedMs: r.maxU * units.uScale,
      maxIndoorSpeedMs: r.nonFinite ? Infinity : maxIndoorU * units.uScale,
      elapsedMs, simulatedS, realTimeFactor: simulatedS / (elapsedMs / 1000),
      mlups: (grid.cellType.length * steps) / (elapsedMs * 1000),
    };
  },

  /**
   * Standing fan in still air (no wind, all openings closed) in living_dining, hub 1.0 m, pointing
   * +x or -x with >= 1.5 m clear. After `seconds` at each of levels 1..3, the speed on the axis
   * `ahead` m in front (mean of the two cell rows either side of the 1.0 m hub); also the mean of
   * that over the last second, sampled every 50 steps.
   */
  async fanJet(opts: { seconds: number; ahead: number }) {
    const device = await getDevice();
    const plan = validateFloorplan(raw);
    const grid = voxelize(plan, 0.1);
    const units = makeUnits(0.1);
    const solver = await LbmSolver.create(device, grid, { units });
    plan.openings.forEach((op, o) => {
      if (!op.initiallyOpen) return;
      const { indices, types } = setOpening(grid, plan, o, false);
      solver.setCellTypes(indices, types);
    });
    const { fan, clearM, i, j } = placeStanding(grid, plan, 'living_dining', 1.5);
    const sx = fan.dir[0];
    const ia = i + sx * Math.round(opts.ahead / grid.dx);
    const probe = Uint32Array.from([10, 11].map((k) => idx(grid, ia, j, k)));
    const speedAt = async () => {
      const f = await solver.readCells(probe);
      return ((Math.hypot(f[0], f[1], f[2]) + Math.hypot(f[4], f[5], f[6])) / 2) * units.uScale;
    };
    const steps = Math.round(opts.seconds * units.stepsPerSecond);
    const levels: Record<string, { snapshotMs: number; lastSecondMeanMs: number; axialMs: number }> = {};
    let nonFinite = 0, maxSpeedMs = 0;
    for (const level of [1, 2, 3] as const) {
      solver.reset();
      const gpu = fanToGpu({ ...fan, level }, grid);
      solver.setFans([gpu]);
      const tail = Math.round(units.stepsPerSecond), every = 50;
      await run(device, solver, steps - tail);
      let sum = 0, n = 0;
      for (let s = 0; s < tail; s += every) {
        await run(device, solver, every);
        sum += await speedAt(); n++;
      }
      const f = await solver.readCells(probe);
      const r = scan(grid, await solver.readField());
      nonFinite += r.nonFinite;
      maxSpeedMs = Math.max(maxSpeedMs, r.maxU * units.uScale);
      levels[level] = {
        snapshotMs: await speedAt(), lastSecondMeanMs: sum / n,
        axialMs: ((f[0] + f[4]) / 2) * sx * units.uScale,
      };
    }
    return {
      t: solver.t, fanPos: fan.pos, dir: fan.dir, clearAheadM: clearM, levels, nonFinite, maxSpeedMs,
      level1Ms: levels[1].snapshotMs, level2Ms: levels[2].snapshotMs, level3Ms: levels[3].snapshotMs,
    };
  },

  /**
   * Aircon in still air (no wind, all openings closed) on a main_bed wall: for each wall, a click 0.3 m
   * off the face at the wall's midpoint, on the side inside main_bed, kept if canPlaceFan accepts it;
   * the one with the most FLUID cells ahead (horizontally, at hub height) wins. After `seconds` at each
   * of levels 1..3 (reset between), the speed at hub + `ahead` m along dir, averaged over the 3 x 3 cells
   * around that point spanned by the tangent axis and z; also the mean of that over the last second.
   */
  async airconJet(opts: { seconds: number; ahead: number; dx?: number }) {
    const device = await getDevice();
    const plan = validateFloorplan(raw);
    const grid = voxelize(plan, opts.dx ?? 0.1);
    const units = makeUnits(grid.dx);
    const solver = await LbmSolver.create(device, grid, { units });
    plan.openings.forEach((op, o) => {
      if (!op.initiallyOpen) return;
      const { indices, types } = setOpening(grid, plan, o, false);
      solver.setCellTypes(indices, types);
    });
    const best = pickAircon(grid, plan, 'main_bed');
    const cellOf = (x: number, y: number, z: number): [number, number, number] =>
      [Math.floor((x + grid.margin) / grid.dx), Math.floor((y + grid.margin) / grid.dx), Math.floor(z / grid.dx) + 1];
    const { fan } = best;
    const gpu0 = fanToGpu(fan, grid);
    const p = fan.pos.map((v, a) => v + fan.dir[a] * opts.ahead) as [number, number, number];
    const [pi, pj, pk] = cellOf(...p);
    const alongI = Math.abs(gpu0.tangent![0]) >= Math.abs(gpu0.tangent![1]);
    const cells: number[] = [];
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      cells.push(idx(grid, pi + (alongI ? a : 0), pj + (alongI ? 0 : a), pk + b));
    }
    const probe = Uint32Array.from(cells);
    const patchFluid = cells.every((c) => grid.cellType[c] === CellType.FLUID);
    const speedAt = async () => {
      const f = await solver.readCells(probe);
      let sum = 0;
      for (let n = 0; n < cells.length; n++) sum += Math.hypot(f[4 * n], f[4 * n + 1], f[4 * n + 2]);
      return (sum / cells.length) * units.uScale;
    };
    const steps = Math.round(opts.seconds * units.stepsPerSecond);
    // Diagnostics: single-cell speed along the jet axis at these distances (m) from the hub.
    const axisAt = [0.125, 0.25, 0.5, 0.75, 1.0];
    const axisCells = Uint32Array.from(axisAt.map((s) => idx(grid, ...cellOf(...(fan.pos.map((v, a) => v + fan.dir[a] * s) as [number, number, number])))));
    const levels: Record<string, { snapshotMs: number; lastSecondMeanMs: number; axisMs: number[] }> = {};
    let nonFinite = 0, maxSpeedMs = 0;
    for (const level of [1, 2, 3] as const) {
      solver.reset();
      solver.setFans([fanToGpu({ ...fan, level }, grid)]);
      const tail = Math.round(units.stepsPerSecond), every = 50;
      await run(device, solver, steps - tail);
      let sum = 0, n = 0;
      for (let s = 0; s < tail; s += every) {
        await run(device, solver, every);
        sum += await speedAt(); n++;
      }
      const r = scan(grid, await solver.readField());
      nonFinite += r.nonFinite;
      maxSpeedMs = Math.max(maxSpeedMs, r.maxU * units.uScale);
      const ax = await solver.readCells(axisCells);
      const axisMs = axisAt.map((_, q) => +(Math.hypot(ax[4 * q], ax[4 * q + 1], ax[4 * q + 2]) * units.uScale).toFixed(3));
      levels[level] = { snapshotMs: await speedAt(), lastSecondMeanMs: sum / n, axisMs };
    }
    return {
      t: solver.t, dx: grid.dx, wall: best.wall, fanPos: fan.pos, dir: fan.dir, clearAheadM: best.clearM,
      probe: [pi, pj, pk], patchFluid, halfWidth: gpu0.halfWidth, halfHeight: gpu0.halfHeight,
      levels, nonFinite, maxSpeedMs,
      level1Ms: levels[1].snapshotMs, level2Ms: levels[2].snapshotMs, level3Ms: levels[3].snapshotMs,
    };
  },

  /**
   * A level-3 standing fan centred on a wall (hub 1.0 m), its normal along the wall so the disc
   * straddles the wall's thickness, `steps` steps in still air. SOLID cells must keep (0,0,0,1).
   */
  async fanInWall(opts: { steps: number }) {
    const device = await getDevice();
    const plan = validateFloorplan(raw);
    const grid = voxelize(plan, 0.1);
    const units = makeUnits(0.1);
    const solver = await LbmSolver.create(device, grid, { units });
    let chosen: { wall: string; gpu: FanGpu; solid: number; fluid: number } | undefined;
    for (const w of plan.walls) {
      const len = wallLength(w);
      if (len < 1) continue;
      const ux = (w.b[0] - w.a[0]) / len, uy = (w.b[1] - w.a[1]) / len;
      const mid: [number, number] = [(w.a[0] + w.b[0]) / 2, (w.a[1] + w.b[1]) / 2];
      const fan: Fan = { ...makeFan('standing', mid, plan), dir: [ux, uy, 0], level: 3 };
      const gpu = fanToGpu(fan, grid);
      const cells = discCells(grid, gpu);
      const solid = cells.filter((c) => grid.cellType[c] === CellType.SOLID).length;
      const fluid = cells.filter((c) => grid.cellType[c] === CellType.FLUID).length;
      if (solid > 0 && fluid >= 4) { chosen = { wall: w.id, gpu, solid, fluid }; break; }
    }
    if (!chosen) throw new Error('fanInWall: no wall found');
    solver.setFans([chosen.gpu]);
    await run(device, solver, opts.steps);
    const field = await solver.readField();
    const r = scan(grid, field);
    let solidChanged = 0, solidCells = 0;
    for (let c = 0; c < grid.cellType.length; c++) {
      if (grid.cellType[c] !== CellType.SOLID) continue;
      solidCells++;
      const v = [field[4 * c], field[4 * c + 1], field[4 * c + 2], field[4 * c + 3]];
      if (v[0] !== 0 || v[1] !== 0 || v[2] !== 0 || v[3] !== 1) solidChanged++;
    }
    return {
      t: solver.t, wall: chosen.wall, center: chosen.gpu.center, discSolid: chosen.solid, discFluid: chosen.fluid,
      solidCells, solidChanged, nonFinite: r.nonFinite, maxSpeedMs: r.maxU * units.uScale,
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
  /**
   * Cool-air tracer in a closed room: dx 0.1, margin 3, no wind, every opening closed, aircon `level` on
   * the main_bed wall pickAircon chooses; solver and tracer advanced together in 64-step batches.
   * Cool % per room at 1.1 m every `every` simulated seconds up to `seconds`.
   */
  async coolRoom(opts: { seconds: number; every?: number; level?: 1 | 2 | 3 }) {
    const device = await getDevice();
    const plan = validateFloorplan(raw);
    const grid = voxelize(plan, 0.1, 3);
    const units = makeUnits(grid.dx);
    const solver = await LbmSolver.create(device, grid, { units });
    plan.openings.forEach((op, o) => {
      if (!op.initiallyOpen) return;
      const { indices, types } = setOpening(grid, plan, o, false);
      solver.setCellTypes(indices, types);
    });
    const { fan, wall } = pickAircon(grid, plan, 'main_bed');
    const gpu = [fanToGpu({ ...fan, level: opts.level ?? 3 }, grid)];
    solver.setFans(gpu);
    const tracer = await Tracer.create(device, grid, solver, units);
    tracer.setSources(gpu);
    const k = heightToK(grid, 1.1);
    const every = opts.every ?? 10;
    const series: { t: number; main_bed: number; bed2: number }[] = [];
    let cool: Record<string, number> = {};
    for (let t = every; t <= opts.seconds + 1e-9; t += every) {
      await runTraced(device, solver, tracer, Math.round(every * units.stepsPerSecond));
      cool = roomCool(plan, grid, await tracer.readSlice(k), k);
      series.push({ t, main_bed: +cool.main_bed.toFixed(2), bed2: +cool.bed2.toFixed(3) });
    }
    const r = scanC(grid, await tracer.read());
    // 3D mean over main_bed FLUID cells, for comparison with the 1.1 m slice
    const all = await tracer.read();
    const mb = plan.rooms.findIndex((x) => x.id === 'main_bed') + 1;
    let sum = 0, n = 0;
    for (let c = 0; c < all.length; c++) if (grid.roomId[c] === mb && grid.cellType[c] === CellType.FLUID) { sum += all[c]; n++; }
    // Diagnostics: the outlet's volume flow (mean u·dir over the source cells x the 0.8 x 0.15 m outlet
    // area) and main_bed's FLUID volume, whose ratio is the expected initial fill rate.
    const srcCells = sourceCells(gpu, grid);
    const fs = await solver.readCells(srcCells);
    let un = 0;
    for (let q = 0; q < srcCells.length; q++) un += fs[4 * q] * gpu[0].normal[0] + fs[4 * q + 1] * gpu[0].normal[1] + fs[4 * q + 2] * gpu[0].normal[2];
    const outletFlowM3s = (un / srcCells.length) * units.uScale * AIRCON.width * AIRCON.height;
    const roomVolumeM3 = n * grid.dx ** 3;
    const out = {
      t: solver.t, wall, fanPos: fan.pos, sources: tracer.sourceCount, k, series,
      outletFlowM3s: +outletFlowM3s.toFixed(3), roomVolumeM3: +roomVolumeM3.toFixed(2),
      fillPctPerS: +((100 * outletFlowM3s) / roomVolumeM3).toFixed(3),
      cool: Object.fromEntries(Object.entries(cool).map(([id, v]) => [id, +v.toFixed(3)])),
      mainBed3dPct: +(100 * sum / n).toFixed(2), ...r,
    };
    tracer.destroy();
    solver.destroy();
    return out;
  },

  /** Tracer bounds under wind: margin `margin`, SW `speed` m/s, all open, aircon High in `room`, `seconds` simulated. */
  async coolBounds(opts: { seconds: number; speed: number; fromDeg: number; margin: number; room: string; dx?: number }) {
    const { device, plan, grid, units, solver } = await flatSim(opts.speed, opts.fromDeg, true, opts.margin, opts.dx ?? 0.1);
    const { fan, wall } = pickAircon(grid, plan, opts.room);
    const gpu = [fanToGpu({ ...fan, level: 3 }, grid)];
    solver.setFans(gpu);
    const tracer = await Tracer.create(device, grid, solver, units);
    tracer.setSources(gpu);
    const checks: ReturnType<typeof scanC>[] = [];
    const chunkS = opts.seconds / 4;
    for (let q = 0; q < 4; q++) {
      await runTraced(device, solver, tracer, Math.round(chunkS * units.stepsPerSecond));
      checks.push(scanC(grid, await tracer.read()));
    }
    const k = heightToK(grid, 1.1);
    const cool = roomCool(plan, grid, await tracer.readSlice(k), k);
    const field = scan(grid, await solver.readField());
    const out = {
      t: solver.t, wall, sources: tracer.sourceCount,
      nonFinite: checks.reduce((a, c) => a + c.nonFinite, 0),
      min: Math.min(...checks.map((c) => c.min)), max: Math.max(...checks.map((c) => c.max)),
      solidNonZero: checks.reduce((a, c) => a + c.solidNonZero, 0),
      fieldNonFinite: field.nonFinite, maxSpeedMs: field.maxU * units.uScale,
      cool: Object.fromEntries(Object.entries(cool).map(([id, v]) => [id, +v.toFixed(2)])),
    };
    tracer.destroy();
    solver.destroy();
    return out;
  },
};

// ---------------------------------------------------------------- 2D (D2Q9) ----------------------------------------------------------------

interface FlatSim2D { device: GPUDevice; plan: Floorplan; grid: Grid2D; units: Units; solver: LbmSolver2D }

/** Real flat sliced at height `z`; wind boundaries for `fromDeg`, wind `speed` m/s; openings all open or all closed when asked. */
async function flatSim2d(o: { speed: number; fromDeg: number; dx?: number; margin?: number; z?: number; openings?: 'all' | 'none'; params?: Partial<SolverParams2D>; uMaxLat?: number }): Promise<FlatSim2D> {
  const device = await getDevice();
  const plan = validateFloorplan(raw);
  const grid = rasterize2d(plan, o.dx ?? 0.05, o.margin ?? 6, o.z ?? 1.1);
  const units = o.uMaxLat === undefined ? makeUnits2d(grid.dx) : makeUnits(grid.dx, 5, o.uMaxLat);
  const solver = await LbmSolver2D.create(device, grid, { units, ...o.params });
  if (o.openings) {
    plan.openings.forEach((_, n) => {
      const { indices, types } = setOpening2d(grid, plan, n, o.openings === 'all');
      solver.setCellTypes(indices, types);
    });
  }
  applyWind2d(solver, plan, units, o.speed, o.fromDeg);
  return { device, plan, grid, units, solver };
}

function applyWind2d(solver: LbmSolver2D, plan: Floorplan, units: Units, speed: number, fromDeg: number): number {
  const dir = windVectorPlan(fromDeg, plan.northAngleDeg);
  const changed = assignWindBoundaries(solver.grid, dir);
  solver.setCellTypes(changed, Uint8Array.from(changed, (c) => solver.grid.cellType[c]));
  const s = speed / units.uScale;
  solver.setWind([s * dir[0], s * dir[1]]);
  return changed.length;
}

/** Standing fan nearest the room centroid with >= minClear m FLUID ahead along +x or -x and its whole segment FLUID. */
function placeStanding2d(grid: Grid2D, plan: Floorplan, roomId: string, minClear: number) {
  const room = plan.rooms.find((r) => r.id === roomId)!;
  const [x0, y0] = centroid(room.polygon);
  const i0 = Math.round((x0 + grid.margin) / grid.dx - 0.5), j0 = Math.round((y0 + grid.margin) / grid.dx - 0.5);
  const fluid = (i: number, j: number) => i >= 0 && j >= 0 && i < grid.nx && j < grid.ny && grid.cellType[i + grid.nx * j] === CellType.FLUID;
  const reach = Math.round(1.5 / grid.dx);
  for (let r = 0; r <= reach; r++) {
    for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
      const i = i0 + di, j = j0 + dj;
      for (const sx of [1, -1]) {
        let n = 0;
        while (fluid(i + sx * (n + 1), j)) n++;
        if (n * grid.dx < minClear) continue;
        const [x, y] = cellCenter(grid, i, j, 0);
        const fan: Fan = { ...makeFan('standing', [x, y], plan), dir: [sx, 0, 0], level: 3 };
        const gpu = fanToGpu2d(fan, grid)!;
        if (!segmentCells(gpu).every(([a, b]) => fluid(a, b))) continue;
        return { fan, clearM: n * grid.dx, i, j };
      }
    }
  }
  throw new Error(`placeStanding2d: no spot in ${roomId}`);
}

/** FLUID cells above the solver's default Mach-limiter speed (0.2 lattice) and the max lattice |u|. */
function limiterActivity(grid: Grid2D, field: Float32Array, uLimit = 0.2) {
  let above = 0, maxLattice = 0;
  for (let c = 0; c < grid.cellType.length; c++) {
    if (grid.cellType[c] !== CellType.FLUID) continue;
    const s = Math.hypot(field[4 * c], field[4 * c + 1]);
    if (s > uLimit) above++;
    if (s > maxLattice) maxLattice = s;
  }
  return { above, maxLattice };
}

/** Inward (outside -> room) 2D flow, m²/s per metre of height, summed over the openings whose id starts with `prefix`. */
function inward2d(plan: Floorplan, flows: Float64Array, prefix: string): number {
  let sum = 0;
  plan.openings.forEach((op, o) => {
    if (!op.id.startsWith(prefix)) return;
    sum += op.rooms[0] === 'outside' ? flows[o] : -flows[o];
  });
  return sum;
}

Object.assign(window.gpuTests, {
  async rest2d(opts: { dx?: number; margin?: number } = {}) {
    const { device, grid, solver } = await flatSim2d({ speed: 0, fromDeg: 225, dx: opts.dx, margin: opts.margin });
    const m0 = scan(grid, await solver.readField()).mass;
    await run(device, solver, 1000);
    const r = scan(grid, await solver.readField());
    solver.destroy();
    return { nx: grid.nx, ny: grid.ny, t: 1000, nonFinite: r.nonFinite, maxSpeed: r.maxU, massDrift: Math.abs(r.mass - m0) / m0 };
  },

  async poiseuille2d() {
    const device = await getDevice();
    const nx = 4, ny = 34;
    const grid = emptyGrid(nx, ny, 1);
    for (let i = 0; i < nx; i++) {
      grid.cellType[i] = CellType.SOLID;
      grid.cellType[i + nx * (ny - 1)] = CellType.SOLID;
    }
    const tau0 = 0.8, Fx = 1e-6, steps = 20000;
    const solver = await LbmSolver2D.create(device, grid, { units: makeUnits(0.1), tau0, cs: 0, wrap: true, bodyForce: [Fx, 0] });
    await run(device, solver, steps, 1000);
    const field = await solver.readField();
    const nu = (tau0 - 0.5) / 3;
    const analytic = (y: number) => (Fx / (2 * nu)) * (y - 0.5) * (ny - 1.5 - y);
    const uMax = analytic((ny - 1) / 2);
    let maxRelError = 0, maxUy = 0;
    const profile: number[] = [];
    for (let j = 1; j < ny - 1; j++) {
      for (let i = 0; i < nx; i++) {
        const c = i + nx * j;
        const e = Math.abs(field[4 * c] - analytic(j)) / uMax;
        maxRelError = Number.isFinite(e) ? Math.max(maxRelError, e) : Infinity;
        maxUy = Math.max(maxUy, Math.abs(field[4 * c + 1]));
      }
      profile.push(field[4 * nx * j]);
    }
    solver.destroy();
    return { t: steps, uMax, uCentre: field[4 * nx * 16], maxRelError, maxUy, profile };
  },

  async stability2d(opts: { speed: number; fromDeg: number; seconds: number; dx?: number; margin?: number; z?: number; sampleS?: number }) {
    const { device, grid, units, solver } = await flatSim2d({ ...opts, openings: 'all' });
    const steps = Math.round(opts.seconds * units.stepsPerSecond);
    const chunk = Math.round((opts.sampleS ?? 5) * units.stepsPerSecond);
    const limiter = { samples: 0, maxCellsAbove: 0, maxLattice: 0 };
    let elapsedMs = 0;
    await device.queue.onSubmittedWorkDone();
    for (let done = 0; done < steps; done += chunk) {
      const t0 = performance.now();
      await run(device, solver, Math.min(chunk, steps - done), 1000, 4);
      elapsedMs += performance.now() - t0;
      const a = limiterActivity(grid, await solver.readField());
      limiter.samples++;
      limiter.maxCellsAbove = Math.max(limiter.maxCellsAbove, a.above);
      limiter.maxLattice = Math.max(limiter.maxLattice, a.maxLattice);
    }
    const field = await solver.readField();
    const r = scan(grid, field);
    let maxIndoorU = 0;
    for (let c = 0; c < grid.cellType.length; c++) {
      if (grid.cellType[c] !== CellType.FLUID || grid.roomId[c] === 0) continue;
      maxIndoorU = Math.max(maxIndoorU, Math.hypot(field[4 * c], field[4 * c + 1]));
    }
    solver.destroy();
    const simulatedS = steps * units.dt;
    return {
      nx: grid.nx, ny: grid.ny, cells: grid.cellType.length, steps, dx: grid.dx, simulatedS, limiter,
      nonFinite: r.nonFinite, maxSpeedMs: r.maxU * units.uScale, maxIndoorSpeedMs: maxIndoorU * units.uScale,
      elapsedMs, realTimeFactor: simulatedS / (elapsedMs / 1000), mlups: (grid.cellType.length * steps) / (elapsedMs * 1000),
    };
  },

  /** Diagnostic: max |u| (and where, and its cell type / room) every `every` s of simulated time. */
  async trace2d(opts: { speed: number; fromDeg: number; seconds: number; every: number; dx?: number; margin?: number; z?: number; params?: Partial<SolverParams2D>; uMaxLat?: number }) {
    const { device, grid, units, solver } = await flatSim2d({ ...opts, openings: 'all' });
    const trace: object[] = [];
    for (let t = opts.every; t <= opts.seconds + 1e-9; t += opts.every) {
      await run(device, solver, Math.round(opts.every * units.stepsPerSecond), 1000);
      const f = await solver.readField();
      let best = 0, at = -1, nonFinite = 0, rhoMin = Infinity, rhoMax = -Infinity;
      for (let c = 0; c < grid.cellType.length; c++) {
        if (grid.cellType[c] === CellType.SOLID) continue;
        const s = Math.hypot(f[4 * c], f[4 * c + 1]);
        if (!Number.isFinite(s)) { nonFinite++; continue; }
        rhoMin = Math.min(rhoMin, f[4 * c + 3]); rhoMax = Math.max(rhoMax, f[4 * c + 3]);
        if (s > best) { best = s; at = c; }
      }
      trace.push({ t: +t.toFixed(2), maxMs: +(best * units.uScale).toFixed(2), i: at % grid.nx, j: Math.floor(at / grid.nx), type: grid.cellType[at], room: grid.roomId[at], nonFinite, rhoMin: +rhoMin.toFixed(4), rhoMax: +rhoMax.toFixed(4) });
      if (nonFinite) break;
    }
    solver.destroy();
    return { nx: grid.nx, ny: grid.ny, trace };
  },

  /**
   * Throughput only: `steps` steps at app-sized batches of `batch`, awaiting every batch, after `warmup`
   * steps (default 5000: the GPU clocks up over the first few seconds, and a 500-step warm-up read ~2x low).
   */
  async perf2d(opts: { dx?: number; margin?: number; steps: number; batch: number; warmup?: number }) {
    const { device, grid, units, solver } = await flatSim2d({ speed: 2.5, fromDeg: 225, dx: opts.dx, margin: opts.margin, openings: 'all' });
    await run(device, solver, opts.warmup ?? 5000, opts.batch, 1);
    const t0 = performance.now();
    await run(device, solver, opts.steps, opts.batch, 1);
    const elapsedMs = performance.now() - t0;
    solver.destroy();
    const simulatedS = opts.steps * units.dt;
    return {
      nx: grid.nx, ny: grid.ny, cells: grid.cellType.length, dx: grid.dx, stepsPerSecondNeeded: units.stepsPerSecond,
      elapsedMs, mlups: (grid.cellType.length * opts.steps) / (elapsedMs * 1000), realTimeFactor: simulatedS / (elapsedMs / 1000),
    };
  },

  /** SW wind on the 2D slice, all openings open: mean inward 2D flow over the south panels. */
  async sw2d(opts: { speed: number; fromDeg: number; spinup: number; average: number; dx?: number; margin?: number; z?: number }) {
    const { device, plan, grid, units, solver } = await flatSim2d({ ...opts, openings: 'all' });
    const spin = Math.round(opts.spinup * units.stepsPerSecond), spinChunk = Math.round(2 * units.stepsPerSecond);
    const samples = buildFluxSamples(plan, grid);
    const indices = sampleIndices(samples);
    const every = 100;
    const n = Math.max(1, Math.round((opts.average * units.stepsPerSecond) / every));
    const mean = new Float64Array(samples.length);
    const limiter = { samples: 0, maxCellsAbove: 0, maxLattice: 0 };
    const sampleLimiter = async () => {
      const a = limiterActivity(grid, await solver.readField());
      limiter.samples++;
      limiter.maxCellsAbove = Math.max(limiter.maxCellsAbove, a.above);
      limiter.maxLattice = Math.max(limiter.maxLattice, a.maxLattice);
    };
    for (let done = 0; done < spin; done += spinChunk) {
      await run(device, solver, Math.min(spinChunk, spin - done), 1000);
      await sampleLimiter();
    }
    for (let s = 0; s < n; s++) {
      await run(device, solver, every);
      if (s % 5 === 0) await sampleLimiter();
      // openingFlows sums rho u.n uScale dx² over FLUID sample cells; / dx gives m²/s per metre of height.
      const flows = openingFlows(samples, await solver.readCells(indices), units, grid);
      flows.forEach((f, o) => { mean[o] += f / grid.dx / n; });
    }
    const field = scan(grid, await solver.readField());
    const perOpening: Record<string, number> = {};
    plan.openings.forEach((op, o) => { perOpening[op.id] = +mean[o].toFixed(4); });
    solver.destroy();
    return {
      t: solver.t, nonFinite: field.nonFinite, maxSpeedMs: field.maxU * units.uScale, limiter,
      inwardB2S: inward2d(plan, mean, 'W-B2-S'), inwardLDS: inward2d(plan, mean, 'W-LD-S'),
      inwardMBS: inward2d(plan, mean, 'W-MB-S'), inwardB3S: inward2d(plan, mean, 'W-B3-S'), perOpening,
      inwardSouth: ['W-MB-S', 'W-B2-S', 'W-B3-S', 'W-LD-S'].reduce((a, p) => a + inward2d(plan, mean, p), 0),
    };
  },

  /** 2D standing fan calibration: still air, all openings closed, living_dining, speed on the axis `ahead` m in front after `seconds` per level. */
  async fan2d(opts: { seconds: number; ahead: number; dx?: number; margin?: number; z?: number }) {
    const { device, plan, grid, units, solver } = await flatSim2d({ speed: 0, fromDeg: 225, dx: opts.dx, margin: opts.margin ?? 3, z: opts.z, openings: 'none' });
    const { fan, clearM, i, j } = placeStanding2d(grid, plan, 'living_dining', 1.5);
    const sx = fan.dir[0];
    const probe = Uint32Array.from([i + sx * Math.round(opts.ahead / grid.dx) + grid.nx * j]);
    const axis = [0.25, 0.5, 1.0, 1.5].map((d) => i + sx * Math.round(d / grid.dx) + grid.nx * j);
    const steps = Math.round(opts.seconds * units.stepsPerSecond);
    const levels: Record<string, { snapshotMs: number; lastSecondMeanMs: number; axisMs: number[] }> = {};
    let nonFinite = 0, maxSpeedMs = 0, cells = 0;
    for (const level of [1, 2, 3] as const) {
      solver.reset();
      const gpu = fanToGpu2d({ ...fan, level }, grid)!;
      cells = segmentCells(gpu).length;
      solver.setFans([gpu]);
      const tail = Math.round(units.stepsPerSecond), every = 50;
      await run(device, solver, steps - tail, 1000);
      let sum = 0, n = 0;
      for (let s = 0; s < tail; s += every) {
        await run(device, solver, every);
        const f = await solver.readCells(probe);
        sum += Math.hypot(f[0], f[1]) * units.uScale; n++;
      }
      const f = await solver.readCells(probe);
      const ax = await solver.readCells(Uint32Array.from(axis));
      const r = scan(grid, await solver.readField());
      nonFinite += r.nonFinite;
      maxSpeedMs = Math.max(maxSpeedMs, r.maxU * units.uScale);
      levels[level] = {
        snapshotMs: Math.hypot(f[0], f[1]) * units.uScale, lastSecondMeanMs: sum / n,
        axisMs: axis.map((_, q) => +(Math.hypot(ax[4 * q], ax[4 * q + 1]) * units.uScale).toFixed(3)),
      };
    }
    solver.destroy();
    return {
      dx: grid.dx, fanPos: fan.pos, dir: fan.dir, clearAheadM: clearM, segmentCells: cells, force: FAN_FORCE_2D,
      levels, nonFinite, maxSpeedMs,
      level1Ms: levels[1].lastSecondMeanMs, level2Ms: levels[2].lastSecondMeanMs, level3Ms: levels[3].lastSecondMeanMs,
    };
  },

  /**
   * 2D aircon calibration: main_bed, still air, all closed. Over the last `avgS` s (default 1) of `seconds` per level:
   * `axis` = mean |u| over the 3 cells across the jet at hub + `ahead` m (horizontal), and `peak` = the
   * highest time-mean |u| on a line parallel to the wall through that point (±`span` m): a 2D plan jet in a
   * closed room bends and wanders, so the jet's speed at that distance is the peak across the line.
   * `at` places the aircon by that plan point instead of pickAircon; `scale` / `shiftM` are diagnostics.
   */
  async aircon2d(opts: { seconds: number; ahead: number; avgS?: number; dx?: number; z?: number; span?: number; at?: [number, number]; scale?: number; shiftM?: number }) {
    const { device, plan, grid, units, solver } = await flatSim2d({ speed: 0, fromDeg: 225, dx: opts.dx, margin: 3, z: opts.z, openings: 'none' });
    const picked = opts.at ? { fan: makeFan('aircon', opts.at, plan), wall: 'at' } : pickAircon(voxelize(plan, grid.dx, 3), plan, 'main_bed');
    const { fan, wall } = picked;
    const g0 = fanToGpu2d(fan, grid)!;
    const h = Math.hypot(fan.dir[0], fan.dir[1]);
    const nx = fan.dir[0] / h, ny = fan.dir[1] / h;
    const px = fan.pos[0] + nx * opts.ahead, py = fan.pos[1] + ny * opts.ahead;
    const cellAt = (x: number, y: number) => Math.floor((x + grid.margin) / grid.dx) + grid.nx * Math.floor((y + grid.margin) / grid.dx);
    const span = opts.span ?? 0.6, nLine = Math.round(span / grid.dx);
    const offsets = Array.from({ length: 2 * nLine + 1 }, (_, q) => (q - nLine) * grid.dx);
    // tangent (-ny, nx); the 3 middle cells are the axis probe
    const line = Uint32Array.from(offsets.map((o) => cellAt(px - ny * o, py + nx * o)));
    const steps = Math.round(opts.seconds * units.stepsPerSecond);
    const levels: Record<string, number> = {}, peak: Record<string, number> = {}, peakAt: Record<string, number> = {};
    let nonFinite = 0;
    for (const level of [1, 2, 3] as const) {
      solver.reset();
      const gl = fanToGpu2d({ ...fan, level }, grid)!;
      const sh = (opts.shiftM ?? 0) / grid.dx;
      solver.setFans([{ ...gl, force: gl.force * (opts.scale ?? 1), center: [gl.center[0] + gl.normal[0] * sh, gl.center[1] + gl.normal[1] * sh] }]);
      const tail = Math.round((opts.avgS ?? 1) * units.stepsPerSecond), every = 50;
      await run(device, solver, steps - tail, 1000);
      const mean = new Float64Array(line.length);
      let n = 0;
      for (let s = 0; s < tail; s += every) {
        await run(device, solver, every);
        const f = await solver.readCells(line);
        for (let q = 0; q < line.length; q++) mean[q] += Math.hypot(f[4 * q], f[4 * q + 1]) * units.uScale;
        n++;
      }
      for (let q = 0; q < line.length; q++) mean[q] /= n;
      levels[level] = +((mean[nLine - 1] + mean[nLine] + mean[nLine + 1]) / 3).toFixed(3);
      let best = 0;
      for (let q = 0; q < line.length; q++) if (grid.cellType[line[q]] === CellType.FLUID && mean[q] > mean[best]) best = q;
      peak[level] = +mean[best].toFixed(3);
      peakAt[level] = +offsets[best].toFixed(3);
      nonFinite += scan(grid, await solver.readField()).nonFinite;
    }
    solver.destroy();
    const seg = segmentCells(g0);
    const fluidCells = seg.filter(([a, b]) => grid.cellType[a + grid.nx * b] === CellType.FLUID).length;
    return { dx: grid.dx, wall, fanPos: fan.pos, center: g0.center, segmentCells: seg.length, fluidCells, force: AIRCON_FORCE_2D, levels, peak, peakAt, nonFinite };
  },
});
window.gpuReady = true;
