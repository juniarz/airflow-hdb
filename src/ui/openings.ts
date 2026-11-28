import type { Floorplan } from '../plan/schema';
import { h } from './dom';

export interface OpeningsList {
  el: HTMLElement;
  sync(open: Record<string, boolean>): void;
}

/** Checklist of openings grouped by the room they belong to (the first non-outside room). */
export function createOpeningsList(plan: Floorplan, onToggle: (id: string, open: boolean) => void): OpeningsList {
  const el = h('div', { id: 'openings' });
  const boxes = new Map<string, HTMLInputElement>();
  for (const room of plan.rooms) {
    const mine = plan.openings.filter((o) => (o.rooms[0] === 'outside' ? o.rooms[1] : o.rooms[0]) === room.id);
    if (mine.length === 0) continue;
    const group = h('div', { className: 'og' }, h('div', { className: 'og-title', text: room.name }));
    for (const o of mine) {
      const box = h('input', { type: 'checkbox', id: `open-${o.id}` });
      box.addEventListener('change', () => onToggle(o.id, box.checked));
      boxes.set(o.id, box);
      group.append(h('label', { className: 'og-row' }, box, ` ${o.id}`));
    }
    el.append(group);
  }
  return { el, sync(open) { for (const [id, b] of boxes) b.checked = !!open[id]; } };
}
