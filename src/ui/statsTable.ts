import type { Floorplan } from '../plan/schema';
import type { RoomStat } from '../sim/stats';
import { h } from './dom';

export interface StatsTable {
  el: HTMLElement;
  update(stats: RoomStat[]): void;
}

export const fmtAch = (ach: number) => String(Math.round(ach));

export function createStatsTable(plan: Floorplan): StatsTable {
  const table = h('table', { id: 'stats' });
  table.append(h('thead', {}, h('tr', {}, h('th', { text: 'Room' }), h('th', { text: 'm/s' }), h('th', { text: 'ACH' }), h('th', { text: 'Rating' }))));
  const body = h('tbody');
  const cells = new Map<string, HTMLTableCellElement[]>();
  for (const r of plan.rooms) {
    const tds = [h('td', { text: r.name }), h('td', { text: '–' }), h('td', { text: '–' }), h('td', { text: '–' })];
    const tr = h('tr', { className: 'stat-row' }, ...tds);
    tr.dataset.room = r.id;
    cells.set(r.id, tds);
    body.append(tr);
  }
  table.append(body);
  return {
    el: table,
    update(stats) {
      for (const s of stats) {
        const tds = cells.get(s.roomId);
        if (!tds) continue;
        tds[1].textContent = s.meanSpeed.toFixed(2);
        tds[2].textContent = fmtAch(s.ach);
        tds[3].textContent = s.rating;
        tds[3].className = `rate-${s.rating}`;
      }
    },
  };
}
