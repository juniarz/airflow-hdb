import { makeUnits, type Units } from '../sim/units';

/**
 * Lattice velocity of 5 m/s in 2D (half of 3D's 0.1). At 0.1 the 2D wake and corner vortices outside
 * the flat (no vortex stretching) drive the lattice Mach number past stability and the run goes NaN
 * within ~18 s at SW 2.5 m/s, 5 cm. At 0.05, dt = 0.5 ms at 5 cm (2000 steps per simulated second).
 */
export const U_MAX_LAT_2D = 0.05;

/** The 2D solver's units: makeUnits(dx, 5, U_MAX_LAT_2D). Use this for every LbmSolver2D. */
export function makeUnits2d(dx: number): Units {
  return makeUnits(dx, 5, U_MAX_LAT_2D);
}
