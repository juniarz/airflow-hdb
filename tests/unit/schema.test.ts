import { expect, test } from 'vitest';
import { validateFloorplan } from '../../src/plan/schema';

function base(): any {
  return {
    ceiling: 2.6,
    northAngleDeg: 180,
    walls: [{ id: 'w1', a: [0, 0], b: [4, 0], thickness: 0.1, structural: true, exterior: true }],
    rooms: [{ id: 'r1', name: 'Room', polygon: [[0, 0], [4, 0], [4, 3], [0, 3]] }],
    openings: [
      { id: 'o1', kind: 'window', wallId: 'w1', offset: 1, width: 1, sill: 1, head: 2.1,
        openFraction: 0.9, initiallyOpen: true, rooms: ['r1', 'outside'] },
    ],
  };
}

function msg(fp: unknown): string {
  try { validateFloorplan(fp); } catch (e) { return (e as Error).message; }
  return '';
}

test('accepts a minimal valid plan', () => {
  const fp = validateFloorplan(base());
  expect(fp.walls).toHaveLength(1);
  expect(fp.rooms).toHaveLength(1);
  expect(fp.openings[0].id).toBe('o1');
  expect(fp.ceiling).toBe(2.6);
});

test('rejects opening on unknown wall', () => {
  const p = base(); p.openings[0].wallId = 'nope';
  const m = msg(p);
  expect(m).toContain('o1');
  expect(m).toContain('wallId');
});

test('rejects opening beyond wall length', () => {
  const p = base(); p.openings[0].offset = 3.5; p.openings[0].width = 1;
  expect(msg(p)).toContain('o1');
  const ok = base(); ok.openings[0].offset = 3; ok.openings[0].width = 1;
  expect(msg(ok)).toBe('');
});

test('rejects sill >= head and head > ceiling', () => {
  const a = base(); a.openings[0].sill = 2.1;
  expect(msg(a)).toContain('sill');
  const b = base(); b.openings[0].head = 2.7;
  expect(msg(b)).toContain('head');
});

test('rejects openFraction outside (0,1]', () => {
  for (const v of [0, -0.1, 1.1]) {
    const p = base(); p.openings[0].openFraction = v;
    expect(msg(p)).toContain('openFraction');
  }
  const p = base(); p.openings[0].openFraction = 1;
  expect(msg(p)).toBe('');
});

test('rejects opening room id that is neither a room nor "outside"', () => {
  const p = base(); p.openings[0].rooms = ['r1', 'ghost'];
  const m = msg(p);
  expect(m).toContain('o1');
  expect(m).toContain('ghost');
});

test('reports all problems at once', () => {
  const p = base();
  p.openings.push({ ...p.openings[0], id: 'o2' });
  p.openings[0].wallId = 'nope1';
  p.openings[1].wallId = 'nope2';
  const m = msg(p);
  expect(m).toContain('o1');
  expect(m).toContain('o2');
});
