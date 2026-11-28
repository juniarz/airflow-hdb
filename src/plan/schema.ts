import { wallLength } from './geometry';

export type Vec2 = [number, number];

export interface Wall {
  id: string;
  a: Vec2;
  b: Vec2;
  thickness: number;
  structural: boolean;
  exterior: boolean;
}

export type OpeningKind = 'window' | 'door' | 'grille';

export interface Opening {
  id: string;
  kind: OpeningKind;
  wallId: string;
  offset: number;
  width: number;
  sill: number;
  head: number;
  openFraction: number;
  initiallyOpen: boolean;
  rooms: [string, string]; // 'outside' allowed
}

export interface Room {
  id: string;
  name: string;
  polygon: Vec2[];
}

export interface Floorplan {
  ceiling: number;
  northAngleDeg: number;
  walls: Wall[];
  openings: Opening[];
  rooms: Room[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isVec2 = (v: unknown): v is Vec2 =>
  Array.isArray(v) && v.length === 2 && isNum(v[0]) && isNum(v[1]);

/** Validates untrusted input; throws one Error listing every problem found. */
export function validateFloorplan(raw: unknown): Floorplan {
  const errs: string[] = [];
  if (!isObj(raw)) throw new Error('floorplan: expected an object');

  if (!isNum(raw.ceiling) || raw.ceiling <= 0) errs.push('ceiling: must be a positive number');
  if (!isNum(raw.northAngleDeg)) errs.push('northAngleDeg: must be a number');
  for (const k of ['walls', 'openings', 'rooms'] as const) {
    if (!Array.isArray(raw[k])) errs.push(`${k}: must be an array`);
  }
  if (errs.length) throw new Error(errs.join('\n'));

  const ceiling = raw.ceiling as number;
  const walls = new Map<string, Wall>();
  const rooms = new Set<string>();

  (raw.walls as unknown[]).forEach((w, i) => {
    if (!isObj(w) || typeof w.id !== 'string') { errs.push(`walls[${i}]: missing string id`); return; }
    const id = w.id;
    if (walls.has(id)) errs.push(`wall ${id}: duplicate id`);
    if (!isVec2(w.a)) errs.push(`wall ${id}: a must be [x, y]`);
    if (!isVec2(w.b)) errs.push(`wall ${id}: b must be [x, y]`);
    if (!isNum(w.thickness) || w.thickness <= 0) errs.push(`wall ${id}: thickness must be positive`);
    if (typeof w.structural !== 'boolean') errs.push(`wall ${id}: structural must be boolean`);
    if (typeof w.exterior !== 'boolean') errs.push(`wall ${id}: exterior must be boolean`);
    walls.set(id, w as unknown as Wall);
  });

  (raw.rooms as unknown[]).forEach((r, i) => {
    if (!isObj(r) || typeof r.id !== 'string') { errs.push(`rooms[${i}]: missing string id`); return; }
    if (rooms.has(r.id)) errs.push(`room ${r.id}: duplicate id`);
    rooms.add(r.id);
    if (typeof r.name !== 'string') errs.push(`room ${r.id}: name must be a string`);
    if (!Array.isArray(r.polygon) || r.polygon.length < 3 || !r.polygon.every(isVec2)) {
      errs.push(`room ${r.id}: polygon must have at least 3 [x, y] points`);
    }
  });

  const seen = new Set<string>();
  (raw.openings as unknown[]).forEach((o, i) => {
    if (!isObj(o) || typeof o.id !== 'string') { errs.push(`openings[${i}]: missing string id`); return; }
    const id = o.id;
    if (seen.has(id)) errs.push(`opening ${id}: duplicate id`);
    seen.add(id);
    if (o.kind !== 'window' && o.kind !== 'door' && o.kind !== 'grille') {
      errs.push(`opening ${id}: kind must be window, door or grille`);
    }
    const wall = typeof o.wallId === 'string' ? walls.get(o.wallId) : undefined;
    if (!wall) errs.push(`opening ${id}: wallId '${String(o.wallId)}' does not match any wall`);

    const numsOk = isNum(o.offset) && isNum(o.width);
    if (!isNum(o.offset) || o.offset < 0) errs.push(`opening ${id}: offset must be a number >= 0`);
    if (!isNum(o.width) || o.width <= 0) errs.push(`opening ${id}: width must be positive`);
    if (wall && numsOk && isVec2(wall.a) && isVec2(wall.b)) {
      const len = wallLength(wall);
      if ((o.offset as number) + (o.width as number) > len + 1e-6) {
        errs.push(`opening ${id}: offset + width (${(o.offset as number) + (o.width as number)}) exceeds wall ${wall.id} length ${len}`);
      }
    }

    if (!isNum(o.sill) || !isNum(o.head)) {
      errs.push(`opening ${id}: sill and head must be numbers`);
    } else {
      if (o.sill < 0) errs.push(`opening ${id}: sill must be >= 0`);
      if (o.sill >= o.head) errs.push(`opening ${id}: sill (${o.sill}) must be below head (${o.head})`);
      if (o.head > ceiling) errs.push(`opening ${id}: head (${o.head}) exceeds ceiling (${ceiling})`);
    }
    if (!isNum(o.openFraction) || o.openFraction <= 0 || o.openFraction > 1) {
      errs.push(`opening ${id}: openFraction must be in (0, 1]`);
    }
    if (typeof o.initiallyOpen !== 'boolean') errs.push(`opening ${id}: initiallyOpen must be boolean`);
    if (!Array.isArray(o.rooms) || o.rooms.length !== 2) {
      errs.push(`opening ${id}: rooms must be a pair of room ids`);
    } else {
      for (const r of o.rooms) {
        if (r !== 'outside' && !(typeof r === 'string' && rooms.has(r))) {
          errs.push(`opening ${id}: rooms entry '${String(r)}' is neither a room id nor 'outside'`);
        }
      }
    }
  });

  if (errs.length) throw new Error(`Invalid floorplan:\n${errs.join('\n')}`);
  return raw as unknown as Floorplan;
}
