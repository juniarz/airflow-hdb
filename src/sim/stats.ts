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

/** Cell-grid row of the slice at height z (m): clamp(round(z/dx + 0.5), 1, nz-2). */
export function heightToK(g: Grid, z: number): number {
  return Math.min(g.nz - 2, Math.max(1, Math.round(z / g.dx + 0.5)));
}

/** Row to read for a slice at height z: heightToK in 3D; the one layer (0) of a 2D grid (nz = 1), whatever z. */
export function sliceRow(g: Grid, z: number): number {
  return g.nz === 1 ? 0 : heightToK(g, z);
}

/**
 * Open boundary between two rooms with no Opening (e.g. kitchen / living). `a[n]`, `b[n]` are the two
 * cells of face n (a in room index `roomA`, b in `roomB`); the face normal is the unit step a -> b, so
 * `dir[n]` = 0:+x 1:-x 2:+y 3:-y. Flow is positive roomA -> roomB. Gather order: all a cells, then all b.
 */
export interface InterfaceSample {
  roomA: number; // index into plan.rooms
  roomB: number;
  a: Uint32Array;
  b: Uint32Array;
  nxy: Int8Array; // per face: normal x, then y at [2n], [2n+1]
}

/** Faces between axis-adjacent FLUID cells of different rooms, neither an opening cell, grouped per room pair. */
export function buildInterfaceSamples(plan: Floorplan, g: Grid): InterfaceSample[] {
  const groups = new Map<number, { a: number[]; b: number[]; n: number[]; ra: number; rb: number }>();
  const plane = g.nx * g.ny;
  const R = plan.rooms.length + 1;
  const consider = (c1: number, c2: number, sx: number, sy: number) => {
    const r1 = g.roomId[c1], r2 = g.roomId[c2];
    if (r1 === 0 || r2 === 0 || r1 === r2) return;
    if (g.cellType[c1] !== CellType.FLUID || g.cellType[c2] !== CellType.FLUID) return;
    if (g.openingId[c1] || g.openingId[c2]) return;
    const lo = Math.min(r1, r2), key = lo * R + Math.max(r1, r2);
    let grp = groups.get(key);
    if (!grp) { grp = { a: [], b: [], n: [], ra: lo - 1, rb: Math.max(r1, r2) - 1 }; groups.set(key, grp); }
    // orient so cell `a` is in the lower-index room
    const flip = r1 !== lo;
    grp.a.push(flip ? c2 : c1); grp.b.push(flip ? c1 : c2);
    grp.n.push(flip ? -sx : sx, flip ? -sy : sy);
  };
  for (let k = 1; k <= g.nz - 2; k++) {
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const c = i + g.nx * j + plane * k;
        if (i + 1 < g.nx) consider(c, c + 1, 1, 0);
        if (j + 1 < g.ny) consider(c, c + g.nx, 0, 1);
      }
    }
  }
  return [...groups.values()].map((v) => ({
    roomA: v.ra, roomB: v.rb, a: Uint32Array.from(v.a), b: Uint32Array.from(v.b), nxy: Int8Array.from(v.n),
  }));
}

/** Cell indices to gather for interface samples: per sample all `a` cells then all `b` cells. */
export function interfaceIndices(samples: InterfaceSample[]): Uint32Array {
  let n = 0;
  for (const s of samples) n += s.a.length + s.b.length;
  const out = new Uint32Array(n);
  let p = 0;
  for (const s of samples) { out.set(s.a, p); p += s.a.length; out.set(s.b, p); p += s.b.length; }
  return out;
}

/** m³/s per interface sample, + = roomA -> roomB, from the average (u, rho) of each face's two cells. */
export function interfaceFlows(samples: InterfaceSample[], gathered: Float32Array, u: Units): Float64Array {
  const out = new Float64Array(samples.length);
  const area = u.dx * u.dx * u.uScale;
  let p = 0;
  samples.forEach((s, m) => {
    const n = s.a.length;
    let sum = 0;
    for (let f = 0; f < n; f++) {
      const qa = 4 * (p + f), qb = 4 * (p + n + f);
      const ux = (gathered[qa] + gathered[qb]) / 2, uy = (gathered[qa + 1] + gathered[qb + 1]) / 2;
      const rho = (gathered[qa + 3] + gathered[qb + 3]) / 2;
      const v = rho * (ux * s.nxy[2 * f] + uy * s.nxy[2 * f + 1]);
      if (Number.isFinite(v)) sum += v;
    }
    p += 2 * n;
    out[m] = sum * area;
  });
  return out;
}

/** Per-room mean speed (m/s, FLUID cells of slice k) and ACH from the inflow through the room's openings. */
export function roomStats(
  plan: Floorplan, g: Grid, flows: Float64Array, slice: Float32Array, k: number, u: Units,
  interfaces: InterfaceSample[] = [], interfaceFlow: Float64Array = new Float64Array(0),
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

  interfaces.forEach((s, m) => {
    const f = interfaceFlow[m] ?? 0;
    inflow[s.roomB] += Math.max(0, f);
    inflow[s.roomA] += Math.max(0, -f);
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

/**
 * Cool % per room: the mean cool-air tracer c over the room's FLUID cells of slice k, times 100.
 * `cSlice` holds nx·ny floats (Tracer.readSlice(k)). Non-finite c counts as 0; a room with no cells gets 0.
 */
export function roomCool(plan: Floorplan, g: Grid, cSlice: Float32Array, k: number): Record<string, number> {
  const plane = g.nx * g.ny;
  const sum = new Float64Array(plan.rooms.length);
  const count = new Float64Array(plan.rooms.length);
  for (let c = 0; c < plane; c++) {
    const cell = c + k * plane;
    const r = g.roomId[cell];
    if (r === 0 || g.cellType[cell] !== CellType.FLUID) continue;
    const v = cSlice[c];
    sum[r - 1] += Number.isFinite(v) ? v : 0;
    count[r - 1]++;
  }
  const out: Record<string, number> = {};
  plan.rooms.forEach((room, r) => { out[room.id] = count[r] > 0 ? (100 * sum[r]) / count[r] : 0; });
  return out;
}
