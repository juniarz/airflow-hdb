import { pointInPolygon, wallLength, wallPoint } from '../plan/geometry';
import type { Floorplan, Wall } from '../plan/schema';
import type { Grid } from '../plan/voxelize';

export type FanKind = 'standing' | 'ceiling' | 'window' | 'aircon';

/** Plan metres (x, y, height z); `dir` is a unit vector. */
export interface Fan {
  id: string;
  kind: FanKind;
  pos: [number, number, number];
  dir: [number, number, number];
  level: 0 | 1 | 2 | 3;
  openingId?: string;
  /** Disc diameter in metres. Set by makeFan for window fans (it depends on the opening); else the kind's default. */
  diameter?: number;
  /** Aircon outlet width (along the wall) and height in metres; set by makeFan('aircon'). */
  width?: number;
  height?: number;
}

/** Cell units: `center` in cell-index coordinates, `radius` in cells, `force` in lattice force density. */
export interface FanGpu {
  center: [number, number, number];
  normal: [number, number, number];
  radius: number;
  force: number;
  /**
   * Rectangular actuator (aircon), in cells: when halfWidth > 0 the kernel tests |r·tangent| < halfWidth
   * and |r·bitangent| < halfHeight (bitangent = normal × tangent) instead of the disc radius.
   */
  halfWidth?: number;
  halfHeight?: number;
  tangent?: [number, number, number];
}

/**
 * Lattice force density per FLUID cell of the disc, by level. Actuator-disc estimate for a 1-cell-thick
 * disc: u ≈ sqrt(2f) (lattice), targeting 1.5, 2.5 and 3.5 m/s at 5 m/s ↔ 0.1, i.e. f = u²/2 with
 * u = 0.03, 0.05, 0.07. Final values, unscaled: fanJet (10 cm, still air, all openings closed, standing
 * fan in living_dining, speed on the axis 0.5 m ahead after 10 s) measured L1 1.23, L2 2.03, L3 2.87 m/s,
 * inside the required L1 [0.8, 2.0] and L3 [2.5, 4.5].
 */
export const FAN_FORCE: readonly [0, number, number, number] = [0, 4.5e-4, 1.25e-3, 2.45e-3];

/**
 * Aircon force by level: the lattice force density per cell of a 0.8 x 0.15 m outlet one cell thick, if
 * exactly (0.8 x 0.15) / dx² cells were forced. fanToGpu rescales it by that ideal count over the cells the
 * rectangle actually covers, so the thrust is the same at any dx and sub-cell position. Separate from
 * FAN_FORCE: the outlet is much smaller, so its jet decays faster. Calibrated by the GPU airconJet test
 * (dx 0.1, closed main_bed, still air, 10 s per level, |u| averaged over the 3 x 3 cells around
 * hub + 0.5 m along dir), targeting 1.5 / 2.5 / 3.5 m/s: measured L 1.49, M 2.50, H 3.53 m/s (required
 * L [0.8, 2.2], M [1.5, 3.5], H [2.5, 4.5]). Same test, same values: dx 0.125 gave 1.43 / 2.40 / 3.34,
 * dx 0.15 gave 1.06 / 1.76 / 2.45 and dx 0.2 gave 0.64 / 1.12 / 1.57 (a 3 x 3 patch there is 0.6 m tall).
 */
export const AIRCON_FORCE: readonly [0, number, number, number] = [0, 2.0e-3, 5.6e-3, 1.09e-2];

export const MAX_FANS = 16;

/** Aircon geometry (metres, degrees). */
export const AIRCON = { hub: 2.2, offWall: 0.15, width: 0.8, height: 0.15, tiltDeg: 30, snap: 0.5, endClear: 0.4 } as const;

/** Minimum distance (cells) from the wall face to an aircon's GPU outlet centre; see fanToGpu. */
const OUTLET_MIN_OFF_CELLS = 1.5;

const DIAMETER: Record<FanKind, number> = { standing: 0.4, ceiling: 1.2, window: 0, aircon: 0 };
const HUB: Record<'standing' | 'ceiling', number> = { standing: 1.0, ceiling: 2.3 };
/** Distance off the wall centreline used to decide which side a room is on (as in stats.ts). */
const PROBE = 0.3;

let nextId = 1;

export interface WallFace {
  wall: Wall;
  /** Point on the face nearest `at` (kept >= AIRCON.endClear from the wall ends). */
  point: [number, number];
  /** Unit normal of the face, pointing away from the wall toward `at`. */
  normal: [number, number];
  /** Distance from `at` to the face (0 if `at` is inside the wall). */
  distance: number;
}

/**
 * The wall face nearest plan point `at`, if within `maxDist` m: distance to the wall's centreline segment
 * minus thickness / 2, on the side of the wall where `at` lies.
 */
export function nearestWallFace(at: [number, number], plan: Floorplan, maxDist: number): WallFace | null {
  let best: WallFace | null = null;
  for (const w of plan.walls) {
    const len = wallLength(w);
    if (len === 0) continue;
    const ux = (w.b[0] - w.a[0]) / len, uy = (w.b[1] - w.a[1]) / len;
    const rx = at[0] - w.a[0], ry = at[1] - w.a[1];
    const t = rx * ux + ry * uy;
    const s = -rx * uy + ry * ux; // signed offset along the left normal (-uy, ux)
    const tc = Math.max(0, Math.min(len, t));
    const distance = Math.max(0, Math.hypot(rx - tc * ux, ry - tc * uy) - w.thickness / 2);
    if (distance > maxDist || (best && distance >= best.distance)) continue;
    const side = s < 0 ? -1 : 1;
    const nx = -uy * side + 0, ny = ux * side + 0;
    const lo = Math.min(AIRCON.endClear, len / 2), hi = Math.max(len - AIRCON.endClear, len / 2);
    const tp = Math.max(lo, Math.min(hi, t));
    const h = w.thickness / 2;
    best = { wall: w, point: [w.a[0] + ux * tp + nx * h, w.a[1] + uy * tp + ny * h], normal: [nx, ny], distance };
  }
  return best;
}

/**
 * A fan of `kind` at plan point `at`, level 2. Standing: hub 1.0 m, pointing +x (callers may override
 * `dir`). Ceiling: hub 2.3 m, blowing down. Window: `at` is ignored; centred on opening `openingId`,
 * diameter min(width, head − sill), blowing inward (from 'outside' into the room; toward rooms[1] if
 * neither side is outside). Aircon: snapped to the wall face nearest `at` (within 0.5 m; throws if none),
 * hub 0.15 m off the face at 2.2 m, blowing along the face normal tilted 30° down, outlet 0.8 x 0.15 m.
 */
export function makeFan(kind: FanKind, at: [number, number], plan: Floorplan, openingId?: string): Fan {
  const id = `fan-${nextId++}`;
  if (kind === 'aircon') {
    const face = nearestWallFace(at, plan, AIRCON.snap);
    if (!face) throw new Error(`makeFan: no wall face within ${AIRCON.snap} m of (${at[0]}, ${at[1]})`);
    const [nx, ny] = face.normal;
    const t = (AIRCON.tiltDeg * Math.PI) / 180;
    return {
      id, kind,
      pos: [face.point[0] + nx * AIRCON.offWall, face.point[1] + ny * AIRCON.offWall, AIRCON.hub],
      dir: [nx * Math.cos(t) + 0, ny * Math.cos(t) + 0, -Math.sin(t)],
      level: 2, width: AIRCON.width, height: AIRCON.height,
    };
  }
  if (kind !== 'window') {
    const dir: [number, number, number] = kind === 'ceiling' ? [0, 0, -1] : [1, 0, 0];
    return { id, kind, pos: [at[0], at[1], HUB[kind]], dir, level: 2 };
  }
  if (openingId === undefined) throw new Error('makeFan: a window fan needs an openingId');
  const op = plan.openings.find((o) => o.id === openingId);
  if (!op) throw new Error(`makeFan: no opening '${openingId}'`);
  const w = plan.walls.find((x) => x.id === op.wallId);
  if (!w) throw new Error(`makeFan: opening '${openingId}' has no wall '${op.wallId}'`);
  const len = wallLength(w);
  const ux = len === 0 ? 1 : (w.b[0] - w.a[0]) / len;
  const uy = len === 0 ? 0 : (w.b[1] - w.a[1]) / len;
  const px = -uy, py = ux;
  const mid = wallPoint(w, op.offset + op.width / 2);

  // Target side: the room when one side is outside, else rooms[1].
  const target = op.rooms[1] === 'outside' ? op.rooms[0] : op.rooms[1];
  const plus: [number, number] = [mid[0] + px * PROBE, mid[1] + py * PROBE];
  const room = plan.rooms.find((r) => r.id === target);
  const plusIsTarget = target === 'outside'
    ? !plan.rooms.some((r) => pointInPolygon(plus, r.polygon))
    : !!room && pointInPolygon(plus, room.polygon);
  const s = plusIsTarget ? 1 : -1;
  return {
    id, kind, openingId,
    pos: [mid[0], mid[1], (op.sill + op.head) / 2],
    dir: [s * px + 0, s * py + 0, 0],
    level: 2,
    diameter: Math.min(op.width, op.head - op.sill),
  };
}

/** Exact inverse of cellCenter: a fan at a cell centre maps to that cell's (i, j, k). */
export function fanToGpu(f: Fan, g: Grid): FanGpu {
  const [x, y, z] = f.pos;
  const n = Math.hypot(f.dir[0], f.dir[1], f.dir[2]) || 1;
  const center: [number, number, number] = [(x + g.margin) / g.dx - 0.5, (y + g.margin) / g.dx - 0.5, z / g.dx + 0.5];
  const normal: [number, number, number] = [f.dir[0] / n, f.dir[1] / n, f.dir[2] / n];
  if (f.kind === 'aircon') {
    // Tangent: horizontal, along the wall (z × normal); +x if the normal is vertical.
    const th = Math.hypot(normal[0], normal[1]);
    const tangent: [number, number, number] = th > 1e-9 ? [-normal[1] / th + 0, normal[0] / th + 0, 0] : [1, 0, 0];
    const w = f.width ?? AIRCON.width, h = f.height ?? AIRCON.height;
    // Minimum half sizes (cells) so the one-cell-thick outlet always covers at least one cell in every
    // tangent column: 0.5 along the (horizontal) tangent; 0.75 along the bitangent, since with the 30°
    // tilt a 1 x 1 cross-section can miss every cell centre (it does at dx 0.2), while 1 x 1.5 never does.
    const halfWidth = Math.max(w / 2 / g.dx, 0.5), halfHeight = Math.max(h / 2 / g.dx, 0.75);
    // Keep the outlet >= 1.5 cells off the wall face: a one-cell layer right against a wall drives a
    // pressure jump against the wall instead of a jet (at dx 0.125 it lost ~80% of the jet speed).
    const extra = Math.max(0, OUTLET_MIN_OFF_CELLS * g.dx - AIRCON.offWall) / g.dx;
    if (th > 1e-9) { center[0] += (normal[0] / th) * extra; center[1] += (normal[1] / th) * extra; }
    const gpu: FanGpu = { center, normal, radius: 0, force: 0, tangent, halfWidth, halfHeight };
    // Thrust ~ force x (cells forced) x dx², so scale to the outlet's true area w x h: the same thrust
    // at any dx and wherever the centre falls between cells (the count varies 1-3 per column).
    const cells = rectCellCount(gpu);
    gpu.force = cells > 0 ? (AIRCON_FORCE[f.level] * (w * h)) / (g.dx * g.dx) / cells : 0;
    return gpu;
  }
  const diameter = f.diameter ?? DIAMETER[f.kind];
  return { center, normal, radius: diameter / 2 / g.dx, force: FAN_FORCE[f.level] };
}

/**
 * Lattice points (integer cell coordinates, cell types and grid bounds ignored) inside a rectangular
 * actuator: the kernel's test, d·normal in [-0.5, 0.5), d·tangent in [-halfWidth, halfWidth) and
 * d·bitangent in [-halfHeight, halfHeight), with d = cell - center and bitangent = normal × tangent.
 * Also the cool-air tracer's source cells (see sourceCells in tracer.ts).
 */
export function rectCells(f: FanGpu): [number, number, number][] {
  const n = f.normal, t = f.tangent ?? [1, 0, 0], hw = f.halfWidth ?? 0, hh = f.halfHeight ?? 0;
  const b = [n[1] * t[2] - n[2] * t[1], n[2] * t[0] - n[0] * t[2], n[0] * t[1] - n[1] * t[0]];
  const R = Math.ceil(hw + hh + 1);
  const out: [number, number, number][] = [];
  for (let i = Math.floor(f.center[0]) - R; i <= f.center[0] + R; i++)
    for (let j = Math.floor(f.center[1]) - R; j <= f.center[1] + R; j++)
      for (let k = Math.floor(f.center[2]) - R; k <= f.center[2] + R; k++) {
        const d = [i - f.center[0], j - f.center[1], k - f.center[2]];
        const along = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
        if (along < -0.5 || along >= 0.5) continue;
        const s = d[0] * t[0] + d[1] * t[1] + d[2] * t[2];
        const q = d[0] * b[0] + d[1] * b[1] + d[2] * b[2];
        if (s >= -hw && s < hw && q >= -hh && q < hh) out.push([i, j, k]);
      }
  return out;
}

/** Number of lattice points inside a rectangular actuator (see rectCells). */
export function rectCellCount(f: FanGpu): number {
  return rectCells(f).length;
}

/**
 * Fan uniform (binding 9), 784 B: count (u32) + 3 pad u32, then MAX_FANS x 3 vec4 per fan k:
 *   disc[3k]     = (center.xyz, radius)      for a disc;  (center.xyz, halfHeight) for a rectangle
 *   disc[3k + 1] = (normal.xyz, force)
 *   disc[3k + 2] = (tangent.xyz, halfWidth)  for a rectangle; zero for a disc (halfWidth 0 selects the disc)
 */
export const FANS_BYTES = 16 + MAX_FANS * 48;

export function packFans(fans: readonly FanGpu[]): ArrayBuffer {
  if (fans.length > MAX_FANS) throw new RangeError(`setFans: ${fans.length} fans, at most ${MAX_FANS}`);
  const buf = new ArrayBuffer(FANS_BYTES);
  new Uint32Array(buf, 0, 1)[0] = fans.length;
  const f = new Float32Array(buf, 16);
  fans.forEach((fan, k) => {
    const hw = fan.halfWidth ?? 0;
    const rect = hw > 0;
    const t = fan.tangent ?? [0, 0, 0];
    f.set([
      fan.center[0], fan.center[1], fan.center[2], rect ? (fan.halfHeight ?? 0.5) : fan.radius,
      fan.normal[0], fan.normal[1], fan.normal[2], fan.force,
      rect ? t[0] : 0, rect ? t[1] : 0, rect ? t[2] : 0, rect ? hw : 0,
    ], 12 * k);
  });
  return buf;
}
