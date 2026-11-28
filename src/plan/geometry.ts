import type { Vec2, Wall } from './schema';

/** Absolute polygon area in m² (shoelace). */
export function polygonArea(p: Vec2[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const [x1, y1] = p[i];
    const [x2, y2] = p[(i + 1) % p.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}

/** Even-odd ray casting. */
export function pointInPolygon(pt: Vec2, p: Vec2[]): boolean {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i];
    const [xj, yj] = p[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function wallLength(w: Wall): number {
  return Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
}

/** Point at distance `offset` from `w.a` along the wall. */
export function wallPoint(w: Wall, offset: number): Vec2 {
  const len = wallLength(w);
  if (len === 0) return [w.a[0], w.a[1]];
  const t = offset / len;
  return [w.a[0] + (w.b[0] - w.a[0]) * t, w.a[1] + (w.b[1] - w.a[1]) * t];
}
