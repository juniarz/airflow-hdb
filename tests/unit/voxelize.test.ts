import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { polygonArea } from '../../src/plan/geometry';
import { CellType, cellCenter, idx, openingCells, setOpening, voxelize } from '../../src/plan/voxelize';

const plan = validateFloorplan(raw);
const g = voxelize(plan, 0.1);
const oi = (id: string) => plan.openings.findIndex((o) => o.id === id);

describe('voxelize', () => {
  test('grid size 186 x 152 x 28', () => {
    expect([g.nx, g.ny, g.nz]).toEqual([186, 152, 28]);
    expect(g.cellType.length).toBe(186 * 152 * 28);
  });

  test('dx 0.125 gives nz = 23', () => {
    expect(voxelize(plan, 0.125).nz).toBe(23);
  });

  test('floor/ceiling SOLID under flat, SLIP in margin', () => {
    const [i, j] = [Math.floor((4 + 3) / 0.1), Math.floor((3 + 3) / 0.1)]; // inside the flat
    expect(g.cellType[idx(g, i, j, 0)]).toBe(CellType.SOLID);
    expect(g.cellType[idx(g, i, j, g.nz - 1)]).toBe(CellType.SOLID);
    expect(g.cellType[idx(g, 5, 5, 0)]).toBe(CellType.SLIP);
    expect(g.cellType[idx(g, 5, 5, g.nz - 1)]).toBe(CellType.SLIP);
  });

  test('every opening has cells, and open state matches initiallyOpen', () => {
    plan.openings.forEach((o, n) => {
      const cells = openingCells(g, n);
      expect(cells.length, o.id).toBeGreaterThan(0);
      let fluid = 0;
      for (const c of cells) if (g.cellType[c] === CellType.FLUID) fluid++;
      if (o.initiallyOpen) expect(fluid, o.id).toBeGreaterThan(0);
      else expect(fluid, o.id).toBe(0);
    });
  });

  test('W-LD-S-2 sill 1.0: cells with centre height 0.95 not in the opening, 1.05 FLUID', () => {
    const cells = openingCells(g, oi('W-LD-S-2'));
    let low = 0, high = 0;
    for (const c of cells) {
      const k = Math.floor(c / (g.nx * g.ny));
      const i = c % g.nx;
      const j = Math.floor(c / g.nx) % g.ny;
      const z = cellCenter(g, i, j, k)[2];
      if (Math.abs(z - 0.95) < 1e-9) low++;
      if (Math.abs(z - 1.05) < 1e-9) {
        if (g.cellType[c] === CellType.FLUID) high++;
      }
    }
    expect(low).toBe(0); // 0.95 is below the sill, so not an opening cell at all
    expect(high).toBeGreaterThan(cells.length / 28);
    // the wall band at height 0.95 next to the window is SOLID
    const c0 = cells[0];
    const i = c0 % g.nx, j = Math.floor(c0 / g.nx) % g.ny;
    expect(g.cellType[idx(g, i, j, 10)]).toBe(CellType.SOLID);
    expect(g.cellType[idx(g, i, j, 11)]).toBe(CellType.FLUID);
  });

  test('removed windows W-MB-E and W-LD-W: their wall spans are solid at window height', () => {
    for (const wid of ['X-MB-E2', 'X-LD-W2']) {
      const w = plan.walls.find((x) => x.id === wid)!;
      let checked = 0;
      for (const t of [0.1, 0.3, 0.5, 0.7, 0.9]) {
        const x = w.a[0] + t * (w.b[0] - w.a[0]), y = w.a[1] + t * (w.b[1] - w.a[1]);
        const i = Math.floor((x + 3) / 0.1), j = Math.floor((y + 3) / 0.1);
        for (let k = 1; k <= g.nz - 2; k++) {
          const c = idx(g, i, j, k);
          expect(g.cellType[c], `${wid} t=${t} k=${k}`).toBe(CellType.SOLID);
          expect(g.openingId[c], `${wid} t=${t} k=${k}`).toBe(0);
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(0);
    }
  });

  test('openFraction 0.9 leaves about 10% of window columns SOLID (W-BATH1, an unsplit window)', () => {
    const n = oi('W-BATH1');
    const cells = openingCells(g, n);
    let solid = 0;
    for (const c of cells) if (g.cellType[c] === CellType.SOLID) solid++;
    const frac = solid / cells.length;
    expect(frac).toBeGreaterThan(0.07);
    expect(frac).toBeLessThan(0.14);
  });

  test('openFraction applies within each panel: each W-LD-S panel is open from its own start, closed at its far end', () => {
    for (const p of [1, 2, 3, 4]) {
      const o = plan.openings[oi(`W-LD-S-${p}`)];
      const cells = openingCells(g, oi(o.id));
      let maxFluidX = -Infinity, minSolidX = Infinity, solid = 0;
      for (const c of cells) {
        const i = c % g.nx, j = Math.floor(c / g.nx) % g.ny, k = Math.floor(c / (g.nx * g.ny));
        const x = cellCenter(g, i, j, k)[0];
        if (g.cellType[c] === CellType.SOLID) { solid++; minSolidX = Math.min(minSolidX, x); }
        else maxFluidX = Math.max(maxFluidX, x);
      }
      expect(solid, o.id).toBeGreaterThan(0);
      expect(solid / cells.length, o.id).toBeLessThan(0.25);
      expect(minSolidX, o.id).toBeGreaterThan(maxFluidX); // X-LD-N runs +x from its a end
    }
  });

  test("setOpening returns exactly that opening's cells and flips their type", () => {
    const n = oi('D-BATH1');
    const cells = openingCells(g, n);
    const r = setOpening(g, plan, n, true);
    expect(Array.from(r.indices)).toEqual(Array.from(cells));
    expect(r.types.length).toBe(cells.length);
    expect(r.types.every((t) => t === CellType.FLUID)).toBe(true);
    for (const c of cells) expect(g.cellType[c]).toBe(CellType.FLUID);
    const r2 = setOpening(g, plan, n, false);
    expect(r2.types.every((t) => t === CellType.SOLID)).toBe(true);
    for (const c of cells) expect(g.cellType[c]).toBe(CellType.SOLID);
  });

  test('connectivity: closing D-B2 separates bed2 from corridor', () => {
    const gg = voxelize(plan, 0.1);
    const bed2 = plan.rooms.findIndex((r) => r.id === 'bed2') + 1;
    const corr = plan.rooms.findIndex((r) => r.id === 'corridor') + 1;
    const k = 11;
    const reach = () => {
      let start = -1;
      for (let j = 0; j < gg.ny && start < 0; j++)
        for (let i = 0; i < gg.nx; i++) {
          const c = idx(gg, i, j, k);
          if (gg.roomId[c] === bed2 && gg.cellType[c] === CellType.FLUID) { start = c; break; }
        }
      expect(start).toBeGreaterThanOrEqual(0);
      const seen = new Uint8Array(gg.cellType.length);
      const stack = [start];
      seen[start] = 1;
      const strides = [1, -1, gg.nx, -gg.nx];
      let hit = false;
      while (stack.length) {
        const c = stack.pop()!;
        if (gg.roomId[c] === corr) hit = true;
        const i = c % gg.nx, j = Math.floor(c / gg.nx) % gg.ny;
        for (const s of strides) {
          const n = c + s;
          const ni = i + (s === 1 ? 1 : s === -1 ? -1 : 0);
          const nj = j + (s === gg.nx ? 1 : s === -gg.nx ? -1 : 0);
          if (ni < 0 || nj < 0 || ni >= gg.nx || nj >= gg.ny) continue;
          if (seen[n] || gg.cellType[n] !== CellType.FLUID || gg.roomId[n] === 0) continue;
          seen[n] = 1;
          stack.push(n);
        }
      }
      return hit;
    };
    const d = oi('D-B2');
    setOpening(gg, plan, d, false);
    expect(reach()).toBe(false);
    setOpening(gg, plan, d, true);
    expect(reach()).toBe(true);
  });

  test('room cell counts x dx^2 within 10% of polygon areas at k = 11', () => {
    const k = 11;
    plan.rooms.forEach((r, n) => {
      let count = 0;
      for (let j = 0; j < g.ny; j++)
        for (let i = 0; i < g.nx; i++) if (g.roomId[idx(g, i, j, k)] === n + 1) count++;
      const area = count * 0.01;
      const ref = polygonArea(r.polygon);
      // Walls sit on room centrelines, so each room loses a half-wall band: bigger relative loss in small rooms.
      expect(area, r.id).toBeLessThanOrEqual(ref);
      expect((ref - area) / ref, r.id).toBeLessThan(ref >= 8 ? 0.1 : 0.2);
    });
  });
});
