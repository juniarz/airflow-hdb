import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { CellType, idx, voxelize } from '../../src/plan/voxelize';
import { C, W, wgslConstants } from '../../src/sim/d3q19';
import { makeUnits } from '../../src/sim/units';
import { assignWindBoundaries, windVectorPlan } from '../../src/sim/boundaries';

const plan = validateFloorplan(raw);
const north = plan.northAngleDeg;
const fresh = () => voxelize(plan, 0.1);

describe('d3q19', () => {
  test('opposites: C[i+1] = -C[i] for odd i', () => {
    expect(C.length).toBe(19);
    for (let i = 1; i < 19; i += 2) {
      expect(C[i + 1]).toEqual(C[i].map((v) => (v === 0 ? 0 : -v)));
    }
  });

  test('moments: sum W = 1; sum W c_a c_b = delta_ab/3', () => {
    expect(W.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    for (let a = 0; a < 3; a++) {
      for (let b = 0; b < 3; b++) {
        const s = W.reduce((acc, w, i) => acc + w * C[i][a] * C[i][b], 0);
        expect(s).toBeCloseTo(a === b ? 1 / 3 : 0, 12);
      }
    }
  });

  test('wgslConstants has 19 entries each for C and W', () => {
    const s = wgslConstants();
    expect(s).toContain('const C = array<vec3<i32>, 19>(');
    expect(s).toContain('const W = array<f32, 19>(');
    expect((s.match(/vec3<i32>\(-?\d/g) ?? []).length).toBe(19);
    const wBody = s.slice(s.indexOf('const W'));
    expect((wBody.match(/\d\.\d+/g) ?? []).length).toBe(19);
  });
});

describe('units', () => {
  test('makeUnits(0.1): dt 0.002, uScale 50, stepsPerSecond 500, tau0 ~ 0.500009', () => {
    const u = makeUnits(0.1);
    expect(u.dt).toBeCloseTo(0.002, 12);
    expect(u.uScale).toBeCloseTo(50, 9);
    expect(u.stepsPerSecond).toBeCloseTo(500, 9);
    expect(u.tau0).toBeCloseTo(0.500009, 6);
  });
});

describe('windVectorPlan', () => {
  test('wind from 225 (SW), north 180 -> [-0.7071, 0.7071]', () => {
    const [x, y] = windVectorPlan(225, north);
    expect(x).toBeCloseTo(-0.7071, 4);
    expect(y).toBeCloseTo(0.7071, 4);
  });
  test('wind from 45 (NE) -> [0.7071, -0.7071]', () => {
    const [x, y] = windVectorPlan(45, north);
    expect(x).toBeCloseTo(0.7071, 4);
    expect(y).toBeCloseTo(-0.7071, 4);
  });
  test('wind from 180 (S) -> [0, 1]', () => {
    const [x, y] = windVectorPlan(180, north);
    expect(x).toBeCloseTo(0, 6);
    expect(y).toBeCloseTo(1, 6);
  });
});

describe('assignWindBoundaries', () => {
  test('SW wind: x=nx-1 face and y=0 face INLET, x=0 and y=ny-1 OUTLET', () => {
    const g = fresh();
    assignWindBoundaries(g, windVectorPlan(225, north));
    const k = 10;
    expect(g.cellType[idx(g, g.nx - 1, 70, k)]).toBe(CellType.INLET);
    expect(g.cellType[idx(g, 70, 0, k)]).toBe(CellType.INLET);
    expect(g.cellType[idx(g, 0, 70, k)]).toBe(CellType.OUTLET);
    expect(g.cellType[idx(g, 70, g.ny - 1, k)]).toBe(CellType.OUTLET);
  });

  test('pure S wind: y=0 INLET, y=ny-1 OUTLET, x faces INLET (tangential)', () => {
    const g = fresh();
    assignWindBoundaries(g, windVectorPlan(180, north));
    const k = 10;
    expect(g.cellType[idx(g, 70, 0, k)]).toBe(CellType.INLET);
    expect(g.cellType[idx(g, 70, g.ny - 1, k)]).toBe(CellType.OUTLET);
    expect(g.cellType[idx(g, 0, 70, k)]).toBe(CellType.INLET);
    expect(g.cellType[idx(g, g.nx - 1, 70, k)]).toBe(CellType.INLET);
  });

  test('slab layers k=0, nz-1 never change', () => {
    const g = fresh();
    const before = g.cellType.slice();
    const changed = assignWindBoundaries(g, windVectorPlan(225, north));
    const layer = g.nx * g.ny;
    for (let n = 0; n < layer; n++) {
      expect(g.cellType[n]).toBe(before[n]);
      expect(g.cellType[n + layer * (g.nz - 1)]).toBe(before[n + layer * (g.nz - 1)]);
    }
    expect(changed.length).toBeGreaterThan(0);
    for (const n of changed) {
      const k = Math.floor(n / layer);
      expect(k).toBeGreaterThanOrEqual(1);
      expect(k).toBeLessThanOrEqual(g.nz - 2);
    }
  });

  test('second call with same direction returns no changes', () => {
    const g = fresh();
    const d = windVectorPlan(225, north);
    assignWindBoundaries(g, d);
    expect(assignWindBoundaries(g, d).length).toBe(0);
  });
});
