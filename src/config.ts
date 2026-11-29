/** App-wide settings shared by app.ts and the render modules. */

/** Outdoor margin (m) the app voxelizes with (R10): wider than the 3 m test default, for the sponge and inflow. */
export const APP_MARGIN = 6;
/** Default slice height (m); room stats sample this slice. */
export const SLICE_HEIGHT = 1.1;
/** Fixed wind until the UI arrives (Task 10): SW monsoon, 2.5 m/s from 225 deg. */
export const WIND_FROM_DEG = 225;
export const WIND_SPEED_MS = 2.5;
/** Slice readback interval (ms). */
export const SLICE_READ_MS = 100;
/** Most solver steps submitted per frame. */
export const MAX_STEPS_PER_FRAME = 64;
/** Steps the startup benchmark times. */
export const BENCH_STEPS = 200;
/** Solver batches (one per frame) allowed on the GPU queue before the loop stops submitting. */
export const MAX_BATCHES_IN_FLIGHT = 2;
/** Room stats are refreshed this often (ms), from the slice at STATS_HEIGHT. */
export const STATS_READ_MS = 500;
export const STATS_HEIGHT = 1.1;

// ---------------------------------------------------------------------------------------------
// Performance settings (spec section 4)
// ---------------------------------------------------------------------------------------------

/** 3D grid spacings (m) the user can pick, besides Auto. */
export const PERF_RESOLUTIONS = [0.1, 0.125, 0.15, 0.2] as const;
export type Resolution3d = (typeof PERF_RESOLUTIONS)[number];
/** Outdoor margins (m). */
export const PERF_MARGINS = [3, 6] as const;
/** 2D grid spacings (m), used in 2D mode. */
export const PERF_RES2D = [0.025, 0.05, 0.1] as const;
export const PARTICLES_MAX = 50000;
export const PARTICLES_STEP = 1000;

export interface PerfSettings {
  resolution: 'auto' | Resolution3d;
  margin: (typeof PERF_MARGINS)[number];
  /** 0 to PARTICLES_MAX. */
  particles: number;
  res2d: (typeof PERF_RES2D)[number];
}

export type PerfPresetName = 'low' | 'medium' | 'high';

export const PERF_PRESETS: Record<PerfPresetName, PerfSettings> = {
  low: { resolution: 0.2, margin: 3, particles: 5000, res2d: 0.05 },
  medium: { resolution: 0.125, margin: 6, particles: 20000, res2d: 0.05 },
  high: { resolution: 0.1, margin: 6, particles: 40000, res2d: 0.05 },
};

/** Start-up settings: today's benchmark choice of resolution, the 6 m app margin, 20k particles. */
export const DEFAULT_PERF: PerfSettings = { resolution: 'auto', margin: APP_MARGIN as 6, particles: 20000, res2d: 0.05 };

/** The preset `s` equals in all four fields, or null (shown as Custom). */
export function activePreset(s: PerfSettings): PerfPresetName | null {
  for (const name of ['low', 'medium', 'high'] as const) {
    const p = PERF_PRESETS[name];
    if (p.resolution === s.resolution && p.margin === s.margin && p.particles === s.particles && p.res2d === s.res2d) return name;
  }
  return null;
}

/** "12.5 cm" for 0.125, without float noise (0.15 * 100 is 15.000000000000002). */
export const dxLabel = (dx: number): string => `${+(dx * 100).toFixed(2)} cm`;
