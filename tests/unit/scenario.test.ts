import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { makeFan } from '../../src/sim/fans';
import { validateFloorplan } from '../../src/plan/schema';
import {
  WIND_PRESETS, buildHash, createSlots, decodeScenario, defaultScenario, encodeScenario, openingPreset, parseHash, windPreset,
} from '../../src/ui/scenario';

const plan = validateFloorplan(raw);

describe('scenario', () => {
  test('defaultScenario: SW 225/2.5, shelter and baths closed, no fans', () => {
    const s = defaultScenario(plan);
    expect(s.windFromDeg).toBe(225);
    expect(s.windSpeed).toBe(2.5);
    expect(s.fans).toEqual([]);
    for (const id of ['D-SHELTER', 'D-BATH1', 'D-BATH2']) expect(s.open[id]).toBe(false);
    for (const o of plan.openings) expect(s.open[o.id]).toBe(o.initiallyOpen);
    expect(Object.keys(s.open)).toHaveLength(plan.openings.length);
  });

  test('night preset closes bedroom doors, opens bedroom windows, leaves living alone', () => {
    const base = defaultScenario(plan);
    const s = openingPreset(plan, base, 'night');
    for (const id of ['D-MB', 'D-B2', 'D-B3']) expect(s.open[id]).toBe(false);
    for (const id of ['W-MB-S', 'W-MB-E', 'W-B2-S', 'W-B3-S']) expect(s.open[id]).toBe(true);
    for (const id of ['W-LD-W', 'W-LD-S', 'D-MAIN', 'D-YARD', 'G-YARD', 'D-SHELTER', 'W-BATH1']) expect(s.open[id]).toBe(base.open[id]);
    expect(base.open['D-MB']).toBe(true); // input not mutated
  });

  test('allOpen / allClosed', () => {
    const base = defaultScenario(plan);
    expect(Object.values(openingPreset(plan, base, 'allOpen').open).every(Boolean)).toBe(true);
    expect(Object.values(openingPreset(plan, base, 'allClosed').open).some(Boolean)).toBe(false);
  });

  test('calm preset changes speed only', () => {
    const ne = windPreset(defaultScenario(plan), 'ne');
    expect(ne.windFromDeg).toBe(WIND_PRESETS.ne.fromDeg);
    expect(ne.windSpeed).toBe(3);
    const calm = windPreset(ne, 'calm');
    expect(calm.windSpeed).toBe(0.3);
    expect(calm.windFromDeg).toBe(45);
    expect(calm.open).toEqual(ne.open);
  });
});

const b64 = (o: unknown) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('scenario URL state', () => {
  const withFans = () => {
    const s = defaultScenario(plan);
    return {
      ...s,
      windFromDeg: 45, windSpeed: 3, open: { ...s.open, 'W-LD-W': false },
      fans: [
        { ...makeFan('standing', [6, 8], plan), id: 'f1', level: 3 as const },
        { ...makeFan('window', [0, 0], plan, 'W-LD-S'), id: 'f2' },
      ],
    };
  };

  test('round trip: decode(encode(s)) deep-equals s (with 2 fans)', () => {
    const s = withFans();
    const enc = encodeScenario(s);
    expect(enc).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeScenario(enc, plan)).toEqual(s);
    expect(decodeScenario(buildHash(s, null, null), plan)).toEqual(s);
  });

  test('garbage hash -> defaultScenario', () => {
    const def = defaultScenario(plan);
    for (const g of ['', '###', 'not base64!!', b64('x').slice(0, 1), b64([1, 2]), b64(null), '%E0%A4%A']) {
      expect(decodeScenario(g, plan)).toEqual(def);
    }
  });

  test('unknown opening id ignored; known ones applied', () => {
    const def = defaultScenario(plan);
    const s = decodeScenario(b64({ w: [225, 2.5], o: { 'D-MAIN': false, 'NOPE': true, 'W-LD-W': 'yes' } }), plan);
    expect(s.open['D-MAIN']).toBe(false);
    expect(s.open['W-LD-W']).toBe(def.open['W-LD-W']);
    expect('NOPE' in s.open).toBe(false);
    expect(Object.keys(s.open)).toEqual(Object.keys(def.open));
  });

  test('windSpeed 99 clamped to 5; windFromDeg -30 -> 330; fan level 7 -> fan dropped', () => {
    const f = (level: number) => ['a', 'standing', [6, 8, 1], [1, 0, 0], level];
    const s = decodeScenario(b64({ w: [-30, 99], f: [f(7), f(2), f(1.5), f(-1)] }), plan);
    expect(s.windSpeed).toBe(5);
    expect(s.windFromDeg).toBe(330);
    expect(s.fans.map((x) => x.level)).toEqual([2]);
    const bad = decodeScenario(b64({ w: ['x', null] }), plan);
    expect([bad.windFromDeg, bad.windSpeed]).toEqual([225, 2.5]);
  });

  test('fan with pos outside the flat dropped; other invalid fans dropped', () => {
    const f = (pos: unknown, kind = 'standing', dir: unknown = [1, 0, 0], extra: unknown[] = []) => ['a', kind, pos, dir, 2, ...extra];
    const s = decodeScenario(b64({ f: [f([-2, -2, 1]), f([6, 8, 1]), f([6, 8, 'x']), f([6, 8, 1], 'jet'), f([6, 8, 1], 'standing', [0, 0, 0]), f([6, 8, 1], 'window', [1, 0, 0], ['NOPE'])] }), plan);
    expect(s.fans).toHaveLength(1);
    expect(s.fans[0].pos).toEqual([6, 8, 1]);
  });

  test('fan dir re-normalised; ids re-assigned on collision; at most 16 fans', () => {
    const row = (id: string, dir: number[]) => [id, 'standing', [6, 8, 1], dir, 1];
    const s = decodeScenario(b64({ f: [row('x', [3, 0, 4]), row('x', [0, 2, 0]), row('f1', [1, 0, 0]), row('f1', [1, 0, 0])] }), plan);
    expect(s.fans[0].dir).toEqual([0.6, 0, 0.8]);
    expect(new Set(s.fans.map((x) => x.id)).size).toBe(4);
    const many = decodeScenario(b64({ f: Array.from({ length: 30 }, (_, i) => [`q${i}`, 'ceiling', [6, 8, 2.3], [0, 0, -1], 1]) }), plan);
    expect(many.fans).toHaveLength(16);
  });

  test('parseHash / buildHash carry s, a and b', () => {
    const s = defaultScenario(plan), a = withFans();
    const h = buildHash(s, a, null);
    const p = parseHash(h);
    expect(p.b).toBeUndefined();
    expect(decodeScenario(p.s!, plan)).toEqual(s);
    expect(decodeScenario(p.a!, plan)).toEqual(a);
    expect(parseHash('#junk&x=1&s=')).toEqual({});
  });

  test('createSlots: save/load copies, empty -> null, swap names the other slot', () => {
    const slots = createSlots();
    expect(slots.load('A')).toBeNull();
    const s = withFans();
    slots.save('A', s);
    const l = slots.load('A')!;
    expect(l).toEqual(s);
    expect(l.fans).not.toBe(s.fans);
    expect(slots.swap('A')).toBe('B');
    expect(slots.swap('B')).toBe('A');
  });
});
