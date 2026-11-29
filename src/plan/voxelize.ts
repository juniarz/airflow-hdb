import type { Floorplan, Wall } from './schema';
import { pointInPolygon, wallLength } from './geometry';

// Plain object rather than `const enum` so it works under isolatedModules / Vitest.
export const CellType = { FLUID: 0, SOLID: 1, INLET: 2, OUTLET: 3, SLIP: 4 } as const;
export type CellType = (typeof CellType)[keyof typeof CellType];

export interface Grid {
  nx: number;
  ny: number;
  nz: number;
  dx: number;
  margin: number;
  cellType: Uint8Array;
  roomId: Uint8Array; // 0 = outside, r+1 = plan.rooms[r]
  openingId: Uint16Array; // 0 = none, o+1 = plan.openings[o]
  structural: Uint8Array; // 1 = structural wall cell
  /**
   * Cell types as voxelize made them (openings at initiallyOpen, no wind boundaries, no furniture).
   * composeCellTypes restores indoor and opening cells from it. Optional so hand-built test grids
   * still type-check.
   */
  baseCellType?: Uint8Array;
}

export function idx(g: Grid, i: number, j: number, k: number): number {
  return i + g.nx * (j + g.ny * k);
}

/** Plan x, plan y, height z of a cell centre. */
export function cellCenter(g: Grid, i: number, j: number, k: number): [number, number, number] {
  return [(i + 0.5) * g.dx - g.margin, (j + 0.5) * g.dx - g.margin, (k - 0.5) * g.dx];
}

interface WallFrame {
  ux: number;
  uy: number;
  len: number;
}

function frame(w: Wall): WallFrame {
  const len = wallLength(w);
  return len === 0 ? { ux: 1, uy: 0, len } : { ux: (w.b[0] - w.a[0]) / len, uy: (w.b[1] - w.a[1]) / len, len };
}

/**
 * Perpendicular half-width used to pick wall cells. A wall thinner than one cell would otherwise
 * fall between cell centres and vanish, so it is widened to dx/2 and tested half-open
 * (see inWallBand), which picks exactly one cell layer.
 */
function bandHalf(g: Grid, w: Wall): number {
  return Math.max(w.thickness / 2, g.dx / 2);
}

/**
 * Whether perpendicular offset p lies in the wall's cell band. Walls at least one cell thick keep
 * the closed test |p| <= thickness/2; thinner walls use the half-open [-dx/2, dx/2), so they get
 * exactly one layer of cells wherever they sit relative to the grid.
 */
function inWallBand(g: Grid, w: Wall, p: number): boolean {
  const h = w.thickness / 2;
  if (h >= g.dx / 2) return Math.abs(p) <= h;
  const H = g.dx / 2;
  return p >= -H && p < H;
}

/** Cell index range of cells whose centres might lie in the wall's rectangle. */
function wallCellBox(g: Grid, w: Wall) {
  const h = bandHalf(g, w);
  const x0 = Math.min(w.a[0], w.b[0]) - h, x1 = Math.max(w.a[0], w.b[0]) + h;
  const y0 = Math.min(w.a[1], w.b[1]) - h, y1 = Math.max(w.a[1], w.b[1]) + h;
  return {
    i0: Math.max(0, Math.floor((x0 + g.margin) / g.dx) - 1),
    i1: Math.min(g.nx - 1, Math.ceil((x1 + g.margin) / g.dx) + 1),
    j0: Math.max(0, Math.floor((y0 + g.margin) / g.dx) - 1),
    j1: Math.min(g.ny - 1, Math.ceil((y1 + g.margin) / g.dx) + 1),
  };
}

/** Coordinates of point (x, y) in the wall frame: s along from a, p perpendicular. */
function wallCoords(w: Wall, f: WallFrame, x: number, y: number): [number, number] {
  const rx = x - w.a[0], ry = y - w.a[1];
  return [rx * f.ux + ry * f.uy, -rx * f.uy + ry * f.ux];
}

export function voxelize(plan: Floorplan, dx: number, margin = 3): Grid {
  const nz = Math.round(plan.ceiling / dx) + 2;
  // k = 0 and nz-1 are the floor and ceiling slabs; cell k's centre is at (k - 0.5) dx.
  const heights = Array.from({ length: nz }, (_, k) => (k === 0 || k === nz - 1 ? null : (k - 0.5) * dx));
  return rasterizeLayers(plan, dx, margin, heights);
}

/** Cell counts along plan x and y for `dx` and `margin` (shared by voxelize and rasterize2d). */
export function planGridSize(plan: Floorplan, dx: number, margin: number): { nx: number; ny: number } {
  let W = 0, D = 0;
  for (const w of plan.walls) for (const p of [w.a, w.b]) { W = Math.max(W, p[0]); D = Math.max(D, p[1]); }
  for (const r of plan.rooms) for (const p of r.polygon) { W = Math.max(W, p[0]); D = Math.max(D, p[1]); }
  return { nx: Math.ceil((W + 2 * margin) / dx), ny: Math.ceil((D + 2 * margin) / dx) };
}

/**
 * The voxelize rules over an arbitrary stack of layers: `heights[k]` is the height (m) tested for
 * layer k, or null for a slab layer (SOLID under walls and rooms, else SLIP). voxelize passes the
 * floor and ceiling slabs plus one layer per cell centre; rasterize2d passes the single height z.
 * Sets baseCellType.
 */
export function rasterizeLayers(plan: Floorplan, dx: number, margin: number, heights: readonly (number | null)[]): Grid {
  const { nx, ny } = planGridSize(plan, dx, margin);
  const nz = heights.length;
  const n = nx * ny * nz;
  const g: Grid = {
    nx, ny, nz, dx, margin,
    cellType: new Uint8Array(n),
    roomId: new Uint8Array(n),
    openingId: new Uint16Array(n),
    structural: new Uint8Array(n),
  };
  const layers: number[] = [];
  for (let k = 0; k < nz; k++) if (heights[k] !== null) layers.push(k);

  // 2D wall-band footprint (any wall), per column.
  const band = new Uint8Array(nx * ny);
  // Per wall-cell column and height: solid wall (before opening carve-out).
  const wallSolid = new Uint8Array(n);

  for (const w of plan.walls) {
    const f = frame(w);
    const h = bandHalf(g, w);
    const { i0, i1, j0, j1 } = wallCellBox(g, w);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const [x, y] = cellCenter(g, i, j, 0);
        const [s, p] = wallCoords(w, f, x, y);
        if (!inWallBand(g, w, p) || s < -h || s > f.len + h) continue;
        band[i + nx * j] = 1;
        for (const k of layers) {
          const c = idx(g, i, j, k);
          wallSolid[c] = 1;
          if (w.structural) g.structural[c] = 1;
        }
      }
    }
  }

  // Opening cells: claim them from the solid wall, tag them FLUID/SOLID per open state.
  const wallById = new Map(plan.walls.map((w) => [w.id, w]));
  plan.openings.forEach((o, n0) => {
    const w = wallById.get(o.wallId)!;
    const f = frame(w);
    const { i0, i1, j0, j1 } = wallCellBox(g, w);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const [x, y] = cellCenter(g, i, j, 0);
        const [s, p] = wallCoords(w, f, x, y);
        if (!inWallBand(g, w, p) || s < o.offset || s >= o.offset + o.width) continue;
        for (const k of layers) {
          const z = heights[k]!;
          if (z < o.sill || z >= o.head) continue;
          const c = idx(g, i, j, k);
          g.openingId[c] = n0 + 1;
          wallSolid[c] = 0;
        }
      }
    }
  });

  // Room ids (2D, shared by every height), first matching polygon wins.
  const room2d = new Uint8Array(nx * ny);
  plan.rooms.forEach((r, ri) => {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [px, py] of r.polygon) {
      x0 = Math.min(x0, px); x1 = Math.max(x1, px);
      y0 = Math.min(y0, py); y1 = Math.max(y1, py);
    }
    const i0 = Math.max(0, Math.floor((x0 + margin) / dx) - 1);
    const i1 = Math.min(nx - 1, Math.ceil((x1 + margin) / dx) + 1);
    const j0 = Math.max(0, Math.floor((y0 + margin) / dx) - 1);
    const j1 = Math.min(ny - 1, Math.ceil((y1 + margin) / dx) + 1);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (room2d[i + nx * j]) continue;
        const [x, y] = cellCenter(g, i, j, 0);
        if (pointInPolygon([x, y], r.polygon)) room2d[i + nx * j] = ri + 1;
      }
    }
  });

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const col = i + nx * j;
        const c = col + nx * ny * k;
        if (heights[k] === null) {
          g.cellType[c] = band[col] || room2d[col] ? CellType.SOLID : CellType.SLIP;
          continue;
        }
        if (wallSolid[c]) {
          g.cellType[c] = CellType.SOLID;
          continue;
        }
        g.roomId[c] = room2d[col];
        const o = g.openingId[c];
        if (o) g.cellType[c] = openingState(plan, g, c, o - 1, plan.openings[o - 1].initiallyOpen);
        if (i === 0 || j === 0 || i === nx - 1 || j === ny - 1) g.cellType[c] = CellType.OUTLET;
      }
    }
  }
  g.baseCellType = g.cellType.slice();
  return g;
}

/** Type for opening cell `c` (belonging to opening `o`) given its open state. */
export function openingState(plan: Floorplan, g: Grid, c: number, o: number, open: boolean): CellType {
  if (!open) return CellType.SOLID;
  const op = plan.openings[o];
  const w = plan.walls.find((x) => x.id === op.wallId)!;
  const i = c % g.nx;
  const j = Math.floor(c / g.nx) % g.ny;
  const [x, y] = cellCenter(g, i, j, 0);
  const [s] = wallCoords(w, frame(w), x, y);
  const widthCells = Math.round(op.width / g.dx);
  const col = Math.floor((s - op.offset) / g.dx + 1e-9);
  return col < Math.round(op.openFraction * widthCells) ? CellType.FLUID : CellType.SOLID;
}

export function openingCells(g: Grid, o: number): Uint32Array {
  const tag = o + 1;
  let count = 0;
  for (let c = 0; c < g.openingId.length; c++) if (g.openingId[c] === tag) count++;
  const out = new Uint32Array(count);
  let n = 0;
  for (let c = 0; c < g.openingId.length; c++) if (g.openingId[c] === tag) out[n++] = c;
  return out;
}

/** Opens or closes opening `o`, mutating g.cellType; returns the changed cells and their new types. */
export function setOpening(
  g: Grid, plan: Floorplan, o: number, open: boolean,
): { indices: Uint32Array; types: Uint8Array } {
  const indices = openingCells(g, o);
  const types = new Uint8Array(indices.length);
  for (let n = 0; n < indices.length; n++) {
    const c = indices[n];
    types[n] = openingState(plan, g, c, o, open);
    g.cellType[c] = types[n];
  }
  return { indices, types };
}
