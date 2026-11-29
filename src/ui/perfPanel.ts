import {
  PARTICLES_MAX, PARTICLES_STEP, PERF_MARGINS, PERF_PRESETS, PERF_RES2D, PERF_RESOLUTIONS, activePreset, dxLabel,
  type PerfPresetName, type PerfSettings, type SimMode,
} from '../config';
import { h } from './dom';

export interface PerfPanel {
  el: HTMLElement;
  /** Shows `s` (the app's current requested settings). */
  sync(s: PerfSettings): void;
  /** The resolution Auto resolved to, shown in the Auto option ("Auto (10 cm)"); null before it is known. */
  setAutoDx(dx: number | null): void;
  /** A rebuild is running (or queued): shows a note. Controls stay usable; a change made now is queued. */
  setBusy(busy: boolean): void;
  /** The 2D resolution select is live only in 2D mode. */
  setMode(mode: SimMode): void;
}

const PRESET_LABEL: Record<PerfPresetName, string> = { low: 'Low', medium: 'Medium', high: 'High' };

/**
 * Performance section: Low / Medium / High presets (each sets all four fields), resolution, margin,
 * particle count and the 2D resolution (enabled in 2D mode, see setMode). Every change calls `onChange`
 * with the complete new settings; the app decides what to rebuild.
 */
export function createPerfPanel(initial: PerfSettings, onChange: (next: PerfSettings) => void): PerfPanel {
  let cur = initial;
  const emit = (next: PerfSettings) => onChange(next);

  const presetText = h('span', { id: 'perf-preset' });
  const presetBtns = (Object.keys(PERF_PRESETS) as PerfPresetName[]).map((name) => {
    const b = h('button', { id: `perf-${name}`, text: PRESET_LABEL[name] });
    b.addEventListener('click', () => emit({ ...cur, ...PERF_PRESETS[name] })); // the mode and 2D height are kept
    return { name, b };
  });

  const autoOpt = h('option', { value: 'auto', text: 'Auto' });
  const res = h('select', { id: 'perf-res' }, autoOpt, ...PERF_RESOLUTIONS.map((d) => h('option', { value: String(d), text: dxLabel(d) })));
  res.addEventListener('change', () => {
    const v = res.value === 'auto' ? 'auto' : (Number(res.value) as PerfSettings['resolution']);
    emit({ ...cur, resolution: v });
  });

  const marginBtns = PERF_MARGINS.map((m) => {
    const b = h('button', { id: `perf-margin-${m}`, text: `${m} m` });
    b.addEventListener('click', () => { if (cur.margin !== m) emit({ ...cur, margin: m }); });
    return { m, b };
  });

  const partVal = h('span', { id: 'perf-particles-val' });
  const part = h('input', { id: 'perf-particles', type: 'range', min: 0, max: PARTICLES_MAX, step: PARTICLES_STEP });
  // the count follows the slider while dragging; particles are re-allocated once, on release
  part.addEventListener('input', () => { partVal.textContent = Number(part.value).toLocaleString('en'); });
  part.addEventListener('change', () => emit({ ...cur, particles: Number(part.value) }));

  const res2d = h('select', { id: 'perf-res2d', disabled: true }, ...PERF_RES2D.map((d) => h('option', { value: String(d), text: dxLabel(d) })));
  res2d.addEventListener('change', () => emit({ ...cur, res2d: Number(res2d.value) as PerfSettings['res2d'] }));
  const busyNote = h('div', { id: 'perf-busy', className: 'note' });
  const res2dNote = h('span', { id: 'perf-res2d-note', className: 'hint', text: 'used in 2D mode' });

  const el = h('section', { id: 'perf' },
    h('h2', { text: 'Performance' }),
    h('div', { className: 'row' }, ...presetBtns.map((x) => x.b), h('span', {}, 'Preset: ', presetText)),
    h('div', { className: 'row' }, h('label', { htmlFor: 'perf-res' }, 'Resolution '), res),
    h('div', { className: 'row' }, 'Margin ', ...marginBtns.map((x) => x.b)),
    h('div', { className: 'row' }, 'Particles ', partVal),
    part,
    h('div', { className: 'row' }, h('label', { htmlFor: 'perf-res2d' }, '2D resolution '), res2d, res2dNote),
    busyNote,
  );

  return {
    el,
    sync(s) {
      cur = s;
      const p = activePreset(s);
      presetText.textContent = p ? PRESET_LABEL[p] : 'Custom';
      for (const x of presetBtns) x.b.classList.toggle('on', x.name === p);
      res.value = String(s.resolution);
      for (const x of marginBtns) x.b.classList.toggle('on', x.m === s.margin);
      part.value = String(s.particles);
      partVal.textContent = s.particles.toLocaleString('en');
      res2d.value = String(s.res2d);
    },
    setAutoDx(dx) {
      autoOpt.textContent = dx === null ? 'Auto' : `Auto (${dxLabel(dx)})`;
    },
    setBusy(busy) {
      busyNote.textContent = busy ? 'Rebuilding the grid…' : '';
    },
    setMode(mode) {
      res2d.disabled = mode !== '2d';
      res2dNote.textContent = mode === '2d' ? '' : 'used in 2D mode';
    },
  };
}
