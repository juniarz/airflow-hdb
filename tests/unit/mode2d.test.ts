import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { voxelize } from '../../src/plan/voxelize';
import { rasterize2d } from '../../src/sim2d/rasterize2d';
import { heightToK, sliceRow } from '../../src/sim/stats';
import { canPlaceFan } from '../../src/ui/fans';
import { modeLabel, openingStrip2d, solidAtHeight } from '../../src/render/view2d';
import { gridMode, unitsFor } from '../../src/sim/active';

const plan = validateFloorplan(raw);
const op = (id: string) => plan.openings.find((o) => o.id === id)!;

describe('2D grid helpers', () => {
  const g2 = rasterize2d(plan, 0.05, 3, 1.1);
  const g3 = voxelize(plan, 0.2, 3);

  test('sliceRow: the one layer in 2D, heightToK in 3D', () => {
    expect(sliceRow(g2, 1.1)).toBe(0);
    expect(sliceRow(g2, 2.4)).toBe(0);
    expect(sliceRow(g3, 1.1)).toBe(heightToK(g3, 1.1));
  });

  test('gridMode and units: 2D grids use makeUnits2d (dt 0.5 ms at 5 cm)', () => {
    expect(gridMode(g2)).toBe('2d');
    expect(gridMode(g3)).toBe('3d');
    expect(unitsFor(g2).dt).toBeCloseTo(5e-4, 12);
    expect(unitsFor(g3).uScale).toBeCloseTo(50, 9);
  });

  test('canPlaceFan on a 2D grid tests the one layer, whatever the hub height', () => {
    expect(canPlaceFan('standing', [10.6, 4.5], plan, g2).ok).toBe(true);
    expect(canPlaceFan('ceiling', [10.6, 4.5], plan, g2).ok).toBe(true);
    expect(canPlaceFan('aircon', [2.9, 2.0], plan, g2).ok).toBe(true);
    expect(canPlaceFan('standing', [-1.5, -1.5], plan, g2).ok).toBe(false);
  });
});

describe('2D view helpers', () => {
  test('solidAtHeight: outside the sill-to-head band (sill <= z < head is open)', () => {
    expect(solidAtHeight(op('G-YARD-1'), 1.1)).toBe(true);
    expect(solidAtHeight(op('G-YARD-1'), 1.6)).toBe(false);
    expect(solidAtHeight(op('W-LD-S-1'), 0.5)).toBe(true);
    expect(solidAtHeight(op('W-LD-S-1'), 1.0)).toBe(false);
    expect(solidAtHeight(op('D-MAIN'), 0.5)).toBe(false);
  });

  test('openingStrip2d: centre on the wall line at the opening middle, length = width, across = wall thickness', () => {
    const o = op('W-LD-S-2');
    const w = plan.walls.find((x) => x.id === o.wallId)!;
    const s = openingStrip2d(plan, o);
    expect(s.length).toBeCloseTo(o.width, 9);
    expect(s.thickness).toBeCloseTo(w.thickness, 9);
    const len = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
    const t = o.offset + o.width / 2;
    expect(s.center[0]).toBeCloseTo(w.a[0] + ((w.b[0] - w.a[0]) * t) / len, 9);
    expect(s.center[1]).toBeCloseTo(w.a[1] + ((w.b[1] - w.a[1]) * t) / len, 9);
    expect(Math.hypot(...s.along)).toBeCloseTo(1, 9);
  });

  test('modeLabel', () => {
    expect(modeLabel('2d', 0.05, 1.1)).toBe('2D · 5 cm · z 1.1 m');
    expect(modeLabel('2d', 0.025, 0.5)).toBe('2D · 2.5 cm · z 0.5 m');
    expect(modeLabel('3d', 0.1, 1.1)).toBe('3D');
  });
});
