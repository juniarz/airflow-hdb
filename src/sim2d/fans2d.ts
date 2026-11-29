import { AIRCON, MAX_FANS, type Fan } from '../sim/fans';
import { CellType, type Grid } from '../plan/voxelize';
import type { Floorplan } from '../plan/schema';

/**
 * A 2D fan: a line segment one cell thick in the plane, in cell units. Cells with
 * d·normal in [-0.5, 0.5) and d·tangent in [-halfLength, halfLength) (d = cell - center,
 * tangent = (-normal.y, normal.x)) get `force` along `normal` (lattice force density).
 */
export interface FanGpu2D {
  center: [number, number];
  normal: [number, number];
  halfLength: number;
  force: number;
}

/**
 * 2D standing / window fan force by level: lattice force density per cell of a segment, if exactly
 * length / dx cells were forced (fanToGpu2d rescales by that ideal count over the actual count).
 * Lattice units of makeUnits2d (uMaxLat 0.05). Calibrated by the GPU fan2d test (dx 0.05, margin 3,
 * z 1.1, living_dining, still air, all openings closed, 10 s per level, |u| on the axis 0.5 m ahead,
 * mean over the last second); targets as 3D fanJet (1.23 / 2.03 / 2.87 m/s), bands L1 [0.8, 2.0],
 * L3 [2.5, 4.5]. Measured L1 1.22, L2 2.11, L3 2.95 m/s: the uMaxLat 0.1 values (2.9e-4, 7.5e-4, 1.65e-3,
 * which gave 1.22 / 2.09 / 2.93) scaled by (0.05 / 0.1)², with no re-tuning needed.
 */
export const FAN_FORCE_2D: readonly [0, number, number, number] = [0, 7.25e-5, 1.875e-4, 4.125e-4];

/**
 * 2D aircon thrust by level (per cell, ideal count 0.8 / dx), before the cos 30° horizontal factor, in
 * makeUnits2d lattice units, for a segment AIRCON_GAP_2D off the wall. Calibrated by the GPU aircon2d test
 * (dx 0.05, main_bed, still air, all closed, 12 s per level, time-mean |u| over the last 4 s 0.5 m ahead of
 * the hub), targets as 3D (1.5 / 2.5 / 3.5 m/s; bands [0.8, 2.2] / [1.5, 3.5] / [2.5, 4.5]): near the corner
 * (pickAircon, X-MB-S) the peak across the jet read 1.53 / 2.15 / 3.11 m/s; mid-wall by I-MB-B2 the axis read
 * 1.42 / 2.32 / 3.31 (2.5 cm: 1.46 / 2.38 / 3.91; 10 cm: 1.35 / 2.45 / 3.64). Task 19's estimate
 * (8.75e-5, 2.375e-4, 4.75e-4) read about 1.2 / 2.1 / 3.0 with the gap, scaled by (target / measured)².
 */
export const AIRCON_FORCE_2D: readonly [0, number, number, number] = [0, 1.3e-4, 3.3e-4, 6.4e-4];

const STANDING_DIAMETER = 0.4;

/** Lattice points (i, j) inside a segment fan, by the kernel's test; grid bounds ignored. */
export function segmentCells(f: FanGpu2D): [number, number][] {
  const [nx, ny] = f.normal;
  const tx = -ny, ty = nx;
  const R = Math.ceil(f.halfLength + 1);
  const out: [number, number][] = [];
  for (let j = Math.floor(f.center[1]) - R; j <= f.center[1] + R; j++)
    for (let i = Math.floor(f.center[0]) - R; i <= f.center[0] + R; i++) {
      const dx = i - f.center[0], dy = j - f.center[1];
      const along = dx * nx + dy * ny;
      if (along < -0.5 || along >= 0.5) continue;
      const s = dx * tx + dy * ty;
      if (s >= -f.halfLength && s < f.halfLength) out.push([i, j]);
    }
  return out;
}

/**
 * The 2D actuator of `f` on a one-layer grid, or null where it has none (ceiling fans; a fan with no
 * horizontal direction). Standing: a segment of the fan's diameter across the horizontal projection of
 * dir, at the hub (x, y). Window: across the width of opening `f.openingId` (looked up in `plan`, which
 * callers pass for window fans; `f.diameter` without one), at the opening centre. Aircon: 0.8 m along the
 * wall on the first clear cells in front of the wall face (airconCenter2d), force scaled by the horizontal
 * component of dir (cos 30°). Force is normalised per cell so thrust is resolution-independent.
 */
export function fanToGpu2d(f: Fan, g: Grid, plan?: Floorplan): FanGpu2D | null {
  if (f.kind === 'ceiling') return null;
  const n3 = Math.hypot(f.dir[0], f.dir[1], f.dir[2]) || 1;
  const h = Math.hypot(f.dir[0], f.dir[1]);
  if (h < 1e-6) return null;
  const normal: [number, number] = [f.dir[0] / h + 0, f.dir[1] / h + 0];
  let center: [number, number] = [(f.pos[0] + g.margin) / g.dx - 0.5, (f.pos[1] + g.margin) / g.dx - 0.5];
  let length: number, base: number, scale = 1;
  if (f.kind === 'aircon') {
    length = f.width ?? AIRCON.width;
    center = airconCenter2d(f, normal, length, g) ?? center;
    base = AIRCON_FORCE_2D[f.level];
    scale = h / n3; // horizontal share of the thrust (cos 30°)
  } else {
    const opening = f.kind === 'window' ? plan?.openings.find((o) => o.id === f.openingId) : undefined;
    length = opening?.width ?? f.diameter ?? STANDING_DIAMETER;
    base = FAN_FORCE_2D[f.level];
  }
  const gpu: FanGpu2D = { center, normal, halfLength: Math.max(length / 2 / g.dx, 0.5), force: 0 };
  const cells = segmentCells(gpu).length;
  gpu.force = cells > 0 ? (base * scale * (length / g.dx)) / cells : 0;
  return gpu;
}

/**
 * Gap (m) between the 2D aircon segment and the first clear row in front of the wall face. A plan-slice
 * segment right against the wall drives no jet: it can only draw air along the wall face, and the low
 * pressure behind it pulls on the wall instead of pushing air into the room. The aircon2d GPU test
 * (dx 0.05, main_bed, still air, all closed, 10 s per level, peak time-mean |u| across the jet 0.5 m ahead
 * of the hub) at Task 19's forces gave, by gap: 0 m 0.08 / 0.30 / 0.56 m/s (4x the force: 0.43 / 0.73 /
 * 1.17); 0.25 m 1.09 / 2.11 / 2.55; 0.4 m 1.14 / 1.83 / 2.67; 0.6 m 0.99 / 1.62 / 3.12 (mid-wall at
 * I-MB-B2: 0.25 m 1.21 / 2.12 / 3.62, 0.4 m 1.26 / 2.41 / 3.29). With a gap the return air reaches the
 * intake from behind, as a wall unit draws room air through its top grille.
 */
export const AIRCON_GAP_2D = 0.4;

/**
 * Centre (cells) of a 2D aircon segment: AIRCON_GAP_2D in front of the first row of cells off the wall
 * face that are not SOLID in the grid's base geometry (walls only). Rows are tried from the face (the hub
 * is AIRCON.offWall off it) along the horizontal normal in quarter cells; an end of the segment may overlap
 * a side wall in every row (an aircon near a room corner), so the first row with the most clear cells is
 * taken. Null if no cell within 0.5 m of the face is clear.
 */
function airconCenter2d(f: Fan, normal: [number, number], length: number, g: Grid): [number, number] | null {
  const base = g.baseCellType ?? g.cellType;
  const fx = f.pos[0] - normal[0] * AIRCON.offWall, fy = f.pos[1] - normal[1] * AIRCON.offWall;
  const face: [number, number] = [(fx + g.margin) / g.dx - 0.5, (fy + g.margin) / g.dx - 0.5];
  const halfLength = Math.max(length / 2 / g.dx, 0.5);
  const clear = ([i, j]: [number, number]) => i >= 0 && j >= 0 && i < g.nx && j < g.ny && base[i + g.nx * j] !== CellType.SOLID;
  let bestD = -1, bestClear = 0;
  for (let d = 0; d <= 0.5 / g.dx + 1; d += 0.25) {
    const center: [number, number] = [face[0] + normal[0] * d, face[1] + normal[1] * d];
    const n = segmentCells({ center, normal, halfLength, force: 0 }).filter(clear).length;
    if (n > bestClear) { bestD = d; bestClear = n; }
  }
  if (bestD < 0) return null;
  const d = bestD + AIRCON_GAP_2D / g.dx;
  return [face[0] + normal[0] * d, face[1] + normal[1] * d];
}

/**
 * Cool-air tracer sources in 2D: the FLUID cells (current cell types) of the segment of every running
 * aircon among `fans`, sorted, without duplicates. Indices are i + nx·j on the one-layer grid.
 */
export function airconSourceCells2d(fans: readonly Fan[], g: Grid, plan?: Floorplan): Uint32Array {
  const set = new Set<number>();
  for (const f of fans) {
    if (f.kind !== 'aircon' || f.level === 0) continue;
    const s = fanToGpu2d(f, g, plan);
    if (!s || !(s.force > 0)) continue;
    for (const [i, j] of segmentCells(s)) {
      if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) continue;
      const c = i + g.nx * j;
      if (g.cellType[c] === CellType.FLUID) set.add(c);
    }
  }
  return Uint32Array.from([...set].sort((a, b) => a - b));
}

/**
 * Fan uniform (binding 9) for lbm2d.wgsl, 528 B: count (u32) + 3 pad u32, then MAX_FANS x 2 vec4:
 *   seg[2k]     = (center.xy, halfLength, force)
 *   seg[2k + 1] = (normal.xy, 0, 0)
 */
export const FANS2D_BYTES = 16 + MAX_FANS * 32;

export function packFans2d(fans: readonly FanGpu2D[]): ArrayBuffer {
  if (fans.length > MAX_FANS) throw new RangeError(`setFans: ${fans.length} fans, at most ${MAX_FANS}`);
  const buf = new ArrayBuffer(FANS2D_BYTES);
  new Uint32Array(buf, 0, 1)[0] = fans.length;
  const f = new Float32Array(buf, 16);
  fans.forEach((fan, k) => {
    f.set([fan.center[0], fan.center[1], fan.halfLength, fan.force, fan.normal[0], fan.normal[1], 0, 0], 8 * k);
  });
  return buf;
}
