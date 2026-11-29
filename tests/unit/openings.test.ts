import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { groupOpenings, groupState } from '../../src/ui/openings';

const plan = validateFloorplan(raw);

describe('openings checklist grouping', () => {
  const rooms = groupOpenings(plan);
  const room = (id: string) => rooms.find((r) => r.roomId === id)!;

  test('every opening appears exactly once', () => {
    const all = rooms.flatMap((r) => r.groups.flatMap((g) => g.members));
    expect(all.sort()).toEqual(plan.openings.map((o) => o.id).sort());
  });

  test('panelled windows are one group per room, panels in order; doors stay single', () => {
    expect(room('main_bed').groups).toEqual([
      { id: 'W-MB-S', members: ['W-MB-S-1', 'W-MB-S-2', 'W-MB-S-3', 'W-MB-S-4'] },
      { id: 'D-MB', members: ['D-MB'] },
    ]);
    expect(room('bed2').groups.map((g) => [g.id, g.members.length])).toEqual([['W-B2-S', 3], ['D-B2', 1]]);
    expect(room('yard').groups.map((g) => [g.id, g.members.length])).toEqual([['G-YARD', 3], ['D-YARD', 1]]);
    expect(room('living_dining').groups.map((g) => [g.id, g.members.length])).toEqual([['W-LD-S', 4], ['D-MAIN', 1]]);
  });

  test('groupState: open, closed or mixed', () => {
    const m = ['a', 'b', 'c'];
    expect(groupState({ a: true, b: true, c: true }, m)).toBe('open');
    expect(groupState({ a: false, b: false }, m)).toBe('closed');
    expect(groupState({ a: true, b: false, c: true }, m)).toBe('mixed');
  });
});
