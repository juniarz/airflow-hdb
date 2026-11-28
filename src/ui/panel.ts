import type { Floorplan } from '../plan/schema';
import type { RoomStat } from '../sim/stats';
import { h } from './dom';
import { createCompass } from './compass';
import { createOpeningsList } from './openings';
import { createSimControls } from './simControls';
import { createStatsTable } from './statsTable';
import { WIND_PRESETS, openingPreset, windPreset, type Scenario, type WindPresetName } from './scenario';

export interface PanelHandlers {
  /** The user asked for a new scenario; the app applies it and calls panel.sync(next). */
  onScenario(next: Scenario): void;
  onSliceHeight(z: number): void;
  onPlay(playing: boolean): void;
  onSimSpeed(factor: number): void;
  onReset(): void;
}

export interface Panel {
  sync(s: Scenario): void;
  setStats(stats: RoomStat[]): void;
}

export const SLICE_PRESETS = [0.5, 1.1, 1.6] as const;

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
  const list = createOpeningsList(plan, (id, open) => emit({ ...cur, open: { ...cur.open, [id]: open } }));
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

  const stats = createStatsTable(plan);
  const sim = createSimControls({ play: on.onPlay, speed: on.onSimSpeed, reset: on.onReset });

  root.append(section('Simulation', sim.el), wind, openings, slice, section('Rooms (1.1 m)', stats.el));

  const panel: Panel = {
    sync(s) {
      cur = s;
      compass.set(s.windFromDeg);
      degText.textContent = String(Math.round(s.windFromDeg));
      slider.value = String(s.windSpeed);
      speedText.textContent = s.windSpeed.toFixed(1);
      list.sync(s.open);
    },
    setStats: (st) => stats.update(st),
  };
  panel.sync(initial);
  return panel;
}
