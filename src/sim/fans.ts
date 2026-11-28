import { pointInPolygon, wallLength, wallPoint } from '../plan/geometry';
import type { Floorplan } from '../plan/schema';
import type { Grid } from '../plan/voxelize';

export type FanKind = 'standing' | 'ceiling' | 'window';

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
}

/** Cell units: `center` in cell-index coordinates, `radius` in cells, `force` in lattice force density. */
export interface FanGpu {
  center: [number, number, number];
  normal: [number, number, number];
  radius: number;
  force: number;
}

/**
 * Lattice force density per FLUID cell of the disc, by level. Actuator-disc estimate for a 1-cell-thick
 * disc: u ≈ sqrt(2f) (lattice), targeting 1.5, 2.5 and 3.5 m/s at 5 m/s ↔ 0.1, i.e. f = u²/2 with
 * u = 0.03, 0.05, 0.07. Final values, unscaled: fanJet (10 cm, still air, all openings closed, standing
 * fan in living_dining, speed on the axis 0.5 m ahead after 10 s) measured L1 1.23, L2 2.03, L3 2.87 m/s,
 * inside the required L1 [0.8, 2.0] and L3 [2.5, 4.5].
 */
export const FAN_FORCE: readonly [0, number, number, number] = [0, 4.5e-4, 1.25e-3, 2.45e-3];

export const MAX_FANS = 16;

const DIAMETER: Record<FanKind, number> = { standing: 0.4, ceiling: 1.2, window: 0 };
const HUB: Record<Exclude<FanKind, 'window'>, number> = { standing: 1.0, ceiling: 2.3 };
/** Distance off the wall centreline used to decide which side a room is on (as in stats.ts). */
const PROBE = 0.3;

let nextId = 1;

/**
 * A fan of `kind` at plan point `at`, level 2. Standing: hub 1.0 m, pointing +x (callers may override
 * `dir`). Ceiling: hub 2.3 m, blowing down. Window: `at` is ignored; centred on opening `openingId`,
 * diameter min(width, head − sill), blowing inward (from 'outside' into the room; toward rooms[1] if
 * neither side is outside).
 */
export function makeFan(kind: FanKind, at: [number, number], plan: Floorplan, openingId?: string): Fan {
  const id = `fan-${nextId++}`;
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
  const diameter = f.diameter ?? DIAMETER[f.kind];
  return {
    center: [(x + g.margin) / g.dx - 0.5, (y + g.margin) / g.dx - 0.5, z / g.dx + 0.5],
    normal: [f.dir[0] / n, f.dir[1] / n, f.dir[2] / n],
    radius: diameter / 2 / g.dx,
    force: FAN_FORCE[f.level],
  };
}
