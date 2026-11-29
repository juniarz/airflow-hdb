import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { CellType, type Grid, openingCells, setOpening, voxelize } from '../../src/plan/voxelize';

const plan = validateFloorplan(raw);

/** D3Q19 neighbour offsets without the rest direction: 6 axis + 12 in-plane / vertical diagonals. */
export const D3Q19_NEIGHBOURS: [number, number, number][] = [];
for (let dz = -1; dz <= 1; dz++)
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const n = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
      if (n === 1 || n === 2) D3Q19_NEIGHBOURS.push([dx, dy, dz]);
    }

/**
 * Flood over indoor FLUID cells (roomId != 0) from every FLUID cell of room `from`,
 * using D3Q19 connectivity. Returns whether any cell of room `to` was reached.
 */
function connected(g: Grid, from: number, to: number): boolean {
  const { nx, ny, nz } = g;
  const seen = new Uint8Array(g.cellType.length);
  const stack: number[] = [];
  for (let c = 0; c < g.cellType.length; c++) {
    if (g.roomId[c] === from && g.cellType[c] === CellType.FLUID) { seen[c] = 1; stack.push(c); }
  }
  expect(stack.length, `room ${from} has fluid cells`).toBeGreaterThan(0);
  while (stack.length) {
    const c = stack.pop()!;
    if (g.roomId[c] === to) return true;
    const i = c % nx, j = Math.floor(c / nx) % ny, k = Math.floor(c / (nx * ny));
    for (const [di, dj, dk] of D3Q19_NEIGHBOURS) {
      const ni = i + di, nj = j + dj, nk = k + dk;
      if (ni < 0 || nj < 0 || nk < 0 || ni >= nx || nj >= ny || nk >= nz) continue;
      const n = ni + nx * (nj + ny * nk);
      if (seen[n] || g.cellType[n] !== CellType.FLUID || g.roomId[n] === 0) continue;
      seen[n] = 1;
      stack.push(n);
    }
  }
  return false;
}

const roomNum = (id: string) => plan.rooms.findIndex((r) => r.id === id) + 1;
const indoorDoors = plan.openings
  .map((o, n) => ({ o, n }))
  .filter(({ o }) => o.kind === 'door' && o.rooms[0] !== 'outside' && o.rooms[1] !== 'outside');

describe('D3Q19 neighbour set', () => {
  test('has 18 directions including in-plane and vertical diagonals', () => {
    expect(D3Q19_NEIGHBOURS.length).toBe(18);
    const has = (v: [number, number, number]) => D3Q19_NEIGHBOURS.some((d) => d.every((x, i) => x === v[i]));
    expect(has([1, 1, 0])).toBe(true); // in-plane diagonal
    expect(has([1, 0, 1])).toBe(true); // vertical diagonal
    expect(has([0, -1, 1])).toBe(true);
    expect(has([1, 1, 1])).toBe(false); // not D3Q19
  });
});

describe.each([
  [0.1, 3], [0.1, 6], [0.125, 3], [0.125, 6], [0.15, 3], [0.15, 6], [0.2, 3], [0.2, 6],
])('voxelize thin walls at dx %s, margin %s', (dx, margin) => {
  const g = voxelize(plan, dx, margin);

  test('every opening has at least one cell', () => {
    plan.openings.forEach((o, n) => expect(openingCells(g, n).length, o.id).toBeGreaterThan(0));
  });

  test('every indoor door is a real wall in the domain (D3Q19 flood)', () => {
    expect(indoorDoors.length).toBeGreaterThan(0);
    for (const { o, n } of indoorDoors) {
      // Close every other opening so the door under test is the only possible path.
      plan.openings.forEach((_, m) => setOpening(g, plan, m, false));
      const a = roomNum(o.rooms[0]), b = roomNum(o.rooms[1]);
      expect(connected(g, a, b), `${o.id} closed separates ${o.rooms.join('/')}`).toBe(false);
      setOpening(g, plan, n, true);
      expect(connected(g, a, b), `${o.id} open connects ${o.rooms.join('/')}`).toBe(true);
    }
    plan.openings.forEach((op, m) => setOpening(g, plan, m, op.initiallyOpen));
  });

  test('D-MB separates main_bed from the corridor when closed and joins them when open', () => {
    const n = plan.openings.findIndex((o) => o.id === 'D-MB');
    expect(n).toBeGreaterThanOrEqual(0);
    plan.openings.forEach((_, m) => setOpening(g, plan, m, false));
    expect(connected(g, roomNum('main_bed'), roomNum('corridor'))).toBe(false);
    setOpening(g, plan, n, true);
    expect(connected(g, roomNum('main_bed'), roomNum('corridor'))).toBe(true);
    plan.openings.forEach((op, m) => setOpening(g, plan, m, op.initiallyOpen));
  });

  test('every wall has cells', () => {
    // A wall cell is SOLID (or an opening cell) at mid height along the wall's midpoint column.
    for (const w of plan.walls) {
      const mx = (w.a[0] + w.b[0]) / 2, my = (w.a[1] + w.b[1]) / 2;
      const i0 = Math.floor((mx + margin) / dx), j0 = Math.floor((my + margin) / dx);
      let found = false;
      for (let dj = -1; dj <= 1 && !found; dj++)
        for (let di = -1; di <= 1 && !found; di++) {
          const c = (i0 + di) + g.nx * ((j0 + dj) + g.ny * 1);
          if (g.cellType[c] === CellType.SOLID || g.openingId[c] !== 0) found = true;
        }
      expect(found, w.id).toBe(true);
    }
  });
});
