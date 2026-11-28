import type { Floorplan } from '../plan/schema';
import type { Fan } from '../sim/fans';

export interface Scenario {
  windFromDeg: number;
  windSpeed: number;
  open: Record<string, boolean>;
  fans: Fan[];
}

export const WIND_PRESETS = {
  sw: { fromDeg: 225, speed: 2.5 },
  ne: { fromDeg: 45, speed: 3 },
  calm: { speed: 0.3 },
} as const;

export type WindPresetName = keyof typeof WIND_PRESETS;

/** SW monsoon, every opening at its `initiallyOpen` state, no fans. */
export function defaultScenario(plan: Floorplan): Scenario {
  return {
    windFromDeg: WIND_PRESETS.sw.fromDeg,
    windSpeed: WIND_PRESETS.sw.speed,
    open: Object.fromEntries(plan.openings.map((o) => [o.id, o.initiallyOpen])),
    fans: [],
  };
}

/** A wind preset applied to `s`; calm keeps the direction. */
export function windPreset(s: Scenario, name: WindPresetName): Scenario {
  const p = WIND_PRESETS[name];
  return { ...s, windSpeed: p.speed, windFromDeg: 'fromDeg' in p ? p.fromDeg : s.windFromDeg };
}

const NIGHT_CLOSED = ['D-MB', 'D-B2', 'D-B3'];
const NIGHT_OPEN = ['W-MB-S', 'W-MB-E', 'W-B2-S', 'W-B3-S'];

export function openingPreset(plan: Floorplan, s: Scenario, p: 'allOpen' | 'allClosed' | 'night'): Scenario {
  const open = { ...s.open };
  if (p === 'allOpen' || p === 'allClosed') for (const o of plan.openings) open[o.id] = p === 'allOpen';
  else {
    for (const id of NIGHT_CLOSED) open[id] = false;
    for (const id of NIGHT_OPEN) open[id] = true;
  }
  return { ...s, open };
}
