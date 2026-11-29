import { h } from './dom';
import type { WindReading } from '../wind/liveWind';
import { applyFacadeFactor, fetchDataGov, fetchOpenMeteo, listDataGovStations } from '../wind/liveWind';

const LS_SOURCE = 'lw_source';
const LS_STATION = 'lw_station';
const LS_LAT = 'lw_lat';
const LS_LON = 'lw_lon';
const LS_FACTOR = 'lw_factor';
const LS_AUTO = 'lw_auto';

const REFRESH_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_FACTOR = 0.6;
const SOURCES: Array<{ id: 'datagov' | 'openmeteo'; label: string }> = [
  { id: 'datagov', label: 'data.gov.sg' },
  { id: 'openmeteo', label: 'Open-Meteo' },
];

interface LiveWindPanelHandlers {
  onScenario(next: { windFromDeg: number; windSpeed: number }): void;
}

export interface LiveWindPanel {
  el: HTMLElement;
  /** Reflect current scenario wind values (for status display). */
  sync(windFromDeg: number, windSpeed: number): void;
  /** Turn auto-refresh off (called when user changes wind manually). */
  setAutoRefresh(on: boolean): void;
}

export function createLiveWindPanel(handlers: LiveWindPanelHandlers): LiveWindPanel {
  let source = (localStorage.getItem(LS_SOURCE) as 'datagov' | 'openmeteo') ?? 'datagov';
  let stationId = localStorage.getItem(LS_STATION) ?? '';
  const rawLat = localStorage.getItem(LS_LAT);
  const rawLon = localStorage.getItem(LS_LON);
  const rawFactor = localStorage.getItem(LS_FACTOR);
  let lat = rawLat !== null ? Number(rawLat) : 1.3521;
  let lon = rawLon !== null ? Number(rawLon) : 103.8198;
  let factor = rawFactor !== null ? Number(rawFactor) : DEFAULT_FACTOR;
  let autoOn = localStorage.getItem(LS_AUTO) !== 'false'; // default on

  let currentReading: WindReading | null = null;
  let lastWindFromDeg = 0;
  let lastWindSpeed = 0;

  // Auto-refresh timer.
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const startTimer = () => {
    clearTimer();
    if (autoOn) timer = setTimeout(fetch, REFRESH_MS);
  };

  // ---- DOM ----

  const sourceSel = h('select', { id: 'lw-source' });
  for (const s of SOURCES) sourceSel.append(h('option', { value: s.id, text: s.label }));
  sourceSel.value = source;

  const stationSel = h('select', { id: 'lw-station' });
  stationSel.hidden = true;
  const stationOptions: Array<{ el: HTMLOptionElement; id: string }> = [];

  const latInput = h('input', { id: 'lw-lat', type: 'number', step: 'any', value: String(lat), size: 8 });
  const lonInput = h('input', { id: 'lw-lon', type: 'number', step: 'any', value: String(lon), size: 8 });
  const coordGroup = h('div', { id: 'lw-coords' }, latInput, ', ', lonInput);

  const fetchBtn = h('button', { id: 'lw-fetch', text: 'Fetch live wind' });
  const autoToggle = h('input', { id: 'lw-auto', type: 'checkbox', checked: autoOn });
  const autoLabel = h('label', { htmlFor: 'lw-auto' }, autoToggle, ' Auto-refresh');

  const factorSlider = h('input', { id: 'lw-factor', type: 'range', min: 0.3, max: 1.0, step: 0.05, value: String(factor) });
  const factorVal = h('span', { id: 'lw-factor-val' }, factor.toFixed(2));

  const statusEl = h('div', { id: 'lw-status', className: 'note' });

  // ---- Persistence ----

  const persist = () => {
    localStorage.setItem(LS_SOURCE, source);
    localStorage.setItem(LS_STATION, stationId);
    localStorage.setItem(LS_LAT, String(lat));
    localStorage.setItem(LS_LON, String(lon));
    localStorage.setItem(LS_FACTOR, String(factor));
    localStorage.setItem(LS_AUTO, String(autoOn));
  };

  // ---- Fetching ----

  const setStatus = (text: string) => { statusEl.textContent = text; };

  const showReading = (r: WindReading) => {
    currentReading = r;
    const adjusted = applyFacadeFactor(r, factor);
    lastWindFromDeg = adjusted.fromDeg;
    lastWindSpeed = adjusted.speedMs;
    handlers.onScenario({ windFromDeg: adjusted.fromDeg, windSpeed: adjusted.speedMs });
    const realNote = 'clampedFrom' in adjusted && adjusted.clampedFrom !== undefined
      ? ` (clamped from ${adjusted.clampedFrom!.toFixed(1)} m/s)`
      : '';
    setStatus(` ${r.label} — ${adjusted.fromDeg}° / ${adjusted.speedMs.toFixed(1)} m/s${realNote}  (${new Date(r.observedAt).toLocaleTimeString()})`);
  };

  const showError = (msg: string) => {
    setStatus(` Error: ${msg}`);
  };

  const fetch = async () => {
    if (!autoOn && !currentReading) return; // only auto-fetch when active
    fetchBtn.disabled = true;
    setStatus(' Fetching…');
    try {
      let reading: WindReading | { error: string };
      if (source === 'datagov') {
        if (!stationId) { showError('No station selected'); return; }
        reading = await fetchDataGov(stationId);
      } else {
        reading = await fetchOpenMeteo(lat, lon);
      }
      if ('error' in reading) {
        showError(reading.error);
      } else {
        showReading(reading);
        startTimer();
      }
    } catch (e) {
      showError(e instanceof Error ? e.message : 'Fetch failed');
    } finally {
      fetchBtn.disabled = false;
    }
  };

  // ---- Station list loading ----

  const loadStations = async () => {
    try {
      const res = await globalThis.fetch('https://api-open.data.gov.sg/v2/real-time/api/wind-direction');
      if (!res.ok) return;
      const json = await res.json();
      const stations = listDataGovStations(json);
      stationOptions.length = 0;
      stationSel.replaceChildren();
      for (const s of stations) {
        const opt = h('option', { value: s.id, text: `${s.name} (${s.id})` });
        stationSel.append(opt);
        stationOptions.push({ el: opt, id: s.id });
      }
      // Restore previously selected station if still in list.
      if (stationId && stationOptions.some((o) => o.id === stationId)) {
        stationSel.value = stationId;
      } else if (stationOptions.length > 0) {
        stationSel.value = stationOptions[0].id;
        stationId = stationOptions[0].id;
        persist();
      }
    } catch {
      // Silently fail — stations will be empty.
    }
  };

  // ---- Events ----

  sourceSel.addEventListener('change', () => {
    source = sourceSel.value as 'datagov' | 'openmeteo';
    persist();
    stationSel.hidden = source !== 'datagov';
    coordGroup.hidden = source === 'datagov';
    if (source === 'datagov' && stationOptions.length === 0) loadStations();
  });

  stationSel.addEventListener('change', () => {
    stationId = stationSel.value;
    persist();
  });

  latInput.addEventListener('change', () => {
    const v = Number(latInput.value);
    if (Number.isFinite(v)) { lat = v; persist(); }
  });
  lonInput.addEventListener('change', () => {
    const v = Number(lonInput.value);
    if (Number.isFinite(v)) { lon = v; persist(); }
  });

  fetchBtn.addEventListener('click', fetch);

  autoToggle.addEventListener('change', () => {
    autoOn = autoToggle.checked;
    persist();
    if (autoOn) startTimer(); else clearTimer();
  });

  factorSlider.addEventListener('input', () => {
    factor = Number(factorSlider.value);
    factorVal.textContent = factor.toFixed(2);
    persist();
  });

  // ---- Public API ----

  const panel: LiveWindPanel = {
    el: h('section', { id: 'live-wind' },
      h('h3', { text: 'Live wind' }),
      h('div', { className: 'row' }, sourceSel, stationSel),
      coordGroup,
      h('div', { className: 'row' }, fetchBtn, autoLabel),
      h('div', { className: 'row' },
        h('label', {}, 'Facade ', factorSlider, ' ', factorVal,
          h('span', { title: 'Station wind is at ~10 m in open terrain; a 2nd-storey façade is usually weaker.', className: 'hint' }, '(?)')
        ),
      ),
      statusEl,
    ),
    sync(windFromDeg, windSpeed) {
      lastWindFromDeg = windFromDeg;
      lastWindSpeed = windSpeed;
    },
    setAutoRefresh(on) {
      autoOn = on;
      autoToggle.checked = on;
      persist();
      if (on && currentReading) startTimer(); else clearTimer();
    },
  };

  // Initialize visibility and load stations if needed.
  coordGroup.hidden = source !== 'openmeteo';
  if (source === 'datagov' && stationOptions.length === 0) loadStations();
  if (autoOn && currentReading) startTimer();

  return panel;
}
