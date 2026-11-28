import { describe, expect, test } from 'vitest';
import type { Floorplan } from '../../src/plan/schema';
import { CellType, voxelize } from '../../src/plan/voxelize';
import { setOpening } from '../../src/plan/voxelize';
import { makeUnits } from '../../src/sim/units';
import { buildFluxSamples, buildInterfaceSamples, heightToK, interfaceFlows, interfaceIndices, openingFlows, roomStats, sampleIndices } from '../../src/sim/stats';

// Two 2 x 2 m rooms A | B split by a vertical wall at x = 2 (drawn bottom-to-top, so its perpendicular
// (-uy, ux) points toward -x, i.e. AWAY from rooms[1] = B: the normal must be flipped).
const plan: Floorplan = {
  ceiling: 2.6,
  northAngleDeg: 180,
  walls: [{ id: 'W', a: [2, 0], b: [2, 2], thickness: 0.2, structural: false, exterior: false }],
  openings: [{
    id: 'D', kind: 'door', wallId: 'W', offset: 0.5, width: 1, sill: 0, head: 1,
    openFraction: 1, initiallyOpen: true, rooms: ['A', 'B'],
  }],
  rooms: [
    { id: 'A', name: 'A', polygon: [[0, 0], [2, 0], [2, 2], [0, 2]] },
    { id: 'B', name: 'B', polygon: [[2, 0], [4, 0], [4, 2], [2, 2]] },
  ],
};
const dx = 0.1;
const u = makeUnits(dx);

function uniform(samples: ReturnType<typeof buildFluxSamples>, uxMs: number, rho = 1) {
  const n = sampleIndices(samples).length;
  const a = new Float32Array(4 * n);
  for (let c = 0; c < n; c++) { a[4 * c] = uxMs / u.uScale; a[4 * c + 3] = rho; }
  return a;
}

describe('stats', () => {
  test('sample normal points from rooms[0] to rooms[1]', () => {
    const g = voxelize(plan, dx);
    const [s] = buildFluxSamples(plan, g);
    expect(s.normal[0]).toBeCloseTo(1);
    expect(s.normal[1]).toBeCloseTo(0);
    expect(s.normal[2]).toBe(0);
    // single layer of 10 x 10 cells even though the wall is two cells thick
    expect(s.cells.length).toBe(100);
    // rooms swapped -> normal flips
    const sw = { ...plan, openings: [{ ...plan.openings[0], rooms: ['B', 'A'] as [string, string] }] };
    expect(buildFluxSamples(sw, g)[0].normal[0]).toBeCloseTo(-1);
  });

  test("normal toward 'outside' points at the side that is in no room", () => {
    const p: Floorplan = { ...plan, rooms: [plan.rooms[0]], openings: [{ ...plan.openings[0], rooms: ['A', 'outside'] }] };
    expect(buildFluxSamples(p, voxelize(p, dx))[0].normal[0]).toBeCloseTo(1);
    const q: Floorplan = { ...plan, rooms: [plan.rooms[1]], openings: [{ ...plan.openings[0], rooms: ['outside', 'B'] }] };
    expect(buildFluxSamples(q, voxelize(q, dx))[0].normal[0]).toBeCloseTo(1);
  });

  test('uniform 1 m/s through a 1 m^2 open opening -> flow ~ 1 m³/s', () => {
    const g = voxelize(plan, dx);
    const s = buildFluxSamples(plan, g);
    const f = openingFlows(s, uniform(s, 1), u, g);
    expect(f[0]).toBeCloseTo(1, 5);
    const back = openingFlows(s, uniform(s, -1), u, g);
    expect(back[0]).toBeCloseTo(-1, 5);
  });

  test('closed opening flow is 0', () => {
    const g = voxelize(plan, dx);
    const s = buildFluxSamples(plan, g);
    setOpening(g, plan, 0, false);
    expect(openingFlows(s, uniform(s, 1), u, g)[0]).toBe(0);
  });

  test('ACH = inflow*3600/volume; rating thresholds 5 and 20', () => {
    const g = voxelize(plan, dx);
    const vol = 4 * 2.6;
    const slice = new Float32Array(g.nx * g.ny * 4);
    const stat = (flow: number) => roomStats(plan, g, new Float64Array([flow]), slice, 5, u);
    // flow A -> B: room B gains it
    let [a, b] = stat(0.01);
    expect(b.ach).toBeCloseTo((0.01 * 3600) / vol, 9);
    expect(a.ach).toBe(0);
    expect(b.rating).toBe('stuffy'); // 3.46
    ([a, b] = stat(-0.01));
    expect(a.ach).toBeCloseTo((0.01 * 3600) / vol, 9);
    expect(stat(-0.02)[0].rating).toBe('ok'); // 6.9
    expect(stat(-0.2)[0].rating).toBe('breezy'); // 69
    // boundaries: exactly 5 and 20 are ok
    expect(stat((5 * vol) / 3600)[1].rating).toBe('ok');
    expect(stat((20 * vol) / 3600)[1].rating).toBe('ok');
  });

  test('meanSpeed ignores SOLID cells', () => {
    const g = voxelize(plan, dx);
    const slice = new Float32Array(g.nx * g.ny * 4);
    const k = 5;
    const plane = g.nx * g.ny;
    // every B fluid cell has speed 0.02 lattice
    for (let c = 0; c < plane; c++) {
      const cell = c + k * plane;
      if (g.roomId[cell] === 2 && g.cellType[cell] === CellType.FLUID) slice[4 * c] = 0.02;
    }
    // poison one cell of B as SOLID to prove it is skipped
    for (let c = 0; c < plane; c++) {
      const cell = c + k * plane;
      if (g.roomId[cell] === 2 && g.cellType[cell] === CellType.FLUID) { g.cellType[cell] = CellType.SOLID; slice[4 * c] = 50; break; }
    }
    const [, b] = roomStats(plan, g, new Float64Array([0]), slice, k, u);
    expect(b.meanSpeed).toBeCloseTo(0.02 * u.uScale, 6);
  });

  test('room with no cells or zero volume does not divide by zero', () => {
    const empty: Floorplan = { ...plan, rooms: [...plan.rooms, { id: 'Z', name: 'Z', polygon: [[0, 0], [1, 0], [2, 0]] }] };
    const g = voxelize(empty, dx);
    const r = roomStats(empty, g, new Float64Array([0]), new Float32Array(g.nx * g.ny * 4), 5, u);
    expect(Number.isFinite(r[2].ach)).toBe(true);
    expect(Number.isFinite(r[2].meanSpeed)).toBe(true);
  });

  test('open room-to-room boundary without an Opening carries inflow into the receiving room', () => {
    const open: Floorplan = { ...plan, walls: [], openings: [] };
    const g = voxelize(open, dx);
    const faces = buildInterfaceSamples(open, g);
    expect(faces.length).toBe(1);
    const area = faces[0].a.length * dx * dx;
    expect(area).toBeCloseTo(2 * 2.6, 6); // 20 columns x 26 layers
    const n = interfaceIndices(faces).length;
    const gathered = new Float32Array(4 * n);
    for (let c = 0; c < n; c++) { gathered[4 * c] = 1 / u.uScale; gathered[4 * c + 3] = 1; } // 1 m/s toward +x
    const flows = interfaceFlows(faces, gathered, u);
    expect(flows[0]).toBeCloseTo(area, 6);
    const stats = roomStats(open, g, new Float64Array(0), new Float32Array(g.nx * g.ny * 4), 5, u, faces, flows);
    expect(stats[1].ach).toBeCloseTo((area * 3600) / (4 * 2.6), 2);
    expect(stats[0].ach).toBe(0);
  });

  test('heightToK clamps and maps 1.1 m to row 12 (centre 1.15 m)', () => {
    const g = voxelize(plan, dx);
    expect(heightToK(g, 1.1)).toBe(12);
    expect(heightToK(g, 0.5)).toBe(6);
    expect(heightToK(g, -3)).toBe(1);
    expect(heightToK(g, 99)).toBe(g.nz - 2);
  });
});
