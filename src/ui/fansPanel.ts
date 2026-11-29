import type { Floorplan } from '../plan/schema';
import type { Fan, FanKind } from '../sim/fans';
import { h } from './dom';
import { dirToYawTilt, toggleWindowFanDir, windowFanBlowsIn, yawToDir } from './fans';
import type { Scenario } from './scenario';
import type { SimMode } from '../config';

/** Shown on a ceiling fan's row in 2D mode. */
export const CEILING_2D_NOTE = 'not simulated in 2D';

export interface FansPanelHandlers {
  onScenario(next: Scenario): void;
  /** Enter (kind) or leave (null) floor-placement mode. */
  onPlaceMode(kind: Exclude<FanKind, 'window'> | null): void;
  onAddWindowFan(openingId: string): void;
  onSelect(id: string | null): void;
}

export interface FansPanel {
  el: HTMLElement;
  sync(s: Scenario): void;
  /** Reflect placement mode on the Add button. */
  setPlacing(kind: Exclude<FanKind, 'window'> | null): void;
  setSelected(id: string | null): void;
  /** 2D: ceiling fan rows are greyed with the note "not simulated in 2D". */
  setMode(mode: SimMode): void;
}

const KIND_LABEL: Record<FanKind, string> = { standing: 'Standing', ceiling: 'Ceiling', window: 'Window', aircon: 'Aircon' };
const AIRCON_LEVEL = ['Off', 'Low', 'Med', 'High'] as const;
const levelLabel = (kind: FanKind, l: number): string => (kind === 'aircon' ? AIRCON_LEVEL[l] : `Speed ${l}`);

/**
 * "Fans" panel section: add (type, window opening), and one row per fan with level, tilt (standing),
 * In/Out (window) and delete. Aircon levels read Off/Low/Med/High.
 */
export function createFansPanel(plan: Floorplan, initial: Scenario, on: FansPanelHandlers): FansPanel {
  let cur = initial;
  let selected: string | null = null;
  let placing: Exclude<FanKind, 'window'> | null = null;
  let mode: SimMode = '3d';
  const emit = (fans: Fan[]) => on.onScenario({ ...cur, fans });
  const patch = (id: string, change: Partial<Fan>) => emit(cur.fans.map((f) => (f.id === id ? { ...f, ...change } : f)));

  const kindSel = h('select', { id: 'fan-kind' });
  for (const k of ['standing', 'ceiling', 'window', 'aircon'] as const) kindSel.append(h('option', { value: k, text: KIND_LABEL[k] }));
  const openingSel = h('select', { id: 'fan-opening' });
  for (const o of plan.openings.filter((x) => x.kind === 'window')) openingSel.append(h('option', { value: o.id, text: o.id }));
  openingSel.hidden = true;
  const addBtn = h('button', { id: 'fan-add', text: 'Add fan' });
  const hint = h('div', { id: 'fan-hint', className: 'note' });
  const list = h('div', { id: 'fan-list' });

  const refreshAdd = () => {
    addBtn.textContent = placing ? 'Cancel' : kindSel.value === 'window' ? 'Add fan' : 'Add fan, then click the floor';
    addBtn.classList.toggle('on', placing !== null);
    hint.textContent = !placing ? ''
      : placing === 'aircon' ? 'Click the floor next to a wall inside a room to place an aircon.'
      : `Click the floor to place a ${placing} fan.`;
  };
  kindSel.addEventListener('change', () => {
    openingSel.hidden = kindSel.value !== 'window';
    if (placing) on.onPlaceMode(null);
    refreshAdd();
  });
  addBtn.addEventListener('click', () => {
    if (placing) { on.onPlaceMode(null); return; }
    if (kindSel.value === 'window') on.onAddWindowFan(openingSel.value);
    else on.onPlaceMode(kindSel.value as Exclude<FanKind, 'window'>);
  });

  type Row = { el: HTMLElement; level: HTMLSelectElement; tilt: HTMLInputElement | null; tiltVal: HTMLElement | null; dirBtn: HTMLButtonElement | null };
  const rows = new Map<string, Row>();
  let signature = '';

  const buildRow = (f: Fan): Row => {
    const level = h('select', { className: 'fan-level' });
    for (let l = 0; l <= 3; l++) level.append(h('option', { value: l, text: levelLabel(f.kind, l) }));
    level.addEventListener('change', () => patch(f.id, { level: Number(level.value) as Fan['level'] }));
    level.addEventListener('click', (ev) => ev.stopPropagation());
    const del = h('button', { className: 'fan-del', text: 'Delete' });
    del.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (selected === f.id) on.onSelect(null);
      emit(cur.fans.filter((x) => x.id !== f.id));
    });
    const title = f.openingId ? `${KIND_LABEL[f.kind]} ${f.openingId}` : KIND_LABEL[f.kind];
    let dirBtn: HTMLButtonElement | null = null;
    if (f.kind === 'window') {
      const b = h('button', { className: 'fan-dir', title: 'Blow into or out of the room' });
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const fan = cur.fans.find((x) => x.id === f.id);
        if (fan) patch(f.id, { dir: toggleWindowFanDir(fan) });
      });
      dirBtn = b;
    }
    const top = h('div', { className: 'row' }, h('b', { text: `${f.id}` }), ` ${title} `, level, ...(dirBtn ? [dirBtn] : []), del);
    const el = h('div', { className: 'fan-row', id: `fan-row-${f.id}` }, top);
    el.dataset.fan = f.id;
    el.dataset.kind = f.kind;
    if (f.kind === 'ceiling') el.append(h('div', { className: 'fan-2d-note hint', text: CEILING_2D_NOTE }));
    let tilt: HTMLInputElement | null = null, tiltVal: HTMLElement | null = null;
    if (f.kind === 'standing') {
      tilt = h('input', { type: 'range', className: 'fan-tilt', min: -45, max: 45, step: 1, value: 0 });
      tiltVal = h('span', { className: 'fan-tilt-val' });
      const t = tilt;
      t.addEventListener('click', (ev) => ev.stopPropagation());
      t.addEventListener('input', () => {
        const fan = cur.fans.find((x) => x.id === f.id);
        if (!fan) return;
        const { yaw } = dirToYawTilt(fan.dir);
        patch(f.id, { dir: yawToDir(yaw, Number(t.value)) });
      });
      el.append(h('div', { className: 'row' }, 'Tilt ', tilt, tiltVal));
    }
    el.addEventListener('click', () => on.onSelect(selected === f.id ? null : f.id));
    return { el, level, tilt, tiltVal, dirBtn };
  };

  const panel: FansPanel = {
    el: h('section', { id: 'fans' }, h('h2', { text: 'Fans' }), h('div', { className: 'row' }, kindSel, openingSel, addBtn), hint, list),
    sync(s) {
      cur = s;
      const sig = s.fans.map((f) => f.id).join(',');
      if (sig !== signature) {
        signature = sig;
        rows.clear();
        list.replaceChildren();
        for (const f of s.fans) {
          const r = buildRow(f);
          rows.set(f.id, r);
          list.append(r.el);
        }
      }
      for (const f of s.fans) {
        const r = rows.get(f.id);
        if (!r) continue;
        r.level.value = String(f.level);
        if (r.dirBtn) r.dirBtn.textContent = windowFanBlowsIn(f, plan) ? 'In' : 'Out';
        if (r.tilt && r.tiltVal) {
          const t = Math.round(dirToYawTilt(f.dir).tilt);
          r.tilt.value = String(t);
          r.tiltVal.textContent = `${t}°`;
        }
      }
      panel.setSelected(selected);
      panel.setMode(mode);
    },
    setMode(m) {
      mode = m;
      for (const r of rows.values()) r.el.classList.toggle('not-2d', m === '2d' && r.el.dataset.kind === 'ceiling');
    },
    setPlacing(kind) { placing = kind; refreshAdd(); },
    setSelected(id) {
      selected = id;
      for (const [fid, r] of rows) r.el.classList.toggle('selected', fid === id);
    },
  };
  refreshAdd();
  panel.sync(initial);
  return panel;
}
