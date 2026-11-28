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
