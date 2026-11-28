import { describe, expect, test } from 'vitest';
import type { Floorplan } from '../../src/plan/schema';
import { cellCenter, voxelize } from '../../src/plan/voxelize';
import { FAN_FORCE, fanToGpu, makeFan } from '../../src/sim/fans';

// One 4 x 3 m room A above a wall along y = 0 (drawn +x). W1 sits in that wall, from outside into A;
// a second room B above A (wall along y = 3) holds the internal opening D.
const plan: Floorplan = {
  ceiling: 2.6,
  northAngleDeg: 180,
  walls: [
    { id: 'S', a: [0, 0], b: [4, 0], thickness: 0.2, structural: true, exterior: true },
    { id: 'M', a: [4, 3], b: [0, 3], thickness: 0.1, structural: false, exterior: false },
  ],
  openings: [
    { id: 'W1', kind: 'window', wallId: 'S', offset: 1, width: 1.2, sill: 1.0, head: 2.1, openFraction: 1, initiallyOpen: true, rooms: ['outside', 'A'] },
    { id: 'W2', kind: 'window', wallId: 'S', offset: 2.5, width: 0.6, sill: 1.6, head: 2.1, openFraction: 1, initiallyOpen: true, rooms: ['A', 'outside'] },
    { id: 'D', kind: 'door', wallId: 'M', offset: 1, width: 0.8, sill: 0, head: 2.1, openFraction: 1, initiallyOpen: true, rooms: ['B', 'A'] },
  ],
  rooms: [
    { id: 'A', name: 'A', polygon: [[0, 0], [4, 0], [4, 3], [0, 3]] },
    { id: 'B', name: 'B', polygon: [[0, 3], [4, 3], [4, 6], [0, 6]] },
  ],
};
const g = voxelize(plan, 0.1);

describe('fans', () => {
  test('FAN_FORCE levels', () => {
    expect(FAN_FORCE[0]).toBe(0);
    expect(FAN_FORCE.length).toBe(4);
    expect(FAN_FORCE[1]).toBeLessThan(FAN_FORCE[2]);
    expect(FAN_FORCE[2]).toBeLessThan(FAN_FORCE[3]);
  });

  test('ceiling fan dir is (0,0,-1), hub 2.3 m, radius 6 cells at dx 0.1', () => {
    const f = makeFan('ceiling', [2, 1.5], plan);
    expect(f.kind).toBe('ceiling');
    expect(f.dir).toEqual([0, 0, -1]);
    expect(f.pos[0]).toBeCloseTo(2, 12);
    expect(f.pos[1]).toBeCloseTo(1.5, 12);
    expect(f.pos[2]).toBeCloseTo(2.3, 12);
    const gpu = fanToGpu(f, g);
    expect(gpu.radius).toBeCloseTo(6, 9);
    expect(gpu.normal).toEqual([0, 0, -1]);
  });

  test('standing fan: hub 1.0 m, radius 2 cells, default +x, caller may override dir', () => {
    const f = makeFan('standing', [1, 1], plan);
    expect(f.pos).toEqual([1, 1, 1.0]);
    expect(f.dir).toEqual([1, 0, 0]);
    expect(fanToGpu(f, g).radius).toBeCloseTo(2, 9);
    const back = fanToGpu({ ...f, dir: [-1, 0, 0] }, g);
    expect(back.normal).toEqual([-1, 0, 0]);
  });

  test('window fan sits at opening centre with radius from min(width, head - sill)', () => {
    const f = makeFan('window', [0, 0], plan, 'W1');
    expect(f.openingId).toBe('W1');
    expect(f.pos[0]).toBeCloseTo(1.6, 12);
    expect(f.pos[1]).toBeCloseTo(0, 12);
    expect(f.pos[2]).toBeCloseTo(1.55, 12);
    expect(f.dir[0]).toBeCloseTo(0, 12);
    expect(f.dir[1]).toBeCloseTo(1, 12); // outside (y < 0) -> room A
    expect(fanToGpu(f, g).radius).toBeCloseTo(0.55 / 0.1, 9); // min(1.2, 1.1) / 2

    // rooms listed the other way round: still points inward
    const f2 = makeFan('window', [0, 0], plan, 'W2');
    expect(f2.pos[0]).toBeCloseTo(2.8, 12);
    expect(f2.pos[2]).toBeCloseTo(1.85, 12);
    expect(f2.dir[1]).toBeCloseTo(1, 12);
    expect(fanToGpu(f2, g).radius).toBeCloseTo(0.25 / 0.1, 9); // min(0.6, 0.5) / 2

    // internal opening: toward rooms[1] = A (y < 3)
    const f3 = makeFan('window', [0, 0], plan, 'D');
    expect(f3.pos[0]).toBeCloseTo(2.6, 12); // wall M runs from x = 4 to 0
    expect(f3.pos[1]).toBeCloseTo(3, 12);
    expect(f3.dir[1]).toBeCloseTo(-1, 12);

    expect(() => makeFan('window', [0, 0], plan)).toThrow();
    expect(() => makeFan('window', [0, 0], plan, 'nope')).toThrow();
  });

  test('fanToGpu converts plan metres to cell coordinates', () => {
    // A fan at a cell centre maps to that cell's integer coordinates.
    for (const [i, j, k] of [[40, 35, 11], [0, 0, 1], [17, 52, 23]]) {
      const [x, y, z] = cellCenter(g, i, j, k);
      const f = { ...makeFan('standing', [x, y], plan), pos: [x, y, z] as [number, number, number], level: 3 as const };
      const gpu = fanToGpu(f, g);
      expect(gpu.center[0]).toBeCloseTo(i, 9);
      expect(gpu.center[1]).toBeCloseTo(j, 9);
      expect(gpu.center[2]).toBeCloseTo(k, 9);
      expect(gpu.force).toBe(FAN_FORCE[3]);
    }
    // hub 1.0 m at dx 0.1 lies on cell k = 10.5 (between centres 0.95 and 1.05)
    expect(fanToGpu(makeFan('standing', [0, 0], plan), g).center[2]).toBeCloseTo(10.5, 9);
    // normal is normalised; level 0 gives zero force
    const f = { ...makeFan('standing', [1, 1], plan), dir: [3, 4, 0] as [number, number, number], level: 0 as const };
    const gpu = fanToGpu(f, g);
    expect(gpu.normal[0]).toBeCloseTo(0.6, 12);
    expect(gpu.normal[1]).toBeCloseTo(0.8, 12);
    expect(gpu.force).toBe(0);
  });
});
