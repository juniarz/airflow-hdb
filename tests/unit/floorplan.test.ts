import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan, type Wall } from '../../src/plan/schema';
import { polygonArea, wallLength } from '../../src/plan/geometry';

const plan = validateFloorplan(raw);

// Walls are traced on their drawn centrelines. On this drawing the dimension
// ticks land on wall faces (outer faces for the overall extents, a face of the
// partition for interior ticks), so a tick "hits" a wall when it falls inside
// the wall's body, with 5 cm of slack.
const TOL = 0.05;
const isVertical = (w: Wall) => Math.abs(w.a[0] - w.b[0]) < 1e-9;
const isHorizontal = (w: Wall) => Math.abs(w.a[1] - w.b[1]) < 1e-9;
const minY = (w: Wall) => Math.min(w.a[1], w.b[1]);
const maxY = (w: Wall) => Math.max(w.a[1], w.b[1]);
const minX = (w: Wall) => Math.min(w.a[0], w.b[0]);
const covers = (centre: number, w: Wall, tick: number) =>
  Math.abs(centre - tick) <= w.thickness / 2 + TOL;

const exterior = plan.walls.filter((w) => w.exterior);
const ext = {
  minX: Math.min(...exterior.flatMap((w) => [w.a[0], w.b[0]])),
  maxX: Math.max(...exterior.flatMap((w) => [w.a[0], w.b[0]])),
  minY: Math.min(...exterior.flatMap((w) => [w.a[1], w.b[1]])),
  maxY: Math.max(...exterior.flatMap((w) => [w.a[1], w.b[1]])),
};

test('validates', () => {
  expect(() => validateFloorplan(raw)).not.toThrow();
});

test('overall extent matches dimension strings', () => {
  expect(Math.abs(ext.maxX - ext.minX - 12.525)).toBeLessThan(TOL);
  expect(Math.abs(ext.maxY - ext.minY - 9.185)).toBeLessThan(TOL);
});

describe('south facade (top) chain 3150 / 3025 / 2900 / 3450', () => {
  test.each([3.15, 3.15 + 3.025, 3.15 + 3.025 + 2.9])('a wall at x = %f runs up to the facade', (dx) => {
    const x = ext.minX + dx;
    const hit = plan.walls.some(
      (w) => isVertical(w) && covers(w.a[0], w, x) && minY(w) <= ext.minY + 0.2,
    );
    expect(hit).toBe(true);
  });

  test('chain ends on the outer faces of the west and east exterior walls', () => {
    const vert = exterior.filter(isVertical);
    expect(vert.some((w) => Math.abs(w.a[0] - w.thickness / 2 - ext.minX) < TOL)).toBe(true);
    expect(vert.some((w) => Math.abs(w.a[0] + w.thickness / 2 - ext.maxX) < TOL)).toBe(true);
  });
});

test('west column breaks at 4.785 and 6.735 down the left side', () => {
  for (const dy of [4.785, 4.785 + 1.95]) {
    const y = ext.minY + dy;
    const hit = plan.walls.some(
      (w) => isHorizontal(w) && covers(w.a[1], w, y) && minX(w) <= ext.minX + 1.6,
    );
    expect(hit, `horizontal wall at y=${y}`).toBe(true);
  }
});

test('bottom chain 1.425 / 3.825 / 2.330 ends on the inner face of the east wall', () => {
  // On the drawing this chain stops at the east wall's inner face, not at x = 12.525.
  const east = exterior
    .filter((w) => isVertical(w) && Math.abs(w.a[0] + w.thickness / 2 - ext.maxX) < TOL)
    .sort((p, q) => maxY(q) - maxY(p))[0];
  const end = east.a[0] - east.thickness / 2;
  expect(Math.abs(end - (ext.maxX - 0.27))).toBeLessThan(TOL);
  const breaks = [end - 2.33 - 3.825 - 1.425, end - 2.33 - 3.825, end - 2.33];
  for (const x of breaks) {
    const hit = plan.walls.some(
      (w) => isVertical(w) && covers(w.a[0], w, x) && maxY(w) >= ext.maxY - 0.25,
    );
    expect(hit, `wall reaching the bottom facade at x=${x.toFixed(3)}`).toBe(true);
  }
});

test('room areas within 5% of dimension-derived values', () => {
  const expected: Record<string, number> = {
    // main bedroom: 3150 x 4785 plus the entry vestibule below bedroom 2
    // (1100 deep, about 1.36 m from the bedroom 2 wall to the main bedroom door)
    main_bed: 3.15 * 4.785 + 1.1 * 1.36,
    bed2: 3.025 * 3.535,
    bed3: 2.9 * 3.535,
    kitchen: 3.825 * 2.45,
    yard: 1.425 * 2.45,
  };
  for (const [id, area] of Object.entries(expected)) {
    const room = plan.rooms.find((r) => r.id === id);
    expect(room, id).toBeDefined();
    const ratio = polygonArea(room!.polygon) / area;
    expect(Math.abs(ratio - 1), `${id} area ratio ${ratio.toFixed(3)}`).toBeLessThan(0.05);
  }
});

test('required room ids exist', () => {
  const ids = new Set(plan.rooms.map((r) => r.id));
  for (const id of ['main_bed', 'bed2', 'bed3', 'living_dining', 'corridor', 'kitchen', 'yard', 'bath1', 'bath2', 'shelter']) {
    expect(ids.has(id), id).toBe(true);
  }
  expect(ids.has('aircon_ledge')).toBe(false);
});

// Owner corrections (phase 2 spec section 1): parent windows as they were traced, before the split.
const PARENTS = [
  { id: 'W-MB-S', count: 3, wallId: 'X-N-TOP', offset: 0.79, width: 1.82, sill: 1.0, head: 2.1, openFraction: 0.9, rooms: ['main_bed', 'outside'] },
  { id: 'W-LD-S', count: 4, wallId: 'X-LD-N', offset: 0.56, width: 2.43, sill: 1.0, head: 2.1, openFraction: 0.9, rooms: ['living_dining', 'outside'] },
  { id: 'W-B2-S', count: 3, wallId: 'X-N-TOP', offset: 3.66, width: 1.83, sill: 1.0, head: 2.1, openFraction: 0.9, rooms: ['bed2', 'outside'] },
  { id: 'W-B3-S', count: 3, wallId: 'X-N-TOP', offset: 6.59, width: 1.82, sill: 1.0, head: 2.1, openFraction: 0.9, rooms: ['bed3', 'outside'] },
  { id: 'G-YARD', count: 3, wallId: 'X-YARD-W', offset: 0.06, width: 2.23, sill: 1.2, head: 2.1, openFraction: 0.9, rooms: ['yard', 'outside'] },
];
const panelIds = PARENTS.flatMap((p) => Array.from({ length: p.count }, (_, n) => `${p.id}-${n + 1}`));

test('required opening ids exist', () => {
  const ids = new Set(plan.openings.map((o) => o.id));
  const required = [
    ...panelIds, 'W-BATH1', 'W-BATH2',
    'D-MAIN', 'D-MB', 'D-B2', 'D-B3', 'D-BATH1', 'D-BATH2', 'D-SHELTER', 'D-YARD',
  ];
  for (const id of required) expect(ids.has(id), id).toBe(true);
  expect(plan.openings).toHaveLength(required.length);
});

test('removed windows and split parents are absent', () => {
  const ids = new Set(plan.openings.map((o) => o.id));
  for (const id of ['W-MB-E', 'W-LD-W', ...PARENTS.map((p) => p.id)]) expect(ids.has(id), id).toBe(false);
});

describe.each(PARENTS)('$id panels', (p) => {
  const panels = Array.from({ length: p.count }, (_, n) => plan.openings.find((o) => o.id === `${p.id}-${n + 1}`)!);

  test(`${p.count} panels tile the original span in order from the wall's a end`, () => {
    expect(panels.every(Boolean)).toBe(true);
    expect(Math.abs(panels.reduce((t, o) => t + o.width, 0) - p.width)).toBeLessThan(1e-6);
    expect(Math.abs(panels[0].offset - p.offset)).toBeLessThan(1e-6);
    for (let n = 1; n < panels.length; n++) {
      expect(Math.abs(panels[n - 1].offset + panels[n - 1].width - panels[n].offset), panels[n].id).toBeLessThan(1e-6);
    }
    for (const o of panels) expect(Math.abs(o.width - p.width / p.count), o.id).toBeLessThan(1e-6);
  });

  test('each panel inherits the parent wall, sill, head, openFraction, rooms and is a window, initially open', () => {
    for (const o of panels) {
      expect(o.kind, o.id).toBe('window');
      expect(o.wallId, o.id).toBe(p.wallId);
      expect(o.sill, o.id).toBe(p.sill);
      expect(o.head, o.id).toBe(p.head);
      expect(o.openFraction, o.id).toBe(p.openFraction);
      expect(o.rooms, o.id).toEqual(p.rooms);
      expect(o.initiallyOpen, o.id).toBe(true);
    }
  });
});

test('G-YARD panels are windows: sill 1.2, head 2.1, openFraction 0.9', () => {
  for (const n of [1, 2, 3]) {
    const g = plan.openings.find((o) => o.id === `G-YARD-${n}`)!;
    expect(g.kind).toBe('window');
    expect(g.sill).toBe(1.2);
    expect(g.head).toBe(2.1);
    expect(g.openFraction).toBe(0.9);
  }
});

test('initial state: D-SHELTER, D-BATH1, D-BATH2 closed, all others open', () => {
  const closed = new Set(['D-SHELTER', 'D-BATH1', 'D-BATH2']);
  for (const o of plan.openings) expect(o.initiallyOpen, o.id).toBe(!closed.has(o.id));
});

test('northAngleDeg is 180 and ceiling is 2.6', () => {
  expect(plan.northAngleDeg).toBe(180);
  expect(plan.ceiling).toBe(2.6);
});

test('every opening sits within its wall', () => {
  for (const o of plan.openings) {
    const w = plan.walls.find((x) => x.id === o.wallId)!;
    expect(o.offset + o.width, o.id).toBeLessThanOrEqual(wallLength(w) + 1e-9);
  }
});
