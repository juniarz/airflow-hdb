import type { SimMode } from '../config';
import { composeCellTypes } from '../plan/compose';
import type { Block } from '../plan/furniture';
import type { Floorplan } from '../plan/schema';
import type { Grid } from '../plan/voxelize';
import { airconSourceCells2d, fanToGpu2d, type FanGpu2D } from '../sim2d/fans2d';
import { LbmSolver2D } from '../sim2d/lbm2d';
import { compose2d, type Grid2D } from '../sim2d/rasterize2d';
import { makeUnits2d } from '../sim2d/units2d';
import { fanToGpu, type Fan } from './fans';
import { LbmSolver } from './lbm';
import { Tracer } from './tracer';
import { makeUnits, type Units } from './units';

/**
 * The one simulation that runs at a time (spec §3: "only one solver runs at a time"): the 3D D3Q19 solver
 * on a voxelized grid, or the 2D D2Q9 solver on a one-layer plan slice (nz = 1, see rasterize2d). The
 * mode follows from the grid. Both solvers share the API the app uses (step, setWind, setCellTypes,
 * readCells, readSlice, reset, destroy and the field / types / sponge buffers); fans, cell-type
 * composition and the tracer's sources differ, and go through here.
 *
 * Units in 2D: velocities are m/s as in 3D. A 2D "flow" through an opening (openingFlows over the one
 * layer, divided by dx) is m²/s per metre of height, not m³/s, so ACH has no meaning in 2D and is hidden;
 * the 2D stats are only mean speed and Cool %.
 */
export type Solver = LbmSolver | LbmSolver2D;

export const gridMode = (g: Grid): SimMode => (g.nz === 1 ? '2d' : '3d');

/** makeUnits2d for a 2D grid (half the lattice velocity, dt 0.5 ms at 5 cm), makeUnits in 3D. */
export const unitsFor = (g: Grid): Units => (gridMode(g) === '2d' ? makeUnits2d(g.dx) : makeUnits(g.dx));

export interface ActiveSim {
  readonly mode: SimMode;
  readonly grid: Grid;
  readonly units: Units;
  readonly solver: Solver;
  readonly tracer: Tracer;
  /** The fans' forcing on the solver and the running aircons' tracer sources. Ceiling fans do nothing in 2D. */
  setFans(fans: readonly Fan[]): void;
  /** The cell types for these openings and furniture (composeCellTypes; compose2d's height rule in 2D). */
  compose(open: Record<string, boolean>, furniture: readonly Block[]): Uint8Array;
  /** Frees the tracer and the solver. Call only when no GPU work using them is in flight. */
  destroy(): void;
}

export async function createActiveSim(device: GPUDevice, plan: Floorplan, g: Grid): Promise<ActiveSim> {
  const mode = gridMode(g);
  const units = unitsFor(g);
  if (mode === '2d') {
    const g2 = g as Grid2D;
    const solver = await LbmSolver2D.create(device, g2, { units });
    const tracer = await Tracer.create(device, g2, solver, units);
    return {
      mode, grid: g2, units, solver, tracer,
      setFans(fans) {
        // window fans need `plan` for the opening width
        solver.setFans(fans.map((f) => fanToGpu2d(f, g2, plan)).filter((f): f is FanGpu2D => f !== null));
        tracer.setSourceCells(airconSourceCells2d(fans, g2, plan));
      },
      compose: (open, furniture) => compose2d(g2, plan, open, furniture),
      destroy() { tracer.destroy(); solver.destroy(); },
    };
  }
  const solver = await LbmSolver.create(device, g, { units });
  const tracer = await Tracer.create(device, g, solver, units);
  return {
    mode, grid: g, units, solver, tracer,
    setFans(fans) {
      const gpu = fans.map((f) => fanToGpu(f, g));
      solver.setFans(gpu);
      tracer.setSources(gpu); // running aircon outlets release cool air
    },
    compose: (open, furniture) => composeCellTypes(g, plan, open, furniture),
    destroy() { tracer.destroy(); solver.destroy(); },
  };
}
