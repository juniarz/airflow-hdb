import type { Floorplan } from '../plan/schema';
import { h } from './dom';
import { windowGroup } from './scenario';

export interface OpeningsList {
  el: HTMLElement;
  sync(open: Record<string, boolean>): void;
}

/** One checklist entry: a single opening, or a window with its panels (members in plan order). */
export interface OpeningGroup { id: string; members: string[] }

/** Openings of each room (the first non-outside room), panels of a window gathered into one group. */
export function groupOpenings(plan: Floorplan): { roomId: string; name: string; groups: OpeningGroup[] }[] {
  const ids = plan.openings.map((o) => o.id);
  const out: { roomId: string; name: string; groups: OpeningGroup[] }[] = [];
  for (const room of plan.rooms) {
    const mine = plan.openings.filter((o) => (o.rooms[0] === 'outside' ? o.rooms[1] : o.rooms[0]) === room.id);
    if (mine.length === 0) continue;
    const groups: OpeningGroup[] = [];
    for (const o of mine) {
      const gid = windowGroup(o.id, ids);
      const g = groups.find((x) => x.id === gid);
      if (g) g.members.push(o.id);
      else groups.push({ id: gid, members: [o.id] });
    }
    out.push({ roomId: room.id, name: room.name, groups });
  }
  return out;
}

/** Whole-window tick state from its panels' open states. */
export function groupState(open: Record<string, boolean>, members: readonly string[]): 'open' | 'closed' | 'mixed' {
  const n = members.filter((id) => open[id]).length;
  return n === members.length ? 'open' : n === 0 ? 'closed' : 'mixed';
}

/**
 * Checklist of openings grouped by room. A window made of panels gets a header row with a tri-state
 * box (indeterminate when mixed) that sets every panel; its panels are listed indented below.
 * `onToggle` receives every opening the click changed.
 */
export function createOpeningsList(plan: Floorplan, onToggle: (changes: Record<string, boolean>) => void): OpeningsList {
  const el = h('div', { id: 'openings' });
  const boxes = new Map<string, HTMLInputElement>();
  const headers: { box: HTMLInputElement; members: string[] }[] = [];
  for (const room of groupOpenings(plan)) {
    const group = h('div', { className: 'og' }, h('div', { className: 'og-title', text: room.name }));
    for (const g of room.groups) {
      const panelled = g.members.length > 1;
      if (panelled) {
        const box = h('input', { type: 'checkbox', id: `open-group-${g.id}` });
        box.addEventListener('change', () => onToggle(Object.fromEntries(g.members.map((id) => [id, box.checked]))));
        headers.push({ box, members: g.members });
        group.append(h('label', { className: 'og-row og-window' }, box, ` ${g.id}`));
      }
      for (const id of g.members) {
        const box = h('input', { type: 'checkbox', id: `open-${id}` });
        box.addEventListener('change', () => onToggle({ [id]: box.checked }));
        boxes.set(id, box);
        group.append(h('label', { className: panelled ? 'og-row og-panel' : 'og-row' }, box, ` ${id}`));
      }
    }
    el.append(group);
  }
  return {
    el,
    sync(open) {
      for (const [id, b] of boxes) b.checked = !!open[id];
      for (const { box, members } of headers) {
        const s = groupState(open, members);
        box.checked = s === 'open';
        box.indeterminate = s === 'mixed';
      }
    },
  };
}
