import { AIRCON, MAX_FANS, fanToGpu, type Fan } from '../sim/fans';
import type { Grid } from '../plan/voxelize';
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
 * 2D aircon thrust by level (per cell, ideal count 0.8 / dx), before the cos 30° horizontal factor,
 * in makeUnits2d lattice units. TODO(Task 20): placement and calibration of the 2D aircon. NOT calibrated: an estimate from FAN_FORCE_2D (3D targets 1.5 / 2.5 / 3.5 m/s vs the standing fan's
 * ~1.2 / 2.0 / 2.9, force ~ u², over cos 30°). The aircon2d harness diagnostic (dx 0.05, main_bed on
 * X-MB-S, still air, all closed, 10 s) measured only 0.43 / 0.88 / 0.19 m/s at 0.5 m: in a plan slice the
 * segment 0.15 m off the wall can only draw air through that gap, so the jet is starved and unsteady.
 */
export const AIRCON_FORCE_2D: readonly [0, number, number, number] = [0, 8.75e-5, 2.375e-4, 4.75e-4];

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
 * dir, at the hub (x, y). Window: across the width of opening `f.openingId` (looked up in `plan`;
 * `f.diameter` without one; TODO(Task 20): callers must pass `plan` for window fans), at the opening centre. Aircon: 0.8 m along the wall at fanToGpu's outlet centre, force scaled by the
 * horizontal component of dir (cos 30°). Force is normalised per cell so thrust is resolution-independent.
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
    const c3 = fanToGpu(f, g).center; // includes the minimum outlet offset off the wall
    center = [c3[0], c3[1]];
    length = f.width ?? AIRCON.width;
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
