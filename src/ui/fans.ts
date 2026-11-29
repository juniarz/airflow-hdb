import type { Floorplan } from '../plan/schema';
import { CellType, idx, type Grid } from '../plan/voxelize';
import { AIRCON, MAX_FANS, makeFan, nearestWallFace, type Fan, type FanKind } from '../sim/fans';

export type PlaceResult = { ok: true } | { ok: false; reason: string };

/** Hub height (m) of floor-placed fans. */
const HUB_HEIGHT = { standing: 1.0, ceiling: 2.3, aircon: AIRCON.hub } as const;
export const hubHeight = (kind: Exclude<FanKind, 'window'>): number => HUB_HEIGHT[kind];

const tooMany = (): PlaceResult => ({ ok: false, reason: `At most ${MAX_FANS} fans.` });

/**
 * Whether a standing, ceiling or aircon fan may go at plan point `at`. OK only if the hub cell (the cell
 * containing (x, y, hub height)) is FLUID with roomId != 0, and `fanCount` (fans already in the
 * scenario) is below MAX_FANS. The count is a parameter so the limit is testable without a UI.
 * Aircon: `at` must be within 0.5 m of a wall face, and the hub checked is the snapped one (makeFan).
 */
export function canPlaceFan(kind: FanKind, at: [number, number], plan: Floorplan, g: Grid, fanCount = 0): PlaceResult {
  if (fanCount >= MAX_FANS) return tooMany();
  if (kind === 'window') return { ok: false, reason: 'Pick an opening for a window fan.' };
  let hub: [number, number] = at;
  if (kind === 'aircon') {
    if (!nearestWallFace(at, plan, AIRCON.snap)) return { ok: false, reason: 'Click the floor next to a wall (within 0.5 m) for an aircon.' };
    const p = makeFan('aircon', at, plan).pos;
    hub = [p[0], p[1]];
  }
  const i = Math.floor((hub[0] + g.margin) / g.dx);
  const j = Math.floor((hub[1] + g.margin) / g.dx);
  // cellCenter puts cell k at height (k - 0.5) dx, so cell k spans [(k - 1) dx, k dx); a 2D grid
  // (nz = 1) has its one layer at the plan height, so the hub is tested there
  const k = g.nz === 1 ? 0 : Math.floor(hubHeight(kind) / g.dx) + 1;
  if (i < 0 || i >= g.nx || j < 0 || j >= g.ny || k < 0 || k >= g.nz) return { ok: false, reason: 'Place the fan inside the flat.' };
  const c = idx(g, i, j, k);
  if (g.roomId[c] === 0) return { ok: false, reason: 'Place the fan inside the flat.' };
  if (g.cellType[c] !== CellType.FLUID) return { ok: false, reason: 'That spot is inside a wall. Pick open floor.' };
  return { ok: true };
}

/** A window fan sits at an opening's centre: the opening must exist, be open and not already have a fan. */
export function canPlaceWindowFan(openingId: string, plan: Floorplan, open: Record<string, boolean>, fans: readonly Fan[]): PlaceResult {
  if (fans.length >= MAX_FANS) return tooMany();
  const op = plan.openings.find((o) => o.id === openingId);
  if (!op) return { ok: false, reason: `No opening '${openingId}'.` };
  if (!(open[op.id] ?? op.initiallyOpen)) return { ok: false, reason: `${op.id} is closed. Open it first.` };
  if (fans.some((f) => f.openingId === op.id)) return { ok: false, reason: `${op.id} already has a fan.` };
  return { ok: true };
}

/** Plan axes, z up. Yaw runs from +x toward +y; tilt rotates toward +z. Unit length. */
export function yawToDir(yawDeg: number, tiltDeg: number): [number, number, number] {
  const y = (yawDeg * Math.PI) / 180, t = (tiltDeg * Math.PI) / 180;
  return [Math.cos(t) * Math.cos(y), Math.cos(t) * Math.sin(y), Math.sin(t)];
}

/** Inverse of yawToDir (yaw is 0 for a vertical direction). */
export function dirToYawTilt(d: readonly [number, number, number]): { yaw: number; tilt: number } {
  const n = Math.hypot(d[0], d[1], d[2]) || 1;
  return {
    yaw: (Math.atan2(d[1], d[0]) * 180) / Math.PI,
    tilt: (Math.asin(Math.max(-1, Math.min(1, d[2] / n))) * 180) / Math.PI,
  };
}

/** Reversed direction, with no negative zeros (so a URL round trip still deep-equals). */
export function reverseDir(d: readonly [number, number, number]): [number, number, number] {
  return [-d[0] + 0, -d[1] + 0, -d[2] + 0];
}

/** Whether a window fan blows inward (along makeFan's default direction for its opening). */
export function windowFanBlowsIn(f: Fan, plan: Floorplan): boolean {
  if (f.kind !== 'window' || f.openingId === undefined) return true;
  const d = makeFan('window', [0, 0], plan, f.openingId).dir;
  return f.dir[0] * d[0] + f.dir[1] * d[1] + f.dir[2] * d[2] >= 0;
}

/** The In/Out toggle on a window-fan row: the fan's direction negated. */
export function toggleWindowFanDir(f: Fan): Fan['dir'] {
  return reverseDir(f.dir);
}

let nextFanNumber = 1;
/** Short incrementing id: f1, f2, ... Skips ids already taken. */
export function newFanId(existing: readonly Fan[]): string {
  for (;;) {
    const id = `f${nextFanNumber++}`;
    if (!existing.some((f) => f.id === id)) return id;
  }
}

/** A small DOM toast that removes itself after `ms`. */
export function showToast(text: string, ms = 3000): void {
  let host = document.getElementById('toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    document.body.append(host);
  }
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  host.append(t);
  setTimeout(() => t.remove(), ms);
}
