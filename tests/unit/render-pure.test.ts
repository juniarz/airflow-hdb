import { describe, expect, test } from 'vitest';
import { planToWorld, worldToPlan, type Vec3 } from '../../src/render/coords';
import { GpuPacer, StepClock } from '../../src/loop';

test('planToWorld maps plan (x, y, h) to world (x, h, y); worldToPlan inverts it', () => {
  expect(planToWorld([1, 2, 3])).toEqual([1, 3, 2]);
  for (const p of [[0, 0, 0], [1.5, -2.25, 2.6], [-6, 15.1, 0.05]] as Vec3[]) {
    expect(worldToPlan(planToWorld(p))).toEqual(p);
    expect(planToWorld(worldToPlan(p))).toEqual(p);
  }
});

test('planToWorld is not a mirror: plan x cross plan y (y down the page) keeps orientation', () => {
  // Plan right-handed frame as seen from above is (x, -y, up). Its image must be right-handed too.
  const ex = planToWorld([1, 0, 0]), ny = planToWorld([0, -1, 0]), up = planToWorld([0, 0, 1]);
  const cross = [ex[1] * ny[2] - ex[2] * ny[1], ex[2] * ny[0] - ex[0] * ny[2], ex[0] * ny[1] - ex[1] * ny[0]];
  expect(cross[0] * up[0] + cross[1] * up[1] + cross[2] * up[2]).toBe(1);
});

test('StepClock averages exactly to real time and carries no backlog when capped', () => {
  const clock = new StepClock(64);
  let total = 0;
  for (let f = 0; f < 600; f++) total += clock.next(1, 400, 1 / 60); // 10 s at 60 fps, 6.67 steps/frame
  expect(Math.abs(total - 4000)).toBeLessThanOrEqual(1);
  const slow = new StepClock(64);
  expect(slow.next(1, 400, 1)).toBe(64); // 400 wanted, capped
  expect(slow.next(1, 400, 0)).toBe(0); // nothing carried over
});

describe('GpuPacer', () => {
  test('blocks submission while maxInFlight batches are outstanding', () => {
    const p = new GpuPacer(2);
    expect(p.canSubmit()).toBe(true);
    p.submitted(7);
    expect(p.canSubmit()).toBe(true);
    p.submitted(7);
    expect(p.canSubmit()).toBe(false);
    expect(p.inFlight).toBe(2);
    p.completed(7);
    expect(p.canSubmit()).toBe(true);
  });

  test('window counts completed steps only, and reports after >= 1 s', () => {
    const p = new GpuPacer(2);
    p.submitted(100);
    p.submitted(100);
    expect(p.sample(0, 1000, 0.0025)).toBeNull(); // starts the window
    p.completed(100);
    expect(p.sample(500, 1000, 0.0025)).toBeNull();
    const r = p.sample(1000, 1000, 0.0025)!; // 100 completed steps in 1 s; the other 100 still pending
    expect(r.steps).toBe(100);
    expect(r.mlups).toBeCloseTo((1000 * 100) / 1e6);
    expect(r.realTime).toBeCloseTo(0.25);
    p.completed(100);
    expect(p.sample(2000, 1000, 0.0025)!.steps).toBe(100); // window reset after reporting
    expect(p.completedSteps).toBe(200);
  });

  test('completed() without a submitted batch throws', () => {
    expect(() => new GpuPacer(2).completed(1)).toThrow();
  });
});

test('StepClock.advance while blocked is capped at one batch', () => {
  const c = new StepClock(64);
  for (let f = 0; f < 30; f++) c.advance(1, 400, 1 / 60); // 30 blocked frames = 200 steps wanted
  expect(c.take()).toBe(64);
  expect(c.take()).toBe(0);
});
