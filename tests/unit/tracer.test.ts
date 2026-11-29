import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan, type Floorplan } from '../../src/plan/schema';
import { CellType, idx, voxelize } from '../../src/plan/voxelize';
import { fanToGpu, makeFan, rectCellCount, rectCells } from '../../src/sim/fans';
import { roomCool } from '../../src/sim/stats';
import { COOL_D, diffusionCoef, sourceCells, tracerSubsteps } from '../../src/sim/tracer';
import { makeUnits } from '../../src/sim/units';
import { COOL_RGB, coolBlend } from '../../src/render/slice';

const plan = validateFloorplan(raw);

describe('tracer substeps and diffusion', () => {
  test('substeps = ceil(steps * 0.15), at least 1, so |u| <= 0.15 moves <= 1 cell per substep', () => {
    expect(tracerSubsteps(64)).toBe(10);
    expect(tracerSubsteps(1)).toBe(1);
    expect(tracerSubsteps(7)).toBe(2);
    for (const s of [1, 3, 10, 33, 64, 200]) expect((0.15 * s) / tracerSubsteps(s)).toBeLessThanOrEqual(1);
    expect(tracerSubsteps(0)).toBe(0);
  });

  test('diffusion: D dt / dx² per step, times the substep length, clamped to 1/6', () => {
    const u = makeUnits(0.1);
    expect(COOL_D).toBe(0.02);
    expect(diffusionCoef(u, 1)).toBeCloseTo((0.02 * u.dt) / 0.01, 12);
    expect(diffusionCoef(u, 6.4)).toBeCloseTo((6.4 * 0.02 * u.dt) / 0.01, 12);
    expect(diffusionCoef(u, 1e6)).toBe(1 / 6);
  });
});

describe('rectCells / sourceCells', () => {
  const g = voxelize(plan, 0.1, 3);
  const aircon = { ...makeFan('aircon', [2.9, 2.0], plan), level: 3 as const };
  const gpu = fanToGpu(aircon, g);

  test('rectCells lists exactly rectCellCount cells', () => {
    expect(rectCells(gpu)).toHaveLength(rectCellCount(gpu));
    expect(rectCellCount(gpu)).toBeGreaterThan(0);
  });

  test('aircon outlet cells that are FLUID; none when off; discs ignored', () => {
    const src = sourceCells([gpu], g);
    expect(src.length).toBeGreaterThan(0);
    expect(src.length).toBeLessThanOrEqual(rectCellCount(gpu));
    for (const c of src) expect(g.cellType[c]).toBe(CellType.FLUID);
    expect([...src]).toEqual([...new Set(src)].sort((a, b) => a - b));
    const want = rectCells(gpu).filter(([i, j, k]) => g.cellType[idx(g, i, j, k)] === CellType.FLUID).length;
    expect(src.length).toBe(want);
    expect(sourceCells([fanToGpu({ ...aircon, level: 0 }, g)], g)).toHaveLength(0);
    const standing = fanToGpu({ ...makeFan('standing', [2, 2], plan), level: 3 }, g);
    expect(sourceCells([standing], g)).toHaveLength(0);
    expect(sourceCells([standing, gpu, gpu], g)).toEqual(src); // duplicates merged
  });
});

describe('roomCool', () => {
  // Two 1 x 1 m rooms side by side, and one room too thin to hold a cell at dx 0.25.
  const p: Floorplan = {
    ceiling: 2.6,
    northAngleDeg: 180,
    walls: [{ id: 'W', a: [1, 0], b: [1, 1], thickness: 0.1, structural: false, exterior: false }],
    openings: [],
    rooms: [
      { id: 'A', name: 'A', polygon: [[0, 0], [1, 0], [1, 1], [0, 1]] },
      { id: 'B', name: 'B', polygon: [[1, 0], [2, 0], [2, 1], [1, 1]] },
      { id: 'T', name: 'T', polygon: [[5, 5], [5.01, 5], [5.01, 5.01], [5, 5.01]] },
    ],
  };
  const g = voxelize(p, 0.25, 1);
  const k = 2;
  const plane = g.nx * g.ny;

  test('mean c x 100 over each room FLUID cells of slice k; SOLID and outdoor cells ignored; empty room 0', () => {
    const c = new Float32Array(plane);
    for (let n = 0; n < plane; n++) {
      const cell = n + k * plane;
      const r = g.roomId[cell];
      if (g.cellType[cell] !== CellType.FLUID) c[n] = 7; // never counted
      else if (r === 1) c[n] = 0.5;
      else if (r === 2) c[n] = 0.1;
      else c[n] = 1; // outdoors
    }
    const out = roomCool(p, g, c, k);
    expect(out.A).toBeCloseTo(50, 4);
    expect(out.B).toBeCloseTo(10, 4);
    expect(out.T).toBe(0);
    expect(Object.keys(out).sort()).toEqual(['A', 'B', 'T']);
  });

  test('non-finite c counts as 0', () => {
    const c = new Float32Array(plane).fill(Number.NaN);
    const out = roomCool(p, g, c, k);
    expect(out.A).toBe(0);
  });
});

describe('coolBlend', () => {
  test('c = 0 keeps the base colour, c = 1 gives the cool blue, clamped outside [0, 1]', () => {
    const base: [number, number, number] = [0.9, 0.2, 0.1];
    expect(coolBlend(base, 0)).toEqual(base);
    expect(coolBlend(base, 1)).toEqual(COOL_RGB);
    expect(coolBlend(base, 2)).toEqual(COOL_RGB);
    expect(coolBlend(base, Number.NaN)).toEqual(base);
    const half = coolBlend(base, 0.5);
    for (let a = 0; a < 3; a++) expect(half[a]).toBeCloseTo((base[a] + COOL_RGB[a]) / 2, 9);
  });
});
