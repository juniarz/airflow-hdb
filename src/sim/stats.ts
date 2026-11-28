import type { Floorplan } from '../plan/schema';
import { polygonArea, pointInPolygon, wallLength, wallPoint } from '../plan/geometry';
import { CellType, type Grid } from '../plan/voxelize';
import { openingCells } from '../plan/voxelize';
import type { Units } from './units';

export interface FluxSample {
  opening: number;
  cells: Uint32Array;
  normal: [number, number, number]; // unit, points rooms[0] -> rooms[1]
}

export interface RoomStat {
  roomId: string;
  meanSpeed: number; // m/s
  ach: number;
  rating: 'stuffy' | 'ok' | 'breezy';
}

/** Distance off the wall centreline used to decide which side a room is on. */
const PROBE = 0.3;

/**
 * One sample per opening: the middle layer of its cells across the wall thickness (all heights and the
 * full width). The layer is the one whose cells lie nearest the wall centreline; with an even number of
 * layers the two are equidistant and the one on the negative-perpendicular side (perpendicular
 * (-uy, ux), as in voxelize's wall frame) is taken consistently. The normal is the wall perpendicular,
 * flipped if needed so that it points toward rooms[1] ('outside' = a point inside no room).
 */
export function buildFluxSamples(plan: Floorplan, g: Grid): FluxSample[] {
  const roomById = new Map(plan.rooms.map((r) => [r.id, r]));
  const inAnyRoom = (pt: [number, number]) => plan.rooms.some((r) => pointInPolygon(pt, r.polygon));
  return plan.openings.map((op, o) => {
    const w = plan.walls.find((x) => x.id === op.wallId)!;
    const len = wallLength(w);
    const ux = len === 0 ? 1 : (w.b[0] - w.a[0]) / len;
    const uy = len === 0 ? 0 : (w.b[1] - w.a[1]) / len;
    const px = -uy, py = ux;

    // signed perpendicular distance of every opening cell from the centreline
    const all = openingCells(g, o);
    const d = new Float64Array(all.length);
    const plane = g.nx * g.ny;
    let dBest = Infinity;
    for (let n = 0; n < all.length; n++) {
      const c = all[n] % plane;
      const x = ((c % g.nx) + 0.5) * g.dx - g.margin;
      const y = (Math.floor(c / g.nx) + 0.5) * g.dx - g.margin;
      d[n] = (x - w.a[0]) * px + (y - w.a[1]) * py;
      const better = Math.abs(d[n]) < Math.abs(dBest) - 1e-9 || (Math.abs(Math.abs(d[n]) - Math.abs(dBest)) <= 1e-9 && d[n] < dBest);
      if (better) dBest = d[n];
    }
    const kept: number[] = [];
    for (let n = 0; n < all.length; n++) if (Math.abs(d[n] - dBest) < g.dx / 2 - 1e-9) kept.push(all[n]);

    const mid = wallPoint(w, op.offset + op.width / 2);
    const plus: [number, number] = [mid[0] + px * PROBE, mid[1] + py * PROBE];
    const target = op.rooms[1];
    const plusIsTarget = target === 'outside'
      ? !inAnyRoom(plus)
      : pointInPolygon(plus, roomById.get(target)!.polygon);
    const s = plusIsTarget ? 1 : -1;
    return { opening: o, cells: Uint32Array.from(kept), normal: [s * px, s * py, 0] as [number, number, number] };
  });
}

/** All sample cell indices concatenated in sample order, for LbmSolver.readCells. */
export function sampleIndices(samples: FluxSample[]): Uint32Array {
  let n = 0;
  for (const s of samples) n += s.cells.length;
  const out = new Uint32Array(n);
  let p = 0;
  for (const s of samples) { out.set(s.cells, p); p += s.cells.length; }
  return out;
}

/**
 * Volume flow per opening in m³/s, positive = rooms[0] -> rooms[1]: sum of rho (u.n) uScale dx² over the
 * sample cells. `gathered` holds 4 floats per sampled cell (ux, uy, uz, rho) in sampleIndices order.
 * Pass `g` so currently SOLID cells (closed openings, casement frames) contribute 0.
 */
export function openingFlows(samples: FluxSample[], gathered: Float32Array, u: Units, g?: Grid): Float64Array {
  const out = new Float64Array(samples.length);
  const area = u.dx * u.dx * u.uScale;
  let p = 0;
  samples.forEach((s, n) => {
    let sum = 0;
    for (let q = 0; q < s.cells.length; q++, p++) {
      if (g && g.cellType[s.cells[q]] === CellType.SOLID) continue;
      const ux = gathered[4 * p], uy = gathered[4 * p + 1], uz = gathered[4 * p + 2], rho = gathered[4 * p + 3];
      const v = rho * (ux * s.normal[0] + uy * s.normal[1] + uz * s.normal[2]);
      if (Number.isFinite(v)) sum += v;
    }
    out[n] = sum * area;
  });
  return out;
}

/** Per-room mean speed (m/s, FLUID cells of slice k) and ACH from the inflow through the room's openings. */
export function roomStats(
  plan: Floorplan, g: Grid, flows: Float64Array, slice: Float32Array, k: number, u: Units,
): RoomStat[] {
  const inflow = new Float64Array(plan.rooms.length);
  const roomIndex = new Map(plan.rooms.map((r, i) => [r.id, i]));
  plan.openings.forEach((op, o) => {
    const f = flows[o] ?? 0;
    const a = roomIndex.get(op.rooms[0]);
    const b = roomIndex.get(op.rooms[1]);
    if (b !== undefined) inflow[b] += Math.max(0, f);
    if (a !== undefined) inflow[a] += Math.max(0, -f);
  });

  const plane = g.nx * g.ny;
  const sum = new Float64Array(plan.rooms.length);
  const count = new Float64Array(plan.rooms.length);
  for (let c = 0; c < plane; c++) {
    const cell = c + k * plane;
    const r = g.roomId[cell];
    if (r === 0 || g.cellType[cell] !== CellType.FLUID) continue;
    sum[r - 1] += Math.hypot(slice[4 * c], slice[4 * c + 1], slice[4 * c + 2]);
    count[r - 1]++;
  }

  return plan.rooms.map((room, r) => {
    const volume = polygonArea(room.polygon) * plan.ceiling;
    const ach = volume > 0 ? (inflow[r] * 3600) / volume : 0;
    const meanSpeed = count[r] > 0 ? (sum[r] / count[r]) * u.uScale : 0;
    const rating = ach < 5 ? 'stuffy' : ach > 20 ? 'breezy' : 'ok';
    return { roomId: room.id, meanSpeed, ach, rating };
  });
}
