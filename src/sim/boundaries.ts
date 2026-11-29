import { CellType, idx, type Grid } from '../plan/voxelize';

const rad = Math.PI / 180;

/** Unit vector (plan axes, y down the page) the wind blows toward, given the compass bearing it blows from. */
export function windVectorPlan(fromDeg: number, northAngleDeg: number): [number, number] {
  const phi = fromDeg + 180;
  const b = northAngleDeg;
  const ux = Math.cos((phi - (b + 90)) * rad);
  const uy = Math.cos((phi - (b + 180)) * rad);
  return [ux + 0, uy + 0];
}

/**
 * Mark side faces INLET (wind enters or runs tangentially) or OUTLET.
 * Only cells currently INLET/OUTLET with 1 <= k <= nz-2 are considered; on a one-layer 2D grid
 * (nz = 1, rasterize2d) the single layer k = 0.
 * Returns the indices whose type changed.
 */
export function assignWindBoundaries(g: Grid, dirPlan: [number, number]): Uint32Array {
  const [dx, dy] = dirPlan;
  const inlet = (dotInward: number) => dotInward > -0.01;
  const iLo = inlet(dx); // i=0 face, inward +x
  const iHi = inlet(-dx); // i=nx-1 face, inward -x
  const jLo = inlet(dy);
  const jHi = inlet(-dy);
  const changed: number[] = [];
  const kLo = g.nz === 1 ? 0 : 1, kHi = g.nz === 1 ? 0 : g.nz - 2;
  for (let k = kLo; k <= kHi; k++) {
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const onI = i === 0 || i === g.nx - 1;
        const onJ = j === 0 || j === g.ny - 1;
        if (!onI && !onJ) continue;
        const n = idx(g, i, j, k);
        const cur = g.cellType[n];
        if (cur !== CellType.INLET && cur !== CellType.OUTLET) continue;
        const isInlet = (i === 0 && iLo) || (i === g.nx - 1 && iHi) || (j === 0 && jLo) || (j === g.ny - 1 && jHi);
        const next = isInlet ? CellType.INLET : CellType.OUTLET;
        if (next !== cur) {
          g.cellType[n] = next;
          changed.push(n);
        }
      }
    }
  }
  return Uint32Array.from(changed);
}
