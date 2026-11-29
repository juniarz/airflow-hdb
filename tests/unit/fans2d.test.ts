import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { makeFan, type Fan } from '../../src/sim/fans';
import { rasterize2d } from '../../src/sim2d/rasterize2d';
import { AIRCON_FORCE_2D, AIRCON_GAP_2D, FANS2D_BYTES, FAN_FORCE_2D, airconSourceCells2d, fanToGpu2d, packFans2d, segmentCells } from '../../src/sim2d/fans2d';
import { CellType } from '../../src/plan/voxelize';
import { spongeSigma2d } from '../../src/sim2d/lbm2d';

const plan = validateFloorplan(raw);

describe('fanToGpu2d', () => {
  const g = rasterize2d(plan, 0.05, 3, 1.1);

  test('standing fan: segment of the diameter across dir, centred on the hub cell', () => {
    const f: Fan = { ...makeFan('standing', [10.625, 4.525], plan), dir: [1, 0, 0], level: 3 };
    const s = fanToGpu2d(f, g)!;
    expect(s.normal).toEqual([1, 0]);
    expect(s.center[0]).toBeCloseTo((10.625 + 3) / 0.05 - 0.5, 9);
    expect(s.halfLength).toBeCloseTo(4, 9); // 0.4 m / 2 / 0.05
    const cells = segmentCells(s);
    expect(cells.length).toBe(8);
    expect(new Set(cells.map(([i]) => i)).size).toBe(1); // one cell thick
    expect(s.force).toBeCloseTo(FAN_FORCE_2D[3], 12); // ideal count 8 = actual
  });

  test('force is normalised per cell count, so thrust does not depend on sub-cell position or angle', () => {
    for (const [dir, x] of [[[1, 0, 0], 10.6], [[0.6, 0.8, 0], 10.63], [[Math.SQRT1_2, -Math.SQRT1_2, 0], 10.61]] as const) {
      const f: Fan = { ...makeFan('standing', [x, 4.5], plan), dir: [...dir], level: 2 };
      const s = fanToGpu2d(f, g)!;
      expect(s.force * segmentCells(s).length).toBeCloseTo(FAN_FORCE_2D[2] * 8, 12);
    }
  });

  test('a tilted dir uses only its horizontal projection for the normal', () => {
    const f: Fan = { ...makeFan('standing', [10.6, 4.5], plan), dir: [0.6, 0, -0.8], level: 1 };
    expect(fanToGpu2d(f, g)!.normal).toEqual([1, 0]);
  });

  test('ceiling fans and level 0 give nothing / zero force', () => {
    expect(fanToGpu2d(makeFan('ceiling', [10.6, 4.5], plan), g)).toBeNull();
    const f: Fan = { ...makeFan('standing', [10.6, 4.5], plan), level: 0 };
    expect(fanToGpu2d(f, g)!.force).toBe(0);
  });

  test('window fan spans the opening width', () => {
    const op = plan.openings.find((o) => o.id === 'W-LD-S-2')!;
    const f = makeFan('window', [0, 0], plan, op.id);
    const s = fanToGpu2d(f, g, plan)!;
    expect(s.halfLength).toBeCloseTo(op.width / 2 / 0.05, 9);
    expect(s.normal[1]).toBeCloseTo(1, 9); // inward, +y (south wall at the top of the plan)
  });

  test('aircon: 0.8 m along the wall, force x cos 30 deg', () => {
    const f = { ...makeFan('aircon', [2.5, 4.6], plan), level: 3 as const };
    const s = fanToGpu2d(f, g)!;
    expect(s.halfLength).toBeCloseTo(8, 9);
    expect(Math.abs(s.normal[1])).toBeCloseTo(1, 9);
    const n = segmentCells(s).length;
    expect(s.force * n).toBeCloseTo(AIRCON_FORCE_2D[3] * Math.cos(Math.PI / 6) * 16, 10);
  });

  test('aircon: the segment sits AIRCON_GAP_2D in front of the first clear row off the wall face', () => {
    // 0.29 m west of I-MB-B2 inside main_bed (as the 3D aircon e2e test); the face is at x = 3.187 - 0.055
    for (const dx of [0.025, 0.05, 0.1]) {
      const g2 = rasterize2d(plan, dx, 3, 0.5);
      const f = { ...makeFan('aircon', [2.9, 2.0], plan), level: 2 as const };
      const s = fanToGpu2d(f, g2)!;
      const cells = segmentCells(s);
      expect(cells.length).toBeGreaterThan(0);
      expect(cells.every(([i, j]) => g2.cellType[i + g2.nx * j] === CellType.FLUID)).toBe(true);
      expect(s.normal[0]).toBeCloseTo(-1, 9);
      const faceX = 3.187 - 0.055;
      const off = faceX - ((s.center[0] + 0.5) * dx - 3); // metres in front of the face
      expect(off).toBeGreaterThanOrEqual(AIRCON_GAP_2D - 1e-9);
      expect(off).toBeLessThanOrEqual(AIRCON_GAP_2D + dx + 1e-9);
      // the hub keeps its 3D position: the segment is centred along the wall on it
      expect((s.center[1] + 0.5) * dx - 3).toBeCloseTo(f.pos[1], 9);
    }
  });

  test('aircon source cells: FLUID segment cells of running aircons only', () => {
    const air = { ...makeFan('aircon', [2.9, 2.0], plan), level: 3 as const };
    const n = segmentCells(fanToGpu2d(air, g)!).length;
    expect(airconSourceCells2d([air], g, plan).length).toBe(n);
    expect(airconSourceCells2d([{ ...air, level: 0 }], g, plan).length).toBe(0);
    expect(airconSourceCells2d([{ ...makeFan('standing', [10.6, 4.5], plan), level: 3 }], g, plan).length).toBe(0);
    const cells = airconSourceCells2d([air, air], g, plan);
    expect(cells.length).toBe(n); // no duplicates
    expect([...cells].every((c, k, a) => k === 0 || a[k - 1] < c)).toBe(true);
  });

  test('packFans2d layout', () => {
    const buf = packFans2d([{ center: [1, 2], normal: [0, 1], halfLength: 3, force: 4 }]);
    expect(buf.byteLength).toBe(FANS2D_BYTES);
    expect(new Uint32Array(buf, 0, 1)[0]).toBe(1);
    expect(Array.from(new Float32Array(buf, 16, 8))).toEqual([1, 2, 3, 4, 0, 1, 0, 0]);
    expect(() => packFans2d(new Array(17).fill({ center: [0, 0], normal: [1, 0], halfLength: 1, force: 0 }))).toThrow();
  });
});

describe('spongeSigma2d', () => {
  test('sigmaMax on the outer ring, zero beyond the depth and for wrap grids', () => {
    const g = rasterize2d(plan, 0.1, 3, 1.1);
    const s = spongeSigma2d(g, 1.5, 0.1);
    expect(s[0]).toBeCloseTo(0.1, 6);
    expect(s[20 + g.nx * 20]).toBe(0); // 2 m in
    expect(s[5 + g.nx * 100]).toBeGreaterThan(0);
    expect(spongeSigma2d(g, 1.5, 0.1, true).every((v) => v === 0)).toBe(true);
  });
});

describe('makeUnits2d', () => {
  test('half the 3D lattice velocity: dt 0.5 ms and 2000 steps/s at 5 cm', async () => {
    const { makeUnits2d, U_MAX_LAT_2D } = await import('../../src/sim2d/units2d');
    const u = makeUnits2d(0.05);
    expect(U_MAX_LAT_2D).toBe(0.05);
    expect(u.dt).toBeCloseTo(5e-4, 12);
    expect(u.stepsPerSecond).toBeCloseTo(2000, 6);
    expect(u.uScale).toBeCloseTo(100, 9);
  });
});
