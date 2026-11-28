import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { CellType, idx, voxelize, type Grid } from '../../src/plan/voxelize';
import { LbmSolver } from '../../src/sim/lbm';
import { makeUnits } from '../../src/sim/units';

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

/** Step in chunks so no single submit runs long enough to trip a GPU watchdog. */
async function run(device: GPUDevice, solver: LbmSolver, steps: number, chunk = 200) {
  for (let done = 0; done < steps; done += chunk) {
    solver.step(Math.min(chunk, steps - done));
    await device.queue.onSubmittedWorkDone();
  }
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

  async rest() {
    const device = await getDevice();
    const grid = voxelize(validateFloorplan(raw), 0.1);
    const solver = await LbmSolver.create(device, grid, { units: makeUnits(0.1) });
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
      nx: grid.nx, ny: grid.ny, nz: grid.nz, t: solver.t,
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
};
window.gpuReady = true;
