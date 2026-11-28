import { h } from './dom';

const NS = 'http://www.w3.org/2000/svg';
const norm = (d: number) => ((Math.round(d) % 360) + 360) % 360;

export interface Compass {
  el: HTMLElement;
  set(deg: number): void;
}

/**
 * Wind-direction dial. Compass convention: N at the top of the dial, bearings run clockwise. The knob
 * sits at the bearing the wind blows FROM; the arrow points the way it blows. Drag to set.
 */
export function createCompass(onChange: (deg: number) => void): Compass {
  const R = 52, C = 64;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 128 128');
  svg.setAttribute('width', '128');
  svg.setAttribute('height', '128');
  svg.id = 'compass';
  svg.style.touchAction = 'none';
  svg.style.cursor = 'pointer';
  const add = (tag: string, attrs: Record<string, string>, text?: string) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text) e.textContent = text;
    svg.append(e);
    return e;
  };
  add('circle', { cx: String(C), cy: String(C), r: String(R), fill: '#fff', stroke: '#9aa3b2' });
  for (const [t, x, y] of [['N', 64, 14], ['E', 116, 68], ['S', 64, 122], ['W', 12, 68]] as const) {
    add('text', { x: String(x), y: String(y), 'text-anchor': 'middle', 'font-size': '11', fill: t === 'N' ? '#c0392b' : '#5b6474', 'font-weight': '700' }, t);
  }
  const arrow = add('line', { x1: '0', y1: '0', x2: '0', y2: '0', stroke: '#2563eb', 'stroke-width': '3', 'marker-end': '' });
  const knob = add('circle', { r: '7', fill: '#2563eb', stroke: '#fff', 'stroke-width': '2' });

  let deg = 225;
  const draw = () => {
    const a = (deg * Math.PI) / 180;
    const kx = C + R * 0.78 * Math.sin(a), ky = C - R * 0.78 * Math.cos(a);
    knob.setAttribute('cx', String(kx));
    knob.setAttribute('cy', String(ky));
    // arrow runs from the knob through the centre, pointing downwind
    arrow.setAttribute('x1', String(kx));
    arrow.setAttribute('y1', String(ky));
    arrow.setAttribute('x2', String(C - (kx - C) * 0.55));
    arrow.setAttribute('y2', String(C - (ky - C) * 0.55));
    svg.dataset.deg = String(deg);
  };
  const fromEvent = (ev: PointerEvent) => {
    const r = svg.getBoundingClientRect();
    const dx = ev.clientX - (r.left + r.width / 2), dy = ev.clientY - (r.top + r.height / 2);
    return norm((Math.atan2(dx, -dy) * 180) / Math.PI);
  };
  let dragging = false;
  const move = (ev: PointerEvent) => {
    const d = fromEvent(ev);
    if (d !== deg) { deg = d; draw(); onChange(d); }
  };
  svg.addEventListener('pointerdown', (ev) => { dragging = true; svg.setPointerCapture(ev.pointerId); move(ev); });
  svg.addEventListener('pointermove', (ev) => { if (dragging) move(ev); });
  svg.addEventListener('pointerup', () => { dragging = false; });
  svg.addEventListener('pointercancel', () => { dragging = false; });
  draw();
  return { el: svg as unknown as HTMLElement, set(d) { deg = norm(d); draw(); } };
}
