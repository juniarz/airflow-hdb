import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { CellType, openingCells, setOpening, voxelize } from '../../src/plan/voxelize';
import { seedCellsEverywhere, seedCellsFromOpening, streakCells } from '../../src/render/particles';
import { glyphArrow, glyphSites } from '../../src/render/glyphs';

const plan = validateFloorplan(raw);
const g = voxelize(plan, 0.125);
const oB2 = plan.openings.findIndex((o) => o.id === 'W-B2-S-2');
const oShelter = plan.openings.findIndex((o) => o.id === 'D-SHELTER');

describe('particle seeds', () => {
  test('everywhere: indoor FLUID cells only', () => {
    const s = seedCellsEverywhere(g);
    expect(s.length).toBeGreaterThan(1000);
    for (const c of s) {
      expect(g.cellType[c]).toBe(CellType.FLUID);
      expect(g.roomId[c]).not.toBe(0);
    }
  });

  test('from opening: the open window gives its FLUID cells; a closed door gives none', () => {
    const s = seedCellsFromOpening(g, oB2);
    expect(s.length).toBeGreaterThan(0);
    const all = new Set(openingCells(g, oB2));
    for (const c of s) {
      expect(all.has(c)).toBe(true);
      expect(g.cellType[c]).toBe(CellType.FLUID);
    }
    expect(seedCellsFromOpening(g, oShelter).length).toBe(0); // closed initially
    const gg = voxelize(plan, 0.125);
    setOpening(gg, plan, oB2, false);
    expect(seedCellsFromOpening(gg, oB2).length).toBe(0);
  });

  test('streak factor gives 0.3 m at 2 m/s', () => {
    const uScale = 62.5; // 12.5 cm: 5 m/s <-> 0.08? any value: the length is independent of it
    const k = streakCells(g.dx, uScale);
    const uLat = 2 / uScale;
    expect(uLat * k * g.dx).toBeCloseTo(0.3, 6);
  });
});

describe('glyphs', () => {
  test('sites every 0.5 m over the domain', () => {
    const s = glyphSites(g, 0.5);
    const ex = Math.floor((g.nx * g.dx) / 0.5), ey = Math.floor((g.ny * g.dx) / 0.5);
    expect(s.length).toBe(ex * ey);
    for (const c of s) expect(c).toBeLessThan(g.nx * g.ny);
    // neighbouring sites 0.5 m (4 cells at 12.5 cm) apart along x
    expect(s[1] - s[0]).toBe(4);
  });

  test('arrow: hidden below 0.05 m/s, length capped at 0.4 m, direction in world axes', () => {
    expect(glyphArrow(0.04 / 50, 0, 0, 50)).toBeNull();
    const a = glyphArrow(0, 1 / 50, 0, 50)!; // 1 m/s along plan +y -> world +z
    expect(a.dir).toEqual([0, 0, 1]);
    expect(a.speed).toBeCloseTo(1);
    expect(a.length).toBeGreaterThan(0.05);
    expect(a.length).toBeLessThanOrEqual(0.4);
    expect(glyphArrow(5 / 50, 0, 0, 50)!.length).toBeCloseTo(0.4);
    const up = glyphArrow(0, 0, 1 / 50, 50)!; // plan z (up) -> world +y
    expect(up.dir).toEqual([0, 1, 0]);
  });
});
