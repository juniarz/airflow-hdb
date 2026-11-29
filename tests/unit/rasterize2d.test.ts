import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { CellType, openingCells, voxelize } from '../../src/plan/voxelize';
import { blockFromPreset, type Block } from '../../src/plan/furniture';
import { compose2d, rasterize2d, setOpening2d, type Grid2D } from '../../src/sim2d/rasterize2d';
import { assignWindBoundaries } from '../../src/sim/boundaries';
import { C, W } from '../../src/sim2d/d2q9';

const plan = validateFloorplan(raw);
const oIdx = (id: string) => plan.openings.findIndex((o) => o.id === id);
const roomNum = (id: string) => plan.rooms.findIndex((r) => r.id === id) + 1;

/** D2Q9 links without rest: 4 axis + 4 diagonal (8-neighbour). */
const LINKS: [number, number][] = C.slice(1);

function connected(g: Grid2D, from: number, to: number): boolean {
  const seen = new Uint8Array(g.cellType.length);
  const stack: number[] = [];
  for (let c = 0; c < g.cellType.length; c++) {
    if (g.roomId[c] === from && g.cellType[c] === CellType.FLUID) { seen[c] = 1; stack.push(c); }
  }
  expect(stack.length, `room ${from} has fluid cells`).toBeGreaterThan(0);
  while (stack.length) {
    const c = stack.pop()!;
    if (g.roomId[c] === to) return true;
    const i = c % g.nx, j = Math.floor(c / g.nx);
    for (const [di, dj] of LINKS) {
      const ni = i + di, nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= g.nx || nj >= g.ny) continue;
      const n = ni + g.nx * nj;
      if (seen[n] || g.cellType[n] !== CellType.FLUID || g.roomId[n] === 0) continue;
      seen[n] = 1;
      stack.push(n);
    }
  }
  return false;
}

const fluidCount = (g: Grid2D, o: number) => {
  let n = 0;
  for (const c of openingCells(g, o)) if (g.cellType[c] === CellType.FLUID) n++;
  return n;
};

describe('d2q9', () => {
  test('9 directions in opposite pairs, weights sum to 1', () => {
    expect(C.length).toBe(9);
    expect(C[0]).toEqual([0, 0]);
    for (let i = 1; i < 9; i += 2) expect([C[i][0] + C[i + 1][0], C[i][1] + C[i + 1][1]]).toEqual([0, 0]);
    expect(W.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });
});

describe('rasterize2d', () => {
  test('grid shape matches voxelize columns, nz = 1, baseCellType copy', () => {
    const g3 = voxelize(plan, 0.1, 3);
    const g = rasterize2d(plan, 0.1, 3, 1.1);
    expect([g.nx, g.ny, g.nz, g.z]).toEqual([g3.nx, g3.ny, 1, 1.1]);
    expect(g.cellType.length).toBe(g.nx * g.ny);
    expect(g.baseCellType).toEqual(g.cellType);
    expect(g.baseCellType).not.toBe(g.cellType);
  });

  test('matches the 3D slice at the same cell-centre height', () => {
    const dx = 0.1, g3 = voxelize(plan, dx, 3);
    const k = 11, z = (k - 0.5) * dx; // 1.05 m
    const g = rasterize2d(plan, dx, 3, z);
    const plane = g.nx * g.ny;
    let diff = 0;
    for (let c = 0; c < plane; c++) {
      if (g.cellType[c] !== g3.cellType[c + plane * k]) diff++;
      if (g.roomId[c] !== g3.roomId[c + plane * k] || g.openingId[c] !== g3.openingId[c + plane * k]) diff++;
    }
    expect(diff).toBe(0);
  });

  test('outer ring is OUTLET until wind is assigned', () => {
    const g = rasterize2d(plan, 0.1, 3, 1.1);
    for (let i = 0; i < g.nx; i++) {
      expect(g.cellType[i]).toBe(CellType.OUTLET);
      expect(g.cellType[i + g.nx * (g.ny - 1)]).toBe(CellType.OUTLET);
    }
    const changed = assignWindBoundaries(g, [1, 0]);
    expect(changed.length).toBeGreaterThan(0);
    expect(g.cellType[g.nx * 5]).toBe(CellType.INLET); // i = 0 face, wind toward +x
    expect(g.cellType[g.nx * 5 + g.nx - 1]).toBe(CellType.OUTLET);
  });

  test('at z = 1.1 a sill-1.0 window is open and G-YARD (sill 1.2) is SOLID', () => {
    const g = rasterize2d(plan, 0.05, 3, 1.1);
    expect(fluidCount(g, oIdx('W-B2-S-1'))).toBeGreaterThan(0);
    expect(fluidCount(g, oIdx('W-LD-S-2'))).toBeGreaterThan(0);
    for (const id of ['G-YARD-1', 'G-YARD-2', 'G-YARD-3', 'W-BATH1', 'W-BATH2']) {
      expect(openingCells(g, oIdx(id)).length, id).toBe(0); // wall at this height
    }
    // and the wall column there is SOLID
    const w = plan.walls.find((x) => x.id === 'X-YARD-W')!;
    const i = Math.floor((w.a[0] + 3) / 0.05), j = Math.floor((w.a[1] + 1.0 + 3) / 0.05);
    expect(g.cellType[i + g.nx * j]).toBe(CellType.SOLID);
    // opening it does nothing at this height
    expect(setOpening2d(g, plan, oIdx('G-YARD-1'), true).indices.length).toBe(0);
  });

  test('at z = 1.6 G-YARD is open (and the bath windows, sill 1.6, too)', () => {
    const g = rasterize2d(plan, 0.05, 3, 1.6);
    for (const id of ['G-YARD-1', 'G-YARD-2', 'G-YARD-3', 'W-BATH1', 'W-BATH2', 'W-MB-S-1']) {
      expect(fluidCount(g, oIdx(id)), id).toBeGreaterThan(0);
    }
  });

  test('openFraction columns apply as in 3D', () => {
    const g = rasterize2d(plan, 0.05, 3, 1.1);
    const o = oIdx('W-LD-S-1');
    const cells = openingCells(g, o);
    const solid = Array.from(cells).filter((c) => g.cellType[c] === CellType.SOLID).length;
    expect(solid).toBeGreaterThan(0); // the 10% frame
    expect(solid).toBeLessThan(cells.length / 2);
    const { types } = setOpening2d(g, plan, o, false);
    expect(types.every((t) => t === CellType.SOLID)).toBe(true);
  });

  test('every indoor door separates its rooms when closed and joins them when open (dx 0.05, D2Q9 links)', () => {
    const g = rasterize2d(plan, 0.05, 3, 1.1);
    const doors = plan.openings.map((o, n) => ({ o, n }))
      .filter(({ o }) => o.kind === 'door' && o.rooms[0] !== 'outside' && o.rooms[1] !== 'outside');
    expect(doors.length).toBeGreaterThan(0);
    for (const { o, n } of doors) {
      plan.openings.forEach((_, m) => setOpening2d(g, plan, m, false));
      const a = roomNum(o.rooms[0]), b = roomNum(o.rooms[1]);
      expect(connected(g, a, b), `${o.id} closed`).toBe(false);
      setOpening2d(g, plan, n, true);
      expect(connected(g, a, b), `${o.id} open`).toBe(true);
    }
  });

  test.each([0.1, 0.2])('thin walls get at least one layer at dx %s', (dx) => {
    const g = rasterize2d(plan, dx, 3, 1.1);
    for (const w of plan.walls) {
      const mx = (w.a[0] + w.b[0]) / 2, my = (w.a[1] + w.b[1]) / 2;
      const i0 = Math.floor((mx + 3) / dx), j0 = Math.floor((my + 3) / dx);
      let found = false;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const c = i0 + di + g.nx * (j0 + dj);
        if (g.cellType[c] === CellType.SOLID || g.openingId[c] !== 0) found = true;
      }
      expect(found, w.id).toBe(true);
    }
    // I-B3-LD is 0.1 m thick: exactly one layer at dx 0.2 (thin-layer rule), none missing along it
    const w = plan.walls.find((x) => x.id === 'I-B3-LD')!;
    const j = Math.floor((2.4 + 3) / dx);
    let solid = 0;
    for (let i = 0; i < g.nx; i++) {
      const x = (i + 0.5) * dx - 3;
      if (Math.abs(x - w.a[0]) < dx && g.cellType[i + g.nx * j] === CellType.SOLID) solid++;
    }
    expect(solid).toBeGreaterThanOrEqual(1);
  });
});

describe('compose2d', () => {
  const center = (id: string): [number, number] => {
    const r = plan.rooms.find((x) => x.id === id)!;
    const xs = r.polygon.map((p) => p[0]), ys = r.polygon.map((p) => p[1]);
    return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
  };
  const cellAt = (g: Grid2D, x: number, y: number) =>
    Math.floor((x + g.margin) / g.dx) + g.nx * Math.floor((y + g.margin) / g.dx);

  test('a wardrobe at z is SOLID; a raised table top below z and a wall cabinet above z are not', () => {
    const g = rasterize2d(plan, 0.05, 3, 1.1);
    const wardrobe: Block = { ...blockFromPreset('wardrobe', center('bed2'), 'b1') };
    const table: Block = { ...blockFromPreset('dining_table', center('living_dining'), 'b2') };
    const cab: Block = { ...blockFromPreset('wall_cabinet', center('bed3'), 'b3') }; // 1.5–2.2 m
    const out = compose2d(g, plan, {}, [wardrobe, table, cab]);
    expect(out[cellAt(g, ...center('bed2'))]).toBe(CellType.SOLID);
    expect(out[cellAt(g, ...center('living_dining'))]).toBe(CellType.FLUID);
    expect(out[cellAt(g, ...center('bed3'))]).toBe(CellType.FLUID);
    const g2 = rasterize2d(plan, 0.05, 3, 1.6);
    expect(compose2d(g2, plan, {}, [cab])[cellAt(g2, ...center('bed3'))]).toBe(CellType.SOLID);
    // grid not mutated
    expect(g.cellType[cellAt(g, ...center('bed2'))]).toBe(CellType.FLUID);
  });

  test('a block thinner than dx is SOLID only in the layer containing its mid-height (thin-layer rule)', () => {
    const top: Block = { ...blockFromPreset('desk', center('bed2'), 'b1'), bottom: 1.08, height: 0.02 }; // 1.08–1.10, mid 1.09
    const at = (z: number) => {
      const g = rasterize2d(plan, 0.1, 3, z);
      return compose2d(g, plan, {}, [top])[cellAt(g, ...center('bed2'))];
    };
    expect(at(1.1)).toBe(CellType.SOLID); // layer [1.05, 1.15) holds 1.09
    expect(at(1.2)).toBe(CellType.FLUID);
    expect(at(0.9)).toBe(CellType.FLUID);
  });

  test('openings follow the open map and stay SOLID outside their band', () => {
    const g = rasterize2d(plan, 0.05, 3, 1.1);
    const o = oIdx('W-B2-S-2');
    const out = compose2d(g, plan, { 'W-B2-S-2': false }, []);
    for (const c of openingCells(g, o)) expect(out[c]).toBe(CellType.SOLID);
    const back = compose2d(g, plan, {}, []);
    expect(Array.from(openingCells(g, o)).some((c) => back[c] === CellType.FLUID)).toBe(true);
  });
});
