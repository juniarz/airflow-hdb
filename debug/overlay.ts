// Debug overlay: draws the traced floorplan over the reference drawing so the
// tracing can be checked by eye. The drawing itself (debug/plan-ref.png) is
// HDB copyright and git-ignored.
import raw from '../src/plan/floorplan.json';
import { validateFloorplan, type Vec2 } from '../src/plan/schema';
import { wallLength, wallPoint } from '../src/plan/geometry';
import { windowGroup } from '../src/ui/scenario';

const plan = validateFloorplan(raw);

interface View { scale: number; offX: number; offY: number; opacity: number }
const STORAGE_KEY = 'airflow-hdb.overlay';
// Fits debug/plan-ref.png made by copying reference/floorplan.png (2119 x 3000).
const DEFAULTS: View = { scale: 101.04, offX: 451, offY: 232.5, opacity: 0.6 };
const MARGIN_M = 0.8; // metres of drawing shown around the plan

function loadView(): View {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<View>;
    const out = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS) as (keyof View)[]) {
      if (typeof v[k] === 'number' && Number.isFinite(v[k])) out[k] = v[k];
    }
    return out;
  } catch {
    return { ...DEFAULTS };
  }
}

const view = loadView();
const canvas = document.getElementById('c') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
const img = new Image();
img.src = './plan-ref.png';
img.onload = draw;

const extent = (() => {
  const xs = plan.walls.flatMap((w) => [w.a[0], w.b[0]]);
  const ys = plan.walls.flatMap((w) => [w.a[1], w.b[1]]);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
})();

function draw(): void {
  const s = view.scale;
  // Canvas pixel = image pixel shifted so the plan plus a margin fills the canvas.
  const left = view.offX + (extent.x0 - MARGIN_M) * s;
  const top = view.offY + (extent.y0 - MARGIN_M) * s;
  canvas.width = Math.ceil((extent.x1 - extent.x0 + 2 * MARGIN_M) * s);
  canvas.height = Math.ceil((extent.y1 - extent.y0 + 2 * MARGIN_M) * s);
  const P = ([x, y]: Vec2): Vec2 => [view.offX + x * s - left, view.offY + y * s - top];

  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (img.complete && img.naturalWidth > 0) {
    ctx.globalAlpha = view.opacity;
    ctx.drawImage(img, -left, -top);
    ctx.globalAlpha = 1;
  }

  // Room outlines and names.
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(120, 60, 0, 0.8)';
  for (const r of plan.rooms) {
    ctx.beginPath();
    r.polygon.forEach((p, i) => (i ? ctx.lineTo(...P(p)) : ctx.moveTo(...P(p))));
    ctx.closePath();
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // Walls as rectangles of their real thickness, centreline on top.
  for (const w of plan.walls) {
    const len = wallLength(w);
    if (len === 0) continue;
    const nx = -(w.b[1] - w.a[1]) / len, ny = (w.b[0] - w.a[0]) / len;
    const h = w.thickness / 2;
    const corners: Vec2[] = [
      [w.a[0] + nx * h, w.a[1] + ny * h], [w.b[0] + nx * h, w.b[1] + ny * h],
      [w.b[0] - nx * h, w.b[1] - ny * h], [w.a[0] - nx * h, w.a[1] - ny * h],
    ];
    ctx.beginPath();
    corners.forEach((p, i) => (i ? ctx.lineTo(...P(p)) : ctx.moveTo(...P(p))));
    ctx.closePath();
    ctx.fillStyle = w.structural ? 'rgba(220, 0, 110, 0.55)' : 'rgba(0, 110, 255, 0.4)';
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(...P(w.a));
    ctx.lineTo(...P(w.b));
    ctx.strokeStyle = w.structural ? '#900048' : '#003c96';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // Openings: a bar along the wall, green when initially open, red when closed. Panels of one window
  // are drawn with a small gap between them and labelled by number; the window id is drawn once.
  ctx.lineCap = 'butt';
  const ids = plan.openings.map((o) => o.id);
  const parents = new Map<string, { w: (typeof plan.walls)[number]; s0: number; s1: number }>();
  for (const o of plan.openings) {
    const w = plan.walls.find((x) => x.id === o.wallId)!;
    const group = windowGroup(o.id, ids);
    const panel = group !== o.id;
    const gap = panel ? 0.02 : 0;
    ctx.beginPath();
    ctx.moveTo(...P(wallPoint(w, o.offset + gap)));
    ctx.lineTo(...P(wallPoint(w, o.offset + o.width - gap)));
    ctx.strokeStyle = o.initiallyOpen ? 'rgba(0, 170, 0, 0.85)' : 'rgba(220, 0, 0, 0.85)';
    ctx.lineWidth = Math.max(4, w.thickness * s * 0.6);
    ctx.stroke();
    const [mx, my] = P(wallPoint(w, o.offset + o.width / 2));
    ctx.fillStyle = '#063';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText(panel ? o.id.slice(group.length + 1) : o.id, mx + 4, my - 4);
    if (panel) {
      const g = parents.get(group);
      if (g) { g.s0 = Math.min(g.s0, o.offset); g.s1 = Math.max(g.s1, o.offset + o.width); }
      else parents.set(group, { w, s0: o.offset, s1: o.offset + o.width });
    }
  }
  ctx.font = 'bold 11px system-ui, sans-serif';
  for (const [id, g] of parents) {
    const [mx, my] = P(wallPoint(g.w, (g.s0 + g.s1) / 2));
    ctx.fillText(id, mx + 4, my + 16);
  }

  // Room names at the vertex average.
  ctx.font = 'bold 14px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#7a2e00';
  for (const r of plan.rooms) {
    const c = r.polygon.reduce<Vec2>((acc, p) => [acc[0] + p[0] / r.polygon.length, acc[1] + p[1] / r.polygon.length], [0, 0]);
    const [cx, cy] = P(c);
    ctx.fillText(r.id, cx, cy + 22);
  }
  ctx.textAlign = 'start';
}

function bind(key: keyof View): void {
  const input = document.getElementById(key) as HTMLInputElement;
  const out = document.querySelector(`output[for="${key}"]`) as HTMLOutputElement;
  const sync = () => { input.value = String(view[key]); out.value = String(view[key]); };
  sync();
  input.addEventListener('input', () => {
    view[key] = Number(input.value);
    out.value = input.value;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(view));
    draw();
  });
  document.getElementById('reset')!.addEventListener('click', () => {
    Object.assign(view, DEFAULTS);
    localStorage.removeItem(STORAGE_KEY);
    sync();
    draw();
  });
}
(['scale', 'offX', 'offY', 'opacity'] as const).forEach(bind);
draw();
