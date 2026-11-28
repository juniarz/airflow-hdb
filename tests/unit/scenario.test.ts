import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { WIND_PRESETS, defaultScenario, openingPreset, windPreset } from '../../src/ui/scenario';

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
