import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { makeFan } from '../../src/sim/fans';
import { validateFloorplan } from '../../src/plan/schema';
import {
  WIND_PRESETS, buildHash, createSlots, decodeScenario, defaultScenario, encodeScenario, openingPreset, parseHash, windPreset, windowGroup,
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

  test('night preset closes bedroom doors, opens every bedroom window panel, leaves everything else alone', () => {
    const base = defaultScenario(plan);
    // start from all closed, so "opens" and "leaves alone" are distinguishable
    const closed = openingPreset(plan, base, 'allClosed');
    const s = openingPreset(plan, closed, 'night');
    const bedroomPanels = plan.openings.map((o) => o.id).filter((id) => /^W-(MB|B2|B3)-S-\d$/.test(id));
    expect(bedroomPanels).toHaveLength(10);
    for (const id of ['D-MB', 'D-B2', 'D-B3']) expect(s.open[id]).toBe(false);
    for (const id of bedroomPanels) expect(s.open[id], id).toBe(true);
    for (const o of plan.openings) {
      if (['D-MB', 'D-B2', 'D-B3'].includes(o.id) || bedroomPanels.includes(o.id)) continue;
      expect(s.open[o.id], o.id).toBe(closed.open[o.id]);
    }
    const fromDefault = openingPreset(plan, base, 'night');
    for (const id of ['W-LD-S-1', 'W-LD-S-4', 'D-MAIN', 'D-YARD', 'G-YARD-2', 'D-SHELTER', 'W-BATH1']) expect(fromDefault.open[id]).toBe(base.open[id]);
    expect(base.open['D-MB']).toBe(true); // input not mutated
  });

  test('allOpen / allClosed cover every panel', () => {
    const base = defaultScenario(plan);
    const all = openingPreset(plan, base, 'allOpen'), none = openingPreset(plan, base, 'allClosed');
    expect(Object.keys(all.open)).toHaveLength(plan.openings.length);
    expect(Object.values(all.open).every(Boolean)).toBe(true);
    expect(Object.values(none.open).some(Boolean)).toBe(false);
    for (const id of ['W-MB-S-4', 'G-YARD-3']) expect([all.open[id], none.open[id]]).toEqual([true, false]);
  });
});

describe('windowGroup', () => {
  const ids = plan.openings.map((o) => o.id);

  test('a panel maps to its parent window', () => {
    expect(windowGroup('W-MB-S-1', ids)).toBe('W-MB-S');
    expect(windowGroup('W-MB-S-4', ids)).toBe('W-MB-S');
    expect(windowGroup('W-B2-S-3', ids)).toBe('W-B2-S');
    expect(windowGroup('G-YARD-2', ids)).toBe('G-YARD');
  });

  test('unsplit openings are their own group; doors like D-B2 are never split', () => {
    for (const id of ['D-B2', 'D-B3', 'D-MB', 'W-BATH1', 'W-BATH2', 'D-MAIN']) expect(windowGroup(id, ids)).toBe(id);
  });

  test('a -<digits> suffix is stripped only when another panel of the same parent exists', () => {
    expect(windowGroup('X-1', ['X-1', 'Y'])).toBe('X-1');
    expect(windowGroup('X-1', ['X-1', 'X-2'])).toBe('X');
    expect(windowGroup('X-12', ['X-12', 'X-3'])).toBe('X');
    expect(windowGroup('X-1a', ['X-1a', 'X-2a'])).toBe('X-1a');
    expect(windowGroup('X-1', ['X-1', 'X-1-1'])).toBe('X-1');
  });

  test('every plan opening falls in a group of 1, 3 or 4 members', () => {
    const groups = new Map<string, number>();
    for (const id of ids) groups.set(windowGroup(id, ids), (groups.get(windowGroup(id, ids)) ?? 0) + 1);
    expect(Object.fromEntries([...groups].filter(([, n]) => n > 1))).toEqual({ 'W-MB-S': 4, 'W-LD-S': 4, 'W-B2-S': 3, 'W-B3-S': 3, 'G-YARD': 3 });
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
      windFromDeg: 45, windSpeed: 3, open: { ...s.open, 'W-LD-S-1': false },
      fans: [
        { ...makeFan('standing', [6, 8], plan), id: 'f1', level: 3 as const },
        { ...makeFan('window', [0, 0], plan, 'W-LD-S-2'), id: 'f2' },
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
    const s = decodeScenario(b64({ w: [225, 2.5], o: { 'D-MAIN': false, 'NOPE': true, 'W-LD-S-1': 'yes' } }), plan);
    expect(s.open['D-MAIN']).toBe(false);
    expect(s.open['W-LD-S-1']).toBe(def.open['W-LD-S-1']);
    expect('NOPE' in s.open).toBe(false);
    expect(Object.keys(s.open)).toEqual(Object.keys(def.open));
  });

  test('an old link with removed or unsplit window ids loads: those ids ignored, the rest applied', () => {
    const def = defaultScenario(plan);
    const old = { 'W-MB-E': false, 'W-LD-W': false, 'W-MB-S': false, 'G-YARD': false, 'D-B2': false };
    const s = decodeScenario(b64({ w: [45, 3], o: old, f: [['f1', 'window', [0, 0, 1], [0, 1, 0], 2, 'W-LD-W']] }), plan);
    expect([s.windFromDeg, s.windSpeed]).toEqual([45, 3]);
    expect(s.open['D-B2']).toBe(false);
    for (const id of ['W-MB-E', 'W-LD-W', 'W-MB-S', 'G-YARD']) expect(id in s.open, id).toBe(false);
    expect(s.open['W-MB-S-1']).toBe(def.open['W-MB-S-1']);
    expect(s.fans).toEqual([]);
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
