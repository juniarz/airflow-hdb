import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { CellType, cellCenter, openingCells, voxelize, type Grid } from '../../src/plan/voxelize';
import {
  FURNITURE_PRESETS, MAX_BLOCKS, blockFromPreset, canPlaceBlock, editBlock, furnitureCells, newBlockId, type Block,
} from '../../src/plan/furniture';
import { composeCellTypes } from '../../src/plan/compose';
import { decodeScenario, defaultScenario, encodeScenario } from '../../src/ui/scenario';
import { assignWindBoundaries, windVectorPlan } from '../../src/sim/boundaries';

const plan = validateFloorplan(raw);
const g10 = voxelize(plan, 0.1, 3);

const box = (over: Partial<Block> = {}): Block => ({
  id: 'b1', x: 10.5, y: 4.0, length: 1, width: 0.5, height: 1, bottom: 0, rotationDeg: 0, ...over,
});

/** Distinct i, j and k of a cell list. */
function extent(g: Grid, cells: Uint32Array) {
  const is = new Set<number>(), js = new Set<number>(), ks = new Set<number>();
  for (const c of cells) {
    is.add(c % g.nx);
    js.add(Math.floor(c / g.nx) % g.ny);
    ks.add(Math.floor(c / (g.nx * g.ny)));
  }
  return { ni: is.size, nj: js.size, nk: ks.size, ks: [...ks].sort((a, b) => a - b) };
}

const openAll = (v: boolean) => Object.fromEntries(plan.openings.map((o) => [o.id, v]));

describe('furniture', () => {
  test('presets carry the spec §5 sizes', () => {
    expect(FURNITURE_PRESETS.bed).toMatchObject({ length: 2.0, width: 1.5, height: 0.5, bottom: 0 });
    expect(FURNITURE_PRESETS.dining_table).toMatchObject({ length: 1.4, width: 0.8, height: 0.05, bottom: 0.7 });
    expect(FURNITURE_PRESETS.wall_cabinet).toMatchObject({ length: 1.2, width: 0.35, height: 0.7, bottom: 1.5 });
    expect(Object.keys(FURNITURE_PRESETS)).toHaveLength(10);
    const b = blockFromPreset('wardrobe', [2, 2], 'b3');
    expect(b).toEqual({ id: 'b3', preset: 'wardrobe', x: 2, y: 2, length: 1.8, width: 0.6, height: 2.1, bottom: 0, rotationDeg: 0 });
  });

  test('axis-aligned 1 x 0.5 x 1 box at dx 0.1: about 10 x 5 x 10 cells (±1 layer), all indoor', () => {
    const cells = furnitureCells(g10, box());
    const e = extent(g10, cells);
    expect(e.ni).toBeGreaterThanOrEqual(9); expect(e.ni).toBeLessThanOrEqual(11);
    expect(e.nj).toBeGreaterThanOrEqual(4); expect(e.nj).toBeLessThanOrEqual(6);
    expect(e.nk).toBeGreaterThanOrEqual(9); expect(e.nk).toBeLessThanOrEqual(11);
    expect(cells.length).toBe(e.ni * e.nj * e.nk);
    for (const c of cells) expect(g10.roomId[c]).not.toBe(0);
    const t = composeCellTypes(g10, plan, defaultScenario(plan).open, [box()]);
    for (const c of cells) expect(t[c]).toBe(CellType.SOLID);
  });

  test('rotation 90 swaps the footprint', () => {
    const a = extent(g10, furnitureCells(g10, box()));
    const b = extent(g10, furnitureCells(g10, box({ rotationDeg: 90 })));
    expect(b.ni).toBe(a.nj);
    expect(b.nj).toBe(a.ni);
    const r45 = furnitureCells(g10, box({ rotationDeg: 45 }));
    expect(r45.length).toBeGreaterThan(400); // area kept, roughly
    expect(r45.length).toBeLessThan(600);
  });

  test('a raised table keeps the cells below its bottom FLUID', () => {
    const table = box({ length: 1.4, width: 0.8, height: 0.05, bottom: 0.7 });
    const cells = furnitureCells(g10, table);
    const e = extent(g10, cells);
    expect(e.nk).toBe(1);
    const [, , z] = cellCenter(g10, 0, 0, e.ks[0]);
    expect(z).toBeGreaterThan(0.7 - 0.05);
    expect(z).toBeLessThan(0.75 + 0.05);
    const t = composeCellTypes(g10, plan, defaultScenario(plan).open, [table]);
    const layer = g10.nx * g10.ny;
    for (const c of cells) {
      expect(t[c]).toBe(CellType.SOLID);
      for (let k = 1; k < e.ks[0]; k++) expect(t[(c % layer) + k * layer]).toBe(CellType.FLUID);
    }
  });

  test('a thin 0.05 m top still gets exactly one layer at dx 0.125', () => {
    const g = voxelize(plan, 0.125, 3);
    for (const bottom of [0.7, 0.71, 0.74, 0.76]) {
      const e = extent(g, furnitureCells(g, box({ height: 0.05, bottom })));
      expect(e.nk, `bottom ${bottom}`).toBe(1);
    }
    // thin in plan too: a 0.05 m wide board still gets one column row
    const e = extent(g, furnitureCells(g, box({ width: 0.05 })));
    expect(e.nj).toBe(1);
  });

  test('a block never changes a wall or outdoor cell', () => {
    // straddles the south facade of the living room (y = 1.18) and the I-LD wall at x = 9.03
    const b = box({ x: 9.2, y: 1.3, length: 2, width: 2, height: 2.6 });
    const open = defaultScenario(plan).open;
    const without = composeCellTypes(g10, plan, open, []);
    const withB = composeCellTypes(g10, plan, open, [b]);
    let changed = 0;
    for (let c = 0; c < withB.length; c++) {
      if (withB[c] === without[c]) continue;
      changed++;
      expect(g10.roomId[c]).not.toBe(0);
      expect(without[c]).toBe(CellType.FLUID);
      expect(withB[c]).toBe(CellType.SOLID);
    }
    expect(changed).toBeGreaterThan(100);
  });

  test('deleting a block restores the cells exactly', () => {
    const g = voxelize(plan, 0.125, 3);
    assignWindBoundaries(g, windVectorPlan(225, plan.northAngleDeg));
    const open = defaultScenario(plan).open;
    const before = composeCellTypes(g, plan, open, []);
    g.cellType.set(composeCellTypes(g, plan, open, [box(), box({ id: 'b2', x: 2, y: 2, rotationDeg: 30 })]));
    const after = composeCellTypes(g, plan, open, []);
    expect(after).toEqual(before);
    // wind boundaries survive composition
    g.cellType.set(after);
    assignWindBoundaries(g, windVectorPlan(45, plan.northAngleDeg));
    const ne = g.cellType.slice();
    expect(composeCellTypes(g, plan, open, [])).toEqual(ne);
  });

  test('a closed door under a block stays SOLID after the door opens', () => {
    const d = plan.openings.findIndex((o) => o.id === 'D-MB');
    const door = openingCells(g10, d);
    const b = box({ x: 4.4, y: 4.25, length: 0.6, width: 1.2, height: 1 });
    const under = [...door].filter((c) => furnitureCells(g10, b).includes(c));
    expect(under.length).toBeGreaterThan(10);
    const closed = composeCellTypes(g10, plan, { ...openAll(true), 'D-MB': false }, [b]);
    const opened = composeCellTypes(g10, plan, { ...openAll(true), 'D-MB': true }, [b]);
    const noBlock = composeCellTypes(g10, plan, { ...openAll(true), 'D-MB': true }, []);
    for (const c of under) {
      expect(closed[c]).toBe(CellType.SOLID);
      expect(opened[c]).toBe(CellType.SOLID);
      expect(noBlock[c]).toBe(CellType.FLUID);
    }
    // the part of the door above the block is open again
    const above = [...door].filter((c) => !under.includes(c));
    expect(above.some((c) => opened[c] === CellType.FLUID)).toBe(true);
  });

  test('canPlaceBlock: centre in a room and sizes within the limits', () => {
    expect(canPlaceBlock(box(), plan)).toBe(true);
    expect(canPlaceBlock(box({ x: -1 }), plan)).toBe(false);
    expect(canPlaceBlock(box({ length: 5.5 }), plan)).toBe(false);
    expect(canPlaceBlock(box({ width: 0.04 }), plan)).toBe(false);
    expect(canPlaceBlock(box({ height: 0.01 }), plan)).toBe(false);
    expect(canPlaceBlock(box({ bottom: 2, height: 0.7 }), plan)).toBe(false);
    expect(canPlaceBlock(box({ bottom: -0.1 }), plan)).toBe(false);
    expect(canPlaceBlock(box({ x: NaN }), plan)).toBe(false);
  });

  test('editBlock clamps sizes, keeps bottom + height <= 2.6, and rejects NaN or a centre outside the flat', () => {
    const b = box();
    expect(editBlock(b, 'length', 9, plan)).toEqual({ ok: true, block: { ...b, length: 5 } });
    expect(editBlock(b, 'height', 0, plan)).toEqual({ ok: true, block: { ...b, height: 0.02 } });
    expect(editBlock(box({ bottom: 2 }), 'height', 1, plan)).toMatchObject({ ok: true, block: { height: 0.6 } });
    expect(editBlock(box({ height: 2 }), 'bottom', 1, plan)).toMatchObject({ ok: true, block: { bottom: 0.6 } });
    expect(editBlock(b, 'rotationDeg', -30, plan)).toMatchObject({ ok: true, block: { rotationDeg: 330 } });
    expect(editBlock(b, 'x', NaN, plan).ok).toBe(false);
    expect(editBlock(b, 'x', -2, plan).ok).toBe(false);
  });

  test('newBlockId: b1, b2, … skipping taken ids', () => {
    const id1 = newBlockId([]);
    expect(id1).toMatch(/^b\d+$/);
    const id2 = newBlockId([box({ id: id1 })]);
    expect(id2).not.toBe(id1);
  });

  test('decode drops oversize, out-of-flat and NaN blocks; round trip keeps blocks', () => {
    const s = defaultScenario(plan);
    expect(s.furniture).toEqual([]);
    const good: Block[] = [
      blockFromPreset('bed', [1.6, 2.4], 'b1'),
      { ...blockFromPreset('dining_table', [10.5, 4], 'b2'), rotationDeg: 90 },
      { id: 'b3', x: 7, y: 2, length: 1, width: 0.5, height: 1, bottom: 0, rotationDeg: 15 },
    ];
    const rt = decodeScenario(encodeScenario({ ...s, furniture: good }), plan);
    expect(rt.furniture).toEqual(good);
    const bad: Block[] = [
      ...good,
      box({ id: 'big', length: 6 }),
      box({ id: 'out', x: -2 }),
      box({ id: 'nan', y: NaN }),
      box({ id: 'tall', bottom: 2.5, height: 0.5 }),
    ];
    const d = decodeScenario(encodeScenario({ ...s, furniture: bad }), plan);
    expect(d.furniture).toEqual(good);
  });

  test('decode keeps at most 40 blocks and re-assigns colliding ids', () => {
    const s = defaultScenario(plan);
    const many = Array.from({ length: 45 }, (_, n) => box({ id: n < 2 ? 'b1' : `b${n + 1}`, x: 10 + (n % 5) * 0.2 }));
    const d = decodeScenario(encodeScenario({ ...s, furniture: many }), plan);
    expect(d.furniture).toHaveLength(MAX_BLOCKS);
    expect(MAX_BLOCKS).toBe(40);
    const ids = d.furniture.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe('b1');
    expect(ids[1]).not.toBe('b1');
  });

  test('an old URL without furniture decodes to []', () => {
    const s = defaultScenario(plan);
    const enc = encodeScenario(s);
    const json = JSON.parse(atob(enc.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (enc.length % 4)) % 4)));
    delete json.u;
    const old = btoa(JSON.stringify(json)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodeScenario(old, plan).furniture).toEqual([]);
  });
});
