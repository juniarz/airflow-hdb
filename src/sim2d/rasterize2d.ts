import type { Floorplan } from '../plan/schema';
import { composeCellTypes } from '../plan/compose';
import { furnitureCells2d, type Block } from '../plan/furniture';
import { rasterizeLayers, setOpening, type Grid } from '../plan/voxelize';

/**
 * A one-layer grid (nz = 1) of the plan at height `z`: a Grid in every other respect, so the
 * Grid helpers (idx with k = 0, cellCenter's x and y, openingState, openingCells, setOpening,
 * buildFluxSamples, assignWindBoundaries) apply unchanged.
 */
export interface Grid2D extends Grid {
  z: number;
  baseCellType: Uint8Array;
}

/**
 * The plan at height `z`, by exactly voxelize's rules for one layer: wall cells SOLID (thin walls
 * get one layer); an opening's cells exist only where sill <= z < head and are FLUID when open
 * (openFraction columns as in 3D), so above or below its band an opening is plain wall; the outer
 * ring is OUTLET (assignWindBoundaries sets INLET later); no slabs.
 */
export function rasterize2d(plan: Floorplan, dx: number, margin: number, z: number): Grid2D {
  const g = rasterizeLayers(plan, dx, margin, [z]);
  return { ...g, z, baseCellType: g.baseCellType! };
}

/** Opens or closes opening `o` at the grid's height (setOpening); no cells if z is outside its band. */
export function setOpening2d(
  g: Grid2D, plan: Floorplan, o: number, open: boolean,
): { indices: Uint32Array; types: Uint8Array } {
  return setOpening(g, plan, o, open);
}

/**
 * composeCellTypes for a 2D grid: base geometry, then openings, then furniture, where a block is
 * SOLID at height `z` (default the grid's) by furnitureCells2d's thin-layer rule.
 */
export function compose2d(
  g: Grid2D, plan: Floorplan, open: Record<string, boolean>, blocks: readonly Block[], z = g.z,
): Uint8Array {
  return composeCellTypes(g, plan, open, blocks, (b) => furnitureCells2d(g, b, z));
}
