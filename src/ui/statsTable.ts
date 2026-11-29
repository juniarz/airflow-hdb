import type { Floorplan } from '../plan/schema';
import type { RoomStat } from '../sim/stats';
import { h } from './dom';
import type { SimMode } from '../config';

export interface StatsTable {
  el: HTMLElement;
  /** 2D hides the ACH and Rating columns (a plan slice has no volume flow). */
  setMode(mode: SimMode): void;
  /** `cool`: Cool % per room id (roomCool), or null when the tracer has nothing to show ('–'). */
  update(stats: RoomStat[], cool?: Record<string, number> | null): void;
}

/** Shown under the Rooms table: ACH is inflated by the one-storey domain (docs/results.md). */
export const ACH_CAVEAT =
  'ACH is exaggerated: the model has no space above the building, so wind is forced through the flat. Compare rooms with each other, not with the ratings.';

/** Shown under the Rooms table in 2D, instead of ACH_CAVEAT. */
export const ACH_2D_NOTE = 'ACH needs 3D';

export const fmtAch = (ach: number) => String(Math.round(ach));
export const fmtCool = (pct: number) => String(Math.round(pct));

export function createStatsTable(plan: Floorplan): StatsTable {
  const table = h('table', { id: 'stats' });
  const heads = [h('th', { text: 'Room' }), h('th', { text: 'm/s' }), h('th', { text: 'ACH' }), h('th', { text: 'Rating' }), h('th', { text: 'Cool %' })];
  table.append(h('thead', {}, h('tr', {}, ...heads)));
  const body = h('tbody');
  const cells = new Map<string, HTMLTableCellElement[]>();
  for (const r of plan.rooms) {
    const tds = [h('td', { text: r.name }), h('td', { text: '–' }), h('td', { text: '–' }), h('td', { text: '–' }), h('td', { text: '–' })];
    const tr = h('tr', { className: 'stat-row' }, ...tds);
    tr.dataset.room = r.id;
    cells.set(r.id, tds);
    body.append(tr);
  }
  table.append(body);
  return {
    el: table,
    setMode(mode) {
      // columns 2 and 3 are ACH and Rating
      for (const row of [heads, ...cells.values()]) for (const c of [row[2], row[3]]) c.hidden = mode === '2d';
    },
    update(stats, cool) {
      for (const s of stats) {
        const tds = cells.get(s.roomId);
        if (!tds) continue;
        tds[1].textContent = s.meanSpeed.toFixed(2);
        tds[2].textContent = fmtAch(s.ach);
        tds[3].textContent = s.rating;
        tds[3].className = `rate-${s.rating}`;
        const c = cool?.[s.roomId];
        tds[4].textContent = c === undefined ? '–' : fmtCool(c);
      }
    },
  };
}
