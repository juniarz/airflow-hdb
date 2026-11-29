import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { polygonCentroid } from '../../src/render/labels';
import { voxelize } from '../../src/plan/voxelize';
import { canPlaceFan, canPlaceWindowFan, yawToDir } from '../../src/ui/fans';
import { MAX_FANS } from '../../src/sim/fans';

const plan = validateFloorplan(raw);
const g = voxelize(plan, 0.1, 3);
const living = plan.rooms.find((r) => r.id === 'living_dining')!;
const centre = polygonCentroid(living.polygon);

describe('canPlaceFan', () => {
  test('rejects a point in the margin (outside)', () => {
    const r = canPlaceFan('standing', [-1.5, -1.5], plan, g);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/inside/i);
  });

  test('rejects a point on a wall centreline', () => {
    const w = plan.walls.find((x) => x.id === 'X-LD-N')!;
    const mid: [number, number] = [(w.a[0] + w.b[0]) / 2, (w.a[1] + w.b[1]) / 2];
    expect(canPlaceFan('standing', mid, plan, g).ok).toBe(false);
  });

  test('accepts living_dining centroid (standing and ceiling); rejects the 17th fan', () => {
    expect(canPlaceFan('standing', centre, plan, g, 0)).toEqual({ ok: true });
    expect(canPlaceFan('ceiling', centre, plan, g, 0)).toEqual({ ok: true });
    expect(canPlaceFan('standing', centre, plan, g, MAX_FANS - 1)).toEqual({ ok: true });
    const r = canPlaceFan('standing', centre, plan, g, MAX_FANS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/16/);
  });

  test('window fan needs an open opening', () => {
    expect(canPlaceWindowFan('W-LD-W', plan, { 'W-LD-W': true }, [])).toEqual({ ok: true });
    expect(canPlaceWindowFan('W-LD-W', plan, { 'W-LD-W': false }, []).ok).toBe(false);
    expect(canPlaceWindowFan('nope', plan, {}, []).ok).toBe(false);
  });
});

describe('yawToDir', () => {
  test('yaw 0 is +x, yaw 90 is +y', () => {
    const a = yawToDir(0, 0), b = yawToDir(90, 0);
    expect(a[0]).toBeCloseTo(1); expect(a[1]).toBeCloseTo(0); expect(a[2]).toBeCloseTo(0);
    expect(b[0]).toBeCloseTo(0); expect(b[1]).toBeCloseTo(1); expect(b[2]).toBeCloseTo(0);
  });
  test('tilt rotates toward +z and the result is a unit vector', () => {
    const d = yawToDir(30, 45);
    expect(d[2]).toBeCloseTo(Math.SQRT1_2);
    expect(Math.hypot(...d)).toBeCloseTo(1);
  });
});
