import type { Floorplan } from './schema';
import { furnitureCells, type Block } from './furniture';
import { CellType, openingState, type Grid } from './voxelize';

/**
 * Cell types from one composition: base geometry, then opening states, then furniture.
 *
 * Only "composable" cells are recomputed: indoor cells (roomId != 0) and opening cells. Every
 * other cell (walls, floor and ceiling slabs, outdoor cells and the INLET/OUTLET side faces that
 * assignWindBoundaries sets) is copied from the current `g.cellType`, so wind boundaries are kept.
 * Furniture turns a composable cell SOLID only where it is FLUID after the openings, so it never
 * changes a wall or boundary cell, and a block over an open door blocks it.
 *
 * `cellsOf` gives a block's cells (default furnitureCells; compose2d passes the 2D rule).
 *
 * Returns a new array; `g` is not changed. Callers diff it against `g.cellType` and upload only the
 * changed cells.
 */
export function composeCellTypes(
  g: Grid, plan: Floorplan, open: Record<string, boolean>, blocks: readonly Block[],
  cellsOf: (b: Block) => Uint32Array = (b) => furnitureCells(g, b),
): Uint8Array {
  const base = g.baseCellType;
  if (!base) throw new Error('composeCellTypes: grid has no baseCellType (make it with voxelize)');
  const out = g.cellType.slice();
  const want = plan.openings.map((op) => open[op.id] ?? op.initiallyOpen);
  const { roomId, openingId } = g;
  for (let c = 0; c < out.length; c++) {
    const o = openingId[c];
    if (o) out[c] = openingState(plan, g, c, o - 1, want[o - 1]);
    else if (roomId[c]) out[c] = base[c];
  }
  for (const b of blocks) {
    for (const c of cellsOf(b)) if (out[c] === CellType.FLUID) out[c] = CellType.SOLID;
  }
  return out;
}

/** Indices where `next` differs from `cur`, and their new types (for LbmSolver.setCellTypes). */
export function cellTypeDiff(cur: Uint8Array, next: Uint8Array): { indices: Uint32Array; types: Uint8Array } {
  let n = 0;
  for (let c = 0; c < next.length; c++) if (next[c] !== cur[c]) n++;
  const indices = new Uint32Array(n), types = new Uint8Array(n);
  n = 0;
  for (let c = 0; c < next.length; c++) {
    if (next[c] !== cur[c]) { indices[n] = c; types[n++] = next[c]; }
  }
  return { indices, types };
}
