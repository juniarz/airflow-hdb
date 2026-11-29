import type { Floorplan } from '../plan/schema';
import type { RoomStat } from '../sim/stats';
import { h } from './dom';
import { createCompass } from './compass';
import { createOpeningsList } from './openings';
import { createSimControls } from './simControls';
import { ACH_CAVEAT, createStatsTable } from './statsTable';
import { createFansPanel, type FansPanel } from './fansPanel';
import { createFurniturePanel, type FurniturePanel } from './furniturePanel';
import type { FanKind } from '../sim/fans';
import { WIND_PRESETS, openingPreset, windPreset, type Scenario, type SlotName, type WindPresetName } from './scenario';

export interface PanelHandlers {
  /** The user asked for a new scenario; the app applies it and calls panel.sync(next). */
  onScenario(next: Scenario): void;
  onSliceHeight(z: number): void;
  onPlay(playing: boolean): void;
  onSimSpeed(factor: number): void;
  onReset(): void;
  /** Smoke mode; `opening` is an index into plan.openings (used when mode is 'opening'). */
  onSmoke(mode: SmokeMode, opening: number): void;
  onArrows(on: boolean): void;
  /** Cool-air overlay on the slice (off by default). */
  onCoolAir(on: boolean): void;
  /** Enter (kind) or leave (null) floor-placement mode for a standing or ceiling fan. */
  onPlaceMode(kind: Exclude<FanKind, 'window'> | null): void;
  onAddWindowFan(openingId: string): void;
  /** A fan row was selected (or deselected with null). */
  onSelectFan(id: string | null): void;
  /** Enter (preset key) or leave (null) floor-placement mode for a furniture block. */
  onPlaceBlockMode(preset: string | null): void;
  /** A furniture row was selected (or deselected with null). */
  onSelectBlock(id: string | null): void;
  /** Scenarios section: save the current scenario into a slot, load a slot, or load the other slot. */
  onSaveSlot(slot: SlotName): void;
  onLoadSlot(slot: SlotName): void;
  onSwapSlots(): void;
}

export type SmokeMode = 'off' | 'everywhere' | 'opening';

export interface Panel {
  sync(s: Scenario): void;
  setStats(stats: RoomStat[], cool?: Record<string, number> | null): void;
  /** Short note under the smoke controls ('' clears it). */
  setSmokeNote(text: string): void;
  setPlacing: FansPanel['setPlacing'];
  setSelectedFan: FansPanel['setSelected'];
  setPlacingBlock: FurniturePanel['setPlacing'];
  setSelectedBlock: FurniturePanel['setSelected'];
  /** Which slots hold a scenario: enables Load and Swap. */
  setSlots(filled: Record<SlotName, boolean>): void;
}

export const SLICE_PRESETS = [0.5, 1.1, 1.6] as const;

/** Shown under the Cool air toggle. */
export const COOL_NOTE =
  'Blue = share of the air that came from an aircon. Temperature and buoyancy are not modelled: real cool air sinks toward the floor.';

const section = (title: string, ...kids: Node[]) => h('section', {}, h('h2', { text: title }), ...kids);

export function createPanel(root: HTMLElement, plan: Floorplan, initial: Scenario, sliceZ: number, on: PanelHandlers): Panel {
  let cur = initial;
  const emit = (next: Scenario) => on.onScenario(next);

  // Wind
  const degText = h('span', { id: 'wind-deg' });
  const speedText = h('span', { id: 'wind-speed-val' });
  const compass = createCompass((d) => emit({ ...cur, windFromDeg: d }));
  const slider = h('input', { id: 'wind-speed', type: 'range', min: 0, max: 5, step: 0.1 });
  slider.addEventListener('input', () => emit({ ...cur, windSpeed: Number(slider.value) }));
  const presetBtn = (name: WindPresetName, label: string) => {
    const b = h('button', { id: `preset-${name}`, text: label });
    b.addEventListener('click', () => emit(windPreset(cur, name)));
    return b;
  };
  const wind = section(
    'Wind',
    h('div', { className: 'row' }, compass.el, h('div', {}, h('div', {}, 'from ', degText, '°'), h('div', {}, speedText, ' m/s'))),
    slider,
    h('div', { className: 'row' }, presetBtn('sw', `SW ${WIND_PRESETS.sw.speed}`), presetBtn('ne', `NE ${WIND_PRESETS.ne.speed}`), presetBtn('calm', `Calm ${WIND_PRESETS.calm.speed}`)),
  );

  // Openings
  const list = createOpeningsList(plan, (changes) => emit({ ...cur, open: { ...cur.open, ...changes } }));
  const opBtn = (p: 'allOpen' | 'allClosed' | 'night', label: string) => {
    const b = h('button', { id: `op-${p}`, text: label });
    b.addEventListener('click', () => emit(openingPreset(plan, cur, p)));
    return b;
  };
  const openings = section('Openings', h('div', { className: 'row' }, opBtn('allOpen', 'All open'), opBtn('allClosed', 'All closed'), opBtn('night', 'Night')), list.el);

  // Slice height
  const sliceVal = h('span', { id: 'slice-val' });
  const sliceRange = h('input', { id: 'slice-height', type: 'range', min: 0.1, max: 2.4, step: 0.1, value: sliceZ });
  const setSlice = (z: number) => {
    sliceRange.value = String(z);
    sliceVal.textContent = z.toFixed(1);
    on.onSliceHeight(z);
  };
  sliceRange.addEventListener('input', () => setSlice(Number(sliceRange.value)));
  const sliceBtns = SLICE_PRESETS.map((z) => {
    const b = h('button', { className: 'slice-btn', text: `${z}` });
    b.addEventListener('click', () => setSlice(z));
    return b;
  });
  sliceVal.textContent = sliceZ.toFixed(1);
  const slice = section('Slice height (m)', h('div', { className: 'row' }, ...sliceBtns, sliceVal), sliceRange);

  // Smoke and arrows (both off by default)
  const smokeSel = h('select', { id: 'smoke-opening-id' });
  for (const op of plan.openings) smokeSel.append(h('option', { value: op.id, text: op.id }));
  const smokeNote = h('div', { id: 'smoke-note', className: 'note' });
  const radios = (['off', 'everywhere', 'opening'] as const).map((mode) => {
    const r = h('input', { type: 'radio', name: 'smoke', id: `smoke-${mode}`, value: mode, checked: mode === 'off' });
    return { mode, r, label: h('label', {}, r, ` ${mode === 'off' ? 'Off' : mode === 'everywhere' ? 'Everywhere' : 'From opening'}`) };
  });
  const emitSmoke = () => {
    const mode = radios.find((x) => x.r.checked)?.mode ?? 'off';
    on.onSmoke(mode, plan.openings.findIndex((op) => op.id === smokeSel.value));
  };
  for (const { r } of radios) r.addEventListener('change', emitSmoke);
  smokeSel.addEventListener('change', () => {
    if (radios[2].r.checked) emitSmoke();
  });
  const arrows = h('input', { type: 'checkbox', id: 'arrows' });
  arrows.addEventListener('change', () => on.onArrows(arrows.checked));
  const smoke = section('Smoke', h('div', { className: 'row' }, ...radios.map((x) => x.label)), h('div', { className: 'row' }, smokeSel), smokeNote);
  const arrowSec = section('Arrows', h('div', { className: 'row' }, h('label', {}, arrows, ' Show on the slice')));
  const cool = h('input', { type: 'checkbox', id: 'cool-air' });
  cool.addEventListener('change', () => on.onCoolAir(cool.checked));
  const coolSec = section(
    'Cool air',
    h('div', { className: 'row' }, h('label', {}, cool, ' Cool air on the slice')),
    h('p', { id: 'cool-note', className: 'note', text: COOL_NOTE }),
  );

  const stats = createStatsTable(plan);
  const sim = createSimControls({ play: on.onPlay, speed: on.onSimSpeed, reset: on.onReset });

  const fans = createFansPanel(plan, initial, {
    onScenario: emit, onPlaceMode: on.onPlaceMode, onAddWindowFan: on.onAddWindowFan, onSelect: on.onSelectFan,
  });

  const furniture = createFurniturePanel(plan, initial, {
    onScenario: emit, onPlaceMode: on.onPlaceBlockMode, onSelect: on.onSelectBlock,
  });

  // Scenarios (A/B slots)
  const slotBtn = (id: string, text: string, fn: () => void) => {
    const b = h('button', { id, text });
    b.addEventListener('click', fn);
    return b;
  };
  const loadA = slotBtn('slot-load-a', 'Load A', () => on.onLoadSlot('A'));
  const loadB = slotBtn('slot-load-b', 'Load B', () => on.onLoadSlot('B'));
  const swapBtn = slotBtn('slot-swap', 'Swap A\u2194B', () => on.onSwapSlots());
  const scenarios = section(
    'Scenarios',
    h('div', { className: 'row' }, slotBtn('slot-save-a', 'Save A', () => on.onSaveSlot('A')), slotBtn('slot-save-b', 'Save B', () => on.onSaveSlot('B'))),
    h('div', { className: 'row' }, loadA, loadB, swapBtn),
  );

  root.append(section('Simulation', sim.el), wind, openings, fans.el, furniture.el, scenarios, slice, smoke, arrowSec, coolSec, section('Rooms (1.1 m)', stats.el, h('p', { id: 'ach-note', className: 'note', text: ACH_CAVEAT })));

  const panel: Panel = {
    sync(s) {
      cur = s;
      compass.set(s.windFromDeg);
      degText.textContent = String(Math.round(s.windFromDeg));
      slider.value = String(s.windSpeed);
      speedText.textContent = s.windSpeed.toFixed(1);
      list.sync(s.open);
      fans.sync(s);
      furniture.sync(s);
    },
    setStats: (st, c) => stats.update(st, c),
    setSmokeNote: (text) => { smokeNote.textContent = text; },
    setPlacing: (k) => fans.setPlacing(k),
    setSelectedFan: (id) => fans.setSelected(id),
    setPlacingBlock: (p) => furniture.setPlacing(p),
    setSelectedBlock: (id) => furniture.setSelected(id),
    setSlots: (f) => {
      loadA.disabled = !f.A;
      loadB.disabled = !f.B;
      swapBtn.disabled = !(f.A && f.B);
    },
  };
  panel.setSlots({ A: false, B: false });
  panel.sync(initial);
  return panel;
}
