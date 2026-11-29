import type { Floorplan } from '../plan/schema';
import { pointInPolygon } from '../plan/geometry';
import { AIRCON, MAX_FANS, makeFan, type Fan } from '../sim/fans';
import { FURNITURE_PRESETS, MAX_BLOCKS, canPlaceBlock, type Block } from '../plan/furniture';
import {
  DEFAULT_PERF, PARTICLES_MAX, PARTICLES_STEP, PERF_MARGINS, PERF_RES2D, PERF_RESOLUTIONS, PERF_Z2D, type PerfSettings,
} from '../config';

export interface Scenario {
  windFromDeg: number;
  windSpeed: number;
  open: Record<string, boolean>;
  fans: Fan[];
  /** Furniture blocks, at most MAX_BLOCKS. */
  furniture: Block[];
}

export const WIND_PRESETS = {
  sw: { fromDeg: 225, speed: 2.5 },
  ne: { fromDeg: 45, speed: 3 },
  calm: { speed: 0.3 },
} as const;

export type WindPresetName = keyof typeof WIND_PRESETS;

/** SW monsoon, every opening at its `initiallyOpen` state, no fans, no furniture. */
export function defaultScenario(plan: Floorplan): Scenario {
  return {
    windFromDeg: WIND_PRESETS.sw.fromDeg,
    windSpeed: WIND_PRESETS.sw.speed,
    open: Object.fromEntries(plan.openings.map((o) => [o.id, o.initiallyOpen])),
    fans: [],
    furniture: [],
  };
}

/** A wind preset applied to `s`; calm keeps the direction. */
export function windPreset(s: Scenario, name: WindPresetName): Scenario {
  const p = WIND_PRESETS[name];
  return { ...s, windSpeed: p.speed, windFromDeg: 'fromDeg' in p ? p.fromDeg : s.windFromDeg };
}

const PANEL_SUFFIX = /^(.+)-(\d+)$/;

/**
 * The window an opening belongs to: a panel id `<parent>-<n>` maps to `<parent>` when another
 * panel of that parent is also in `ids`; any other id (doors, unsplit windows) is its own group.
 */
export function windowGroup(id: string, ids: readonly string[]): string {
  const m = PANEL_SUFFIX.exec(id);
  if (!m) return id;
  const parent = m[1];
  return ids.some((o) => o !== id && PANEL_SUFFIX.exec(o)?.[1] === parent) ? parent : id;
}

const NIGHT_CLOSED = ['D-MB', 'D-B2', 'D-B3'];
/** Bedroom windows (window groups): every panel of each is opened. */
const NIGHT_OPEN = ['W-MB-S', 'W-B2-S', 'W-B3-S'];

export function openingPreset(plan: Floorplan, s: Scenario, p: 'allOpen' | 'allClosed' | 'night'): Scenario {
  const open = { ...s.open };
  if (p === 'allOpen' || p === 'allClosed') for (const o of plan.openings) open[o.id] = p === 'allOpen';
  else {
    const ids = plan.openings.map((o) => o.id);
    for (const id of NIGHT_CLOSED) open[id] = false;
    for (const id of ids) if (NIGHT_OPEN.includes(windowGroup(id, ids))) open[id] = true;
  }
  return { ...s, open };
}

// ---------------------------------------------------------------------------------------------
// URL persistence
//
// Hash: `#s=<cur>&a=<slotA>&b=<slotB>&p=<perf>` (a, b and p optional; p is encodePerf's
// plain text, below). s, a and b are each the URL-safe base64
// (`+/` -> `-_`, no padding) of the UTF-8 bytes of compact JSON:
//   { w: [windFromDeg, windSpeed], o: { <openingId>: boolean }, f: [ [id, kind, pos, dir, level, openingId?, diameter?] ],
//     u: [ [id, preset | null, x, y, length, width, height, bottom, rotationDeg] ] }
// `u` (furniture) is left out when there is none; a payload without it decodes to no furniture.
// Aircon outlets are always 0.8 x 0.15 m, so width and height are not encoded (decode restores them).
// Base64url never contains `&` or `=`, so the fields split safely.
// ---------------------------------------------------------------------------------------------

export type SlotName = 'A' | 'B';

function toB64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64Url(s: string): string {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function encodeScenario(s: Scenario): string {
  const f = s.fans.map((x) => {
    const row: unknown[] = [x.id, x.kind, x.pos, x.dir, x.level];
    if (x.openingId !== undefined || x.diameter !== undefined) row.push(x.openingId ?? null);
    if (x.diameter !== undefined) row.push(x.diameter);
    return row;
  });
  const u = s.furniture.map((b) => [b.id, b.preset ?? null, b.x, b.y, b.length, b.width, b.height, b.bottom, b.rotationDeg]);
  return toB64Url(JSON.stringify({ w: [s.windFromDeg, s.windSpeed], o: s.open, f, ...(u.length ? { u } : {}) }));
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const vec3 = (v: unknown): [number, number, number] | null =>
  Array.isArray(v) && v.length === 3 && v.every(isNum) ? [v[0], v[1], v[2]] : null;
const KINDS: readonly string[] = ['standing', 'ceiling', 'window', 'aircon'];

function decodeFans(raw: unknown, plan: Floorplan): Fan[] {
  if (!Array.isArray(raw)) return [];
  const out: Fan[] = [];
  const used = new Set<string>();
  const ids = new Set<string>(); // ids claimed by the input, so a re-assigned id never steals one
  for (const r of raw) if (Array.isArray(r) && typeof r[0] === 'string') ids.add(r[0]);
  let next = 1;
  for (const r of raw) {
    if (out.length >= MAX_FANS) break;
    if (!Array.isArray(r)) continue;
    const [id, kind, posRaw, dirRaw, level, openingId, diameter] = r as unknown[];
    if (typeof kind !== 'string' || !KINDS.includes(kind)) continue;
    const pos = vec3(posRaw), dir = vec3(dirRaw);
    if (!pos || !dir) continue;
    if (typeof level !== 'number' || !Number.isInteger(level) || level < 0 || level > 3) continue;
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    if (!(len > 1e-9)) continue;
    const unit: [number, number, number] = Math.abs(len - 1) < 1e-9 ? dir : [dir[0] / len, dir[1] / len, dir[2] / len];
    let fan: Fan;
    if (kind === 'window') {
      if (typeof openingId !== 'string' || !plan.openings.some((o) => o.id === openingId)) continue;
      // geometry comes from the opening itself, so a hand-edited pos or diameter cannot misplace it
      const g = makeFan('window', [0, 0], plan, openingId);
      fan = { ...g, id: '', dir: unit, level: level as Fan['level'] }; // stored direction kept
    } else {
      if (pos[2] < 0 || pos[2] > plan.ceiling) continue;
      if (!plan.rooms.some((room) => pointInPolygon([pos[0], pos[1]], room.polygon))) continue;
      fan = { id: '', kind: kind as Fan['kind'], pos, dir: unit, level: level as Fan['level'] };
      if (kind === 'aircon') { fan.width = AIRCON.width; fan.height = AIRCON.height; } // fixed outlet, not encoded
      else if (isNum(diameter) && diameter > 0 && diameter <= 3) fan.diameter = diameter;
    }
    let fid = typeof id === 'string' && id !== '' && !used.has(id) ? id : '';
    if (!fid) {
      while (used.has(`f${next}`) || ids.has(`f${next}`)) next++;
      fid = `f${next++}`;
    }
    used.add(fid);
    fan.id = fid;
    out.push(fan);
  }
  return out;
}

/** Blocks from `u`: invalid ones (bad numbers, too big, centre outside the flat) are dropped; ids as for fans. */
function decodeFurniture(raw: unknown, plan: Floorplan): Block[] {
  if (!Array.isArray(raw)) return [];
  const out: Block[] = [];
  const used = new Set<string>();
  const ids = new Set<string>();
  for (const r of raw) if (Array.isArray(r) && typeof r[0] === 'string') ids.add(r[0]);
  let next = 1;
  for (const r of raw) {
    if (out.length >= MAX_BLOCKS) break;
    if (!Array.isArray(r) || r.length !== 9) continue;
    const [id, preset, x, y, length, width, height, bottom, rot] = r as unknown[];
    const nums = [x, y, length, width, height, bottom, rot];
    if (!nums.every(isNum)) continue;
    const b: Block = {
      id: '', x: x as number, y: y as number, length: length as number, width: width as number,
      height: height as number, bottom: bottom as number, rotationDeg: (((rot as number) % 360) + 360) % 360,
    };
    if (typeof preset === 'string' && Object.prototype.hasOwnProperty.call(FURNITURE_PRESETS, preset)) b.preset = preset;
    if (!canPlaceBlock(b, plan)) continue;
    let bid = typeof id === 'string' && id !== '' && !used.has(id) ? id : '';
    if (!bid) {
      while (used.has(`b${next}`) || ids.has(`b${next}`)) next++;
      bid = `b${next++}`;
    }
    used.add(bid);
    b.id = bid;
    out.push(b);
  }
  return out;
}

/**
 * Scenario from an encoded payload (what encodeScenario returns; a full `#s=...&a=...` hash is also
 * accepted and its `s` field used). Never throws: bad input gives the default, bad fields their default.
 */
export function decodeScenario(hash: string, plan: Floorplan): Scenario {
  const def = defaultScenario(plan);
  try {
    let payload = hash.replace(/^#/, '');
    if (/(^|&)[sab]=/.test(payload)) payload = parseHash(payload).s ?? '';
    const j: unknown = JSON.parse(fromB64Url(payload));
    if (!isObj(j)) return def;
    const w = Array.isArray(j.w) ? j.w : [];
    const windFromDeg = isNum(w[0]) ? ((w[0] % 360) + 360) % 360 : def.windFromDeg;
    const windSpeed = isNum(w[1]) ? Math.min(5, Math.max(0, w[1])) : def.windSpeed;
    const open = { ...def.open };
    if (isObj(j.o)) {
      for (const id of Object.keys(def.open)) {
        if (Object.prototype.hasOwnProperty.call(j.o, id) && typeof j.o[id] === 'boolean') open[id] = j.o[id] as boolean;
      }
    }
    return { windFromDeg, windSpeed, open, fans: decodeFans(j.f, plan), furniture: decodeFurniture(j.u, plan) };
  } catch {
    return def;
  }
}

type HashFields = { s?: string; a?: string; b?: string; p?: string };

/** Fields of a hash like `#s=..&a=..&b=..&p=..`; unknown keys are ignored. */
export function parseHash(hash: string): HashFields {
  const out: HashFields = {};
  for (const part of hash.replace(/^#/, '').split('&')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const k = part.slice(0, eq), v = part.slice(eq + 1);
    if ((k === 's' || k === 'a' || k === 'b' || k === 'p') && v) out[k] = v;
  }
  return out;
}

export function buildHash(cur: Scenario, a: Scenario | null, b: Scenario | null, perf?: PerfSettings): string {
  let h = `#s=${encodeScenario(cur)}`;
  if (a) h += `&a=${encodeScenario(a)}`;
  if (b) h += `&b=${encodeScenario(b)}`;
  if (perf) h += `&p=${encodePerf(perf)}`;
  return h;
}

// Performance settings: `p=<res>|<margin>|<particles>|<res2d>|<mode>|<z2d>|<smoke>|<coolOn>|<smokeOpening>|<cam3d>|<cam2d>`, with res `a` (Auto) or mm,
// margin in m, particles in thousands, res2d in mm, mode `2` or `3` and the 2D height in dm,
// smoke code (`0`=off, `1`=everywhere, `2`=opening), cool air toggle (`0`/`1`),
// smoke opening index (integer, -1=N/A), 3D camera state, and 2D camera state.
// Uses `|` as separator because camera values contain dots (decimal numbers).
// e.g. `p=a|6|20|50|3|11|0|0|-1||`. Old URLs with `.` separators still decode correctly.

export function encodePerf(s: PerfSettings): string {
  const res = s.resolution === 'auto' ? 'a' : String(Math.round(s.resolution * 1000));
  const mode = s.mode === '2d' ? 2 : 3;
  const smokeCode = s.smoke === 'off' ? 0 : s.smoke === 'everywhere' ? 1 : 2;
  return `${res}|${s.margin}|${Math.round(s.particles / PARTICLES_STEP)}|${Math.round(s.res2d * 1000)}|${mode}|${Math.round(s.z2d * 10)}|${smokeCode}|${s.coolOn ? 1 : 0}|${s.smokeOpening}|${s.cam3d ?? ''}|${s.cam2d ?? ''}`;
}

/** The allowed value nearest to `v`. */
const snap = <T extends number>(v: number, allowed: readonly T[]): T =>
  allowed.reduce((best, x) => (Math.abs(x - v) < Math.abs(best - v) ? x : best), allowed[0]);

/** Decodes encodePerf's output. Never throws: each bad field takes its default, values snap to the allowed sets. */
export function decodePerf(text: string): PerfSettings {
  const out: PerfSettings = { ...DEFAULT_PERF };
  if (typeof text !== 'string' || text.length > 256) return out;

  // Try `|` separator first (new format); fall back to `.` for old URLs.
  const sep = text.includes('|') ? '|' : '.';
  const fields = text.split(sep);
  const [res, margin, particles, res2d, mode, z2d, smokeCode, coolOn, smokeOpening, cam3d, cam2d] = fields;

  // Number('') is 0, so empty fields must be rejected explicitly.
  const n = (f: string | undefined) => (f !== undefined && /^-?\d+$/.test(f) ? Number(f) : NaN);
  if (res === 'a') out.resolution = 'auto';
  else if (Number.isFinite(n(res))) out.resolution = snap(n(res) / 1000, PERF_RESOLUTIONS);
  if (Number.isFinite(n(margin))) out.margin = snap(n(margin), PERF_MARGINS);
  if (Number.isFinite(n(particles))) out.particles = Math.min(PARTICLES_MAX, Math.max(0, n(particles) * PARTICLES_STEP));
  if (Number.isFinite(n(res2d))) out.res2d = snap(n(res2d) / 1000, PERF_RES2D);
  if (mode === '2') out.mode = '2d';
  if (Number.isFinite(n(z2d))) out.z2d = snap(n(z2d) / 10, PERF_Z2D);
  if (Number.isFinite(n(smokeCode))) {
    const sc = n(smokeCode);
    if (sc === 1) out.smoke = 'everywhere';
    else if (sc === 2) out.smoke = 'opening';
    // 0 or anything else -> 'off' (already the default)
  }
  if (Number.isFinite(n(coolOn))) out.coolOn = n(coolOn) !== 0;
  if (Number.isFinite(n(smokeOpening))) out.smokeOpening = n(smokeOpening);
  if (cam3d) out.cam3d = cam3d;
  if (cam2d) out.cam2d = cam2d;
  return out;
}

/** Two in-memory slots. Saved and loaded scenarios are deep copies, so a load always has a new fans array. */
export function createSlots() {
  const slots: Record<SlotName, Scenario | null> = { A: null, B: null };
  return {
    save(slot: SlotName, s: Scenario): void { slots[slot] = structuredClone(s); },
    load(slot: SlotName): Scenario | null { return slots[slot] ? structuredClone(slots[slot]) : null; },
    /** The slot to load next, given the one last loaded or saved: the other one. */
    swap(current: SlotName): SlotName { return current === 'A' ? 'B' : 'A'; },
  };
}
