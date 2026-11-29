import type { Floorplan } from '../plan/schema';
import { FURNITURE_PRESETS, editBlock, presetLabel, type Block, type BlockField } from '../plan/furniture';
import { h } from './dom';
import { showToast } from './fans';
import type { Scenario } from './scenario';

export interface FurniturePanelHandlers {
  onScenario(next: Scenario): void;
  /** Enter (preset key) or leave (null) floor-placement mode for a block. */
  onPlaceMode(preset: string | null): void;
  onSelect(id: string | null): void;
}

export interface FurniturePanel {
  el: HTMLElement;
  sync(s: Scenario): void;
  setPlacing(preset: string | null): void;
  setSelected(id: string | null): void;
}

const FIELDS: { key: BlockField; label: string; step: number }[] = [
  { key: 'x', label: 'x', step: 0.05 },
  { key: 'y', label: 'y', step: 0.05 },
  { key: 'length', label: 'L', step: 0.05 },
  { key: 'width', label: 'W', step: 0.05 },
  { key: 'height', label: 'H', step: 0.05 },
  { key: 'bottom', label: 'bottom', step: 0.05 },
  { key: 'rotationDeg', label: 'rot°', step: 5 },
];

const show = (key: BlockField, v: number) => (key === 'rotationDeg' ? String(Math.round(v * 10) / 10) : String(Math.round(v * 1000) / 1000));

/**
 * "Furniture" panel section: a preset select and "Add, then click the floor", and one row per block
 * with number inputs (x, y, L, W, H, bottom, rotation) and Delete. An edit is clamped to the limits;
 * one that cannot be (not a number, centre outside the flat) shows a toast and reverts.
 */
export function createFurniturePanel(plan: Floorplan, initial: Scenario, on: FurniturePanelHandlers): FurniturePanel {
  let cur = initial;
  let selected: string | null = null;
  let placing: string | null = null;

  const presetSel = h('select', { id: 'furn-preset' });
  for (const [key, p] of Object.entries(FURNITURE_PRESETS)) presetSel.append(h('option', { value: key, text: p.label }));
  const addBtn = h('button', { id: 'furn-add' });
  const hint = h('div', { id: 'furn-hint', className: 'note' });
  const list = h('div', { id: 'furn-list' });
  const refreshAdd = () => {
    addBtn.textContent = placing ? 'Cancel' : 'Add, then click the floor';
    addBtn.classList.toggle('on', placing !== null);
    hint.textContent = placing ? `Click the floor inside a room to place the ${FURNITURE_PRESETS[placing]?.label ?? 'block'}.` : '';
  };
  presetSel.addEventListener('change', () => { if (placing) on.onPlaceMode(presetSel.value); });
  addBtn.addEventListener('click', () => on.onPlaceMode(placing ? null : presetSel.value));

  type Row = { el: HTMLElement; inputs: Map<BlockField, HTMLInputElement> };
  const rows = new Map<string, Row>();
  let signature = '';

  const buildRow = (b: Block): Row => {
    const inputs = new Map<BlockField, HTMLInputElement>();
    const fields = FIELDS.map(({ key, label, step }) => {
      const input = h('input', { type: 'number', className: `furn-${key}`, step, title: label });
      input.addEventListener('click', (ev) => ev.stopPropagation());
      input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      input.addEventListener('change', () => {
        const block = cur.furniture.find((x) => x.id === b.id);
        if (!block) return;
        const r = editBlock(block, key, input.value.trim() === '' ? NaN : Number(input.value), plan);
        if (!r.ok) {
          showToast(r.reason);
          input.value = show(key, block[key]);
          return;
        }
        input.value = show(key, r.block[key]);
        on.onScenario({ ...cur, furniture: cur.furniture.map((x) => (x.id === b.id ? r.block : x)) });
      });
      inputs.set(key, input);
      return h('label', { className: 'furn-field' }, `${label} `, input);
    });
    const del = h('button', { className: 'furn-del', text: 'Delete' });
    del.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (selected === b.id) on.onSelect(null);
      on.onScenario({ ...cur, furniture: cur.furniture.filter((x) => x.id !== b.id) });
    });
    const el = h(
      'div', { className: 'furn-row', id: `furn-row-${b.id}` },
      h('div', { className: 'row' }, h('b', { text: b.id }), ` ${presetLabel(b)} `, del),
      h('div', { className: 'row furn-fields' }, ...fields),
    );
    el.dataset.block = b.id;
    el.addEventListener('click', () => on.onSelect(selected === b.id ? null : b.id));
    return { el, inputs };
  };

  const panel: FurniturePanel = {
    el: h('section', { id: 'furniture' }, h('h2', { text: 'Furniture' }), h('div', { className: 'row' }, presetSel, addBtn), hint, list),
    sync(s) {
      cur = s;
      const sig = s.furniture.map((b) => b.id).join(',');
      if (sig !== signature) {
        signature = sig;
        rows.clear();
        list.replaceChildren();
        for (const b of s.furniture) {
          const r = buildRow(b);
          rows.set(b.id, r);
          list.append(r.el);
        }
      }
      for (const b of s.furniture) {
        const r = rows.get(b.id);
        if (!r) continue;
        for (const [key, input] of r.inputs) {
          if (document.activeElement === input) continue; // never overwrite what the user is typing
          input.value = show(key, b[key]);
        }
      }
      panel.setSelected(selected);
    },
    setPlacing(preset) {
      placing = preset;
      if (preset) presetSel.value = preset;
      refreshAdd();
    },
    setSelected(id) {
      selected = id;
      for (const [bid, r] of rows) r.el.classList.toggle('selected', bid === id);
    },
  };
  refreshAdd();
  panel.sync(initial);
  return panel;
}
