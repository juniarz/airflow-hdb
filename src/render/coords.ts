/**
 * Plan <-> three.js world coordinates. Plan axes: x right, y down the page (toward the plan top's
 * opposite edge), z = height. World: plan x -> x, height -> y, plan y -> +z. Both frames have the
 * same handedness once plan y points down the page, so the flat is not mirrored, and a camera
 * looking straight down with screen-up = world -z shows the plan as drawn (plan top at the top).
 */
export type Vec3 = [number, number, number];

export const planToWorld = ([x, y, z]: Vec3): Vec3 => [x, z, y];
export const worldToPlan = ([wx, wy, wz]: Vec3): Vec3 => [wx, wz, wy];
