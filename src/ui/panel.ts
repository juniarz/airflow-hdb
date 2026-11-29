import type { Floorplan } from '../plan/schema';
import type { RoomStat } from '../sim/stats';
import { h } from './dom';
import { createCompass } from './compass';
import { createOpeningsList } from './openings';
import { createSimControls } from './simControls';
import { ACH_2D_NOTE, ACH_CAVEAT, createStatsTable } from './statsTable';
import { PERF_Z2D, type SimMode } from '../config';
import { createFansPanel, type FansPanel } from './fansPanel';
import { createFurniturePanel, type FurniturePanel } from './furniturePanel';
import { createLiveWindPanel, type LiveWindPanel } from './liveWindPanel';
import type { FanKind } from '../sim/fans';
import { WIND_PRESETS, openingPreset, windPreset, type Scenario, type SlotName, type WindPresetName } from './scenario';

export interface PanelHandlers {
  /** The user asked for a new scenario; the app applies it and calls panel.sync(next). `liveWind` is true when the change came from the live-wind panel. */
  onScenario(next: Scenario, liveWind?: boolean): void;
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
  /** The 2D | 3D switch at the top of the panel. */
  onMode(mode: SimMode): void;
  /** The 2D plan height (0.5 / 1.1 / 1.6 m), used in 2D mode. */
  onZ2d(z: (typeof PERF_Z2D)[number]): void;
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
  /**
   * Shows the mode: the switch, the 2D height select (2D only), the 3D slice-height section (3D only),
   * the stats columns and note, and the ceiling fans' "not simulated in 2D".
   */
  setMode(mode: SimMode, z2d: number): void;
  /** Turn live-wind auto-refresh on or off. */
  setLiveWindAutoRefresh(on: boolean): void;
  /** Set smoke mode radio and opening select (for restoring from URL). */
  setSmoke(mode: SmokeMode, openingIndex: number): void;
  /** Set the cool-air checkbox (for restoring from URL). */
  setCoolAir(on: boolean): void;
}

export const SLICE_PRESETS = [0.5, 1.1, 1.6] as const;

/** Shown under the Cool air toggle. */
export const COOL_NOTE =
  'Blue = share of the air that came from an aircon. Temperature and buoyancy are not modelled: real cool air sinks toward the floor.';

const section = (title: string, ...kids: Node[]) => h('section', {}, h('h2', { text: title }), ...kids);

export function createPanel(root: HTMLElement, plan: Floorplan, initial: Scenario, sliceZ: number, on: PanelHandlers): Panel {
  let cur = initial;
  const emit = (next: Scenario, liveWind?: boolean) => on.onScenario(next, liveWind);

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

  // Live wind subsection
  const liveWind = createLiveWindPanel({
    onScenario: ({ windFromDeg, windSpeed }) => emit({ ...cur, windFromDeg, windSpeed }, true),
  });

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

  // Mode: 2D | 3D, and the 2D plan height
  const modeBtn = (m: SimMode) => {
    const b = h('button', { id: `mode-${m}`, text: m.toUpperCase() });
    b.addEventListener('click', () => on.onMode(m));
    return b;
  };
  const mode2d = modeBtn('2d'), mode3d = modeBtn('3d');
  const z2dSel = h('select', { id: 'z2d' }, ...PERF_Z2D.map((z) => h('option', { value: String(z), text: `${z} m` })));
  z2dSel.addEventListener('change', () => on.onZ2d(Number(z2dSel.value) as (typeof PERF_Z2D)[number]));
  const z2dRow = h('div', { className: 'row', id: 'z2d-row' }, h('label', { htmlFor: 'z2d' }, 'Height '), z2dSel);
  const modeSec = h('section', { id: 'mode-sec' }, h('h2', { text: 'Mode' }), h('div', { className: 'row' }, mode2d, mode3d), z2dRow);
  const simSec = section('Simulation', sim.el);
  simSec.id = 'sim-sec';
  const roomsTitle = h('h2', { text: 'Rooms (1.1 m)' });
  const achNote = h('p', { id: 'ach-note', className: 'note', text: ACH_CAVEAT });
  const rooms = h('section', {}, roomsTitle, stats.el, achNote);

  root.append(modeSec, simSec, wind, liveWind.el, openings, fans.el, furniture.el, scenarios, slice, smoke, arrowSec, coolSec, rooms);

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
      liveWind.sync(s.windFromDeg, s.windSpeed);
    },
    setStats: (st, c) => stats.update(st, c),
    setSmokeNote: (text) => { smokeNote.textContent = text; },
    setPlacing: (k) => fans.setPlacing(k),
    setSelectedFan: (id) => fans.setSelected(id),
    setPlacingBlock: (p) => furniture.setPlacing(p),
    setSelectedBlock: (id) => furniture.setSelected(id),
    setMode(m, z2d) {
      mode2d.classList.toggle('on', m === '2d');
      mode3d.classList.toggle('on', m === '3d');
      z2dRow.hidden = m !== '2d';
      z2dSel.value = String(z2d);
      slice.hidden = m === '2d'; // in 2D the slice is the whole plane at the 2D height
      stats.setMode(m);
      roomsTitle.textContent = `Rooms (${m === '2d' ? z2d : 1.1} m)`;
      achNote.textContent = m === '2d' ? ACH_2D_NOTE : ACH_CAVEAT;
      fans.setMode(m);
    },
    setSlots: (f) => {
      loadA.disabled = !f.A;
      loadB.disabled = !f.B;
      swapBtn.disabled = !(f.A && f.B);
    },
    setLiveWindAutoRefresh: (on) => liveWind.setAutoRefresh(on),
    setSmoke(mode, openingIndex) {
      for (const r of radios) r.r.checked = r.mode === mode;
      if (mode === 'opening' && openingIndex >= 0 && openingIndex < plan.openings.length) {
        smokeSel.value = plan.openings[openingIndex].id;
      }
    },
    setCoolAir(on) { cool.checked = on; },
  };
  panel.setSlots({ A: false, B: false });
  panel.setMode('3d', 1.1);
  panel.sync(initial);
  return panel;
}
