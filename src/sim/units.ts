export const AIR_NU = 1.5e-5; // m^2/s

export interface Units {
  dx: number; // m
  dt: number; // s per lattice step
  uScale: number; // m/s per lattice velocity unit (dx/dt)
  tau0: number; // BGK relaxation time from molecular viscosity
  stepsPerSecond: number;
}

export function makeUnits(dx: number, uMaxPhys = 5, uMaxLat = 0.1): Units {
  const dt = (uMaxLat * dx) / uMaxPhys;
  return {
    dx,
    dt,
    uScale: dx / dt,
    tau0: 0.5 + (3 * AIR_NU * dt) / (dx * dx),
    stepsPerSecond: 1 / dt,
  };
}
