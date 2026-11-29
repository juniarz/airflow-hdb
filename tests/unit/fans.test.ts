import { describe, expect, test } from 'vitest';
import type { Floorplan } from '../../src/plan/schema';
import { cellCenter, voxelize } from '../../src/plan/voxelize';
import { AIRCON_FORCE, FAN_FORCE, FANS_BYTES, MAX_FANS, fanToGpu, makeFan, nearestWallFace, packFans, rectCellCount } from '../../src/sim/fans';
import { canPlaceFan } from '../../src/ui/fans';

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

  test('aircon snaps to the nearest wall face within 0.5 m: hub 0.15 m off the face at 2.2 m, tilted 30 deg down', () => {
    const c30 = Math.cos(Math.PI / 6);
    // 0.4 m above S (thickness 0.2): face at y = 0.1, hub at y = 0.25
    const a = makeFan('aircon', [2, 0.4], plan);
    expect(a.kind).toBe('aircon');
    expect(a.pos[0]).toBeCloseTo(2, 12);
    expect(a.pos[1]).toBeCloseTo(0.25, 12);
    expect(a.pos[2]).toBeCloseTo(2.2, 12);
    expect(a.dir[0]).toBeCloseTo(0, 12);
    expect(a.dir[1]).toBeCloseTo(c30, 12);
    expect(a.dir[2]).toBeCloseTo(-0.5, 12);
    expect(Math.hypot(...a.dir)).toBeCloseTo(1, 12);
    expect(a.width).toBe(0.8);
    expect(a.height).toBe(0.15);
    expect(a.diameter).toBeUndefined();
    // below M (y = 3, thickness 0.1): face at 2.95, hub at 2.8, blowing -y
    const b = makeFan('aircon', [1.5, 2.7], plan);
    expect(b.pos[1]).toBeCloseTo(2.8, 12);
    expect(b.dir[1]).toBeCloseTo(-c30, 12);
    expect(b.dir[2]).toBeCloseTo(-0.5, 12);
    // the side follows `at`: just outside S, the hub goes outside
    expect(makeFan('aircon', [2, -0.3], plan).pos[1]).toBeCloseTo(-0.25, 12);
    // kept >= 0.4 m from the wall ends
    expect(makeFan('aircon', [0.1, 0.3], plan).pos[0]).toBeCloseTo(0.4, 12);
    expect(makeFan('aircon', [3.95, 0.3], plan).pos[0]).toBeCloseTo(3.6, 12);
    // no wall face within 0.5 m
    expect(nearestWallFace([2, 1.5], plan, 0.5)).toBeNull();
    expect(() => makeFan('aircon', [2, 1.5], plan)).toThrow();
    expect(nearestWallFace([2, 0.55], plan, 0.5)?.wall.id).toBe('S');
  });

  test('aircon fanToGpu: rectangle with a horizontal tangent along the wall, minimum half sizes', () => {
    const a = { ...makeFan('aircon', [2, 0.4], plan), level: 3 as const };
    const gpu = fanToGpu(a, g);
    expect(gpu.halfWidth).toBeCloseTo(4, 9); // 0.4 m / 0.1
    expect(gpu.halfHeight).toBeCloseTo(0.75, 9);
    expect(gpu.force).toBeGreaterThan(0);
    const t = gpu.tangent!;
    expect(Math.abs(t[0])).toBeCloseTo(1, 12);
    expect(t[1]).toBeCloseTo(0, 12);
    expect(t[2]).toBe(0);
    expect(t[0] * gpu.normal[0] + t[1] * gpu.normal[1] + t[2] * gpu.normal[2]).toBeCloseTo(0, 12);
    // at dx 0.2 the 0.15 m outlet is under one cell: half height clamps to 0.75 cells (30° tilt)
    const coarse = fanToGpu(a, voxelize(plan, 0.2));
    expect(coarse.halfHeight).toBe(0.75);
    expect(coarse.halfWidth).toBeCloseTo(2, 9);
    // the GPU outlet centre stays >= 1.5 cells off the face (S face at y = 0.1): the hub itself at dx 0.1,
    // moved to y = 0.4 at dx 0.2; height and along-wall position unchanged
    expect(gpu.center[1]).toBeCloseTo((0.25 + g.margin) / 0.1 - 0.5, 9);
    const g2 = voxelize(plan, 0.2);
    const c2 = fanToGpu(a, g2).center;
    expect(c2[1]).toBeCloseTo((0.4 + g2.margin) / 0.2 - 0.5, 9);
    expect(c2[0]).toBeCloseTo((2 + g2.margin) / 0.2 - 0.5, 9);
    expect(c2[2]).toBeCloseTo(2.2 / 0.2 + 0.5, 9);
    // other kinds are discs (halfWidth absent or 0)
    expect(fanToGpu(makeFan('standing', [1, 1], plan), g).halfWidth ?? 0).toBe(0);
  });

  test('aircon outlet always forces cells, with thrust (force x cells x dx²) = AIRCON_FORCE x 0.8 x 0.15 at any dx', () => {
    for (const dx of [0.1, 0.125, 0.15, 0.2]) {
      const gg = voxelize(plan, dx);
      for (let s = 0; s < 40; s++) {
        const at: [number, number] = [0.6 + s * 0.07, 0.3 + (s % 7) * 0.013]; // varied sub-cell offsets
        for (const level of [1, 3] as const) {
          const gpu = fanToGpu({ ...makeFan('aircon', at, plan), level }, gg);
          const cells = rectCellCount(gpu);
          expect(cells).toBeGreaterThanOrEqual(Math.round(0.8 / dx)); // >= one cell per tangent column
          expect(gpu.force * cells * dx * dx).toBeCloseTo(AIRCON_FORCE[level] * 0.8 * 0.15, 12);
        }
      }
    }
    expect(fanToGpu({ ...makeFan('aircon', [2, 0.4], plan), level: 0 }, g).force).toBe(0);
  });

  test('AIRCON_FORCE levels', () => {
    expect(AIRCON_FORCE[0]).toBe(0);
    expect(AIRCON_FORCE.length).toBe(4);
    expect(AIRCON_FORCE[1]).toBeLessThan(AIRCON_FORCE[2]);
    expect(AIRCON_FORCE[2]).toBeLessThan(AIRCON_FORCE[3]);
  });

  test('canPlaceFan aircon: needs a wall face within 0.5 m and an indoor FLUID hub cell; count limit', () => {
    expect(canPlaceFan('aircon', [2, 0.4], plan, g)).toEqual({ ok: true });
    const far = canPlaceFan('aircon', [2, 1.5], plan, g);
    expect(far.ok).toBe(false);
    if (!far.ok) expect(far.reason).toMatch(/wall/i);
    expect(canPlaceFan('aircon', [2, -0.3], plan, g).ok).toBe(false); // hub outside the flat
    const many = canPlaceFan('aircon', [2, 0.4], plan, g, MAX_FANS);
    expect(many.ok).toBe(false);
  });

  test('packFans: 16 x 3 vec4 after a 16-byte count header (784 B)', () => {
    expect(FANS_BYTES).toBe(784);
    const s = fanToGpu({ ...makeFan('standing', [1, 1], plan), level: 2 }, g);
    const a = fanToGpu({ ...makeFan('aircon', [2, 0.4], plan), level: 1 }, g);
    const buf = packFans([s, a]);
    expect(buf.byteLength).toBe(784);
    expect(new Uint32Array(buf, 0, 1)[0]).toBe(2);
    const f = new Float32Array(buf, 16);
    const near = (got: ArrayLike<number>, want: number[]) => want.forEach((v, n) => expect(got[n]).toBeCloseTo(v, 5));
    // disc: (center, radius), (normal, force), (0, 0, 0, 0)
    near(f.subarray(0, 12), [...s.center, s.radius, ...s.normal, s.force, 0, 0, 0, 0]);
    // rectangle: (center, halfHeight), (normal, force), (tangent, halfWidth)
    near(f.subarray(12, 24), [...a.center, a.halfHeight!, ...a.normal, a.force, ...a.tangent!, a.halfWidth!]);
    expect(() => packFans(Array(MAX_FANS + 1).fill(s))).toThrow(RangeError);
  });
});
