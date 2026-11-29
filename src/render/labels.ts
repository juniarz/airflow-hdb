import type { Camera } from 'three/webgpu';
import { Vector3 } from 'three/webgpu';
import type { Floorplan, Vec2 } from '../plan/schema';
import type { RoomStat } from '../sim/stats';
import { planToWorld } from './coords';

export const LABEL_HEIGHT = 1.1;

/** Area centroid of a simple polygon (falls back to the vertex mean when degenerate). */
export function polygonCentroid(p: Vec2[]): Vec2 {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0; i < p.length; i++) {
    const [x0, y0] = p[i], [x1, y1] = p[(i + 1) % p.length];
    const c = x0 * y1 - x1 * y0;
    a += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c;
  }
  if (Math.abs(a) < 1e-9) return [p.reduce((s, q) => s + q[0], 0) / p.length, p.reduce((s, q) => s + q[1], 0) / p.length];
  return [cx / (3 * a), cy / (3 * a)];
}

export interface Labels {
  /**
   * `cool`: Cool % per room id, shown as " · 42% cool" (pass it only while some aircon is on). In 2D
   * (`mode2d`) the label shows the mean speed instead of ACH and the rating.
   */
  update(stats: RoomStat[], cool?: Record<string, number> | null, mode2d?: boolean): void;
  /** Reproject every label through the camera; call each frame. */
  frame(): void;
}

/** One DOM label per room in `overlay`: name, rounded ACH, rating (tinted by class rate-*). `view.camera` is read every frame (2D/3D switch). */
export function createLabels(overlay: HTMLElement, plan: Floorplan, view: { readonly camera: Camera }): Labels {
  const v = new Vector3();
  const items = plan.rooms.map((r) => {
    const el = document.createElement('div');
    el.className = 'room-label';
    el.dataset.room = r.id;
    const name = document.createElement('b');
    name.textContent = r.name;
    const info = document.createElement('span');
    el.append(name, document.createElement('br'), info);
    overlay.append(el);
    const [cx, cy] = polygonCentroid(r.polygon);
    return { el, info, pos: planToWorld([cx, cy, LABEL_HEIGHT]) };
  });
  return {
    update(stats, cool, mode2d = false) {
      stats.forEach((s, i) => {
        const it = items[i];
        if (!it) return;
        const c = cool?.[s.roomId];
        const cs = c === undefined ? '' : ` · ${Math.round(c)}% cool`;
        it.info.textContent = mode2d ? `${s.meanSpeed.toFixed(2)} m/s${cs}` : `${Math.round(s.ach)} ACH · ${s.rating}${cs}`;
        it.el.className = mode2d ? 'room-label' : `room-label rate-${s.rating}`;
      });
    },
    frame() {
      const w = overlay.clientWidth, hgt = overlay.clientHeight;
      for (const it of items) {
        v.set(...it.pos).project(view.camera);
        const visible = v.z > -1 && v.z < 1;
        it.el.style.display = visible ? '' : 'none';
        if (visible) it.el.style.transform = `translate(-50%, -50%) translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * hgt}px)`;
      }
    },
  };
}
