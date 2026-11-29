// Pure parsers and fetchers for live wind from data.gov.sg and Open-Meteo.
// None of these throw; errors are returned as { error: string }.

export interface WindReading {
  fromDeg: number;
  speedMs: number;
  observedAt: string;
  source: 'datagov' | 'openmeteo';
  label: string;
}

interface DataGovStationsPayload {
  code?: number;
  data?: { stations?: Array<{ id: string; name: string }>; readings?: Array<Record<string, unknown>> };
}

interface DataGovReadingEntry {
  stationId: string;
  value: number;
}

interface DataGovReadingBlock {
  timestamp?: string;
  data?: DataGovReadingEntry[];
}

export interface OpenMeteoPayload {
  latitude?: number;
  longitude?: number;
  current?: {
    time?: string;
    wind_speed_10m?: number;
    wind_direction_10m?: number;
  };
}

// ---- Parsers ----

/**
 * Parse a data.gov.sg pair of responses into a WindReading.
 * `dirJson` is the wind-direction API response; `speedJson` is the wind-speed API response.
 * `stationId` selects which station to use. Speed values are in knots and converted to m/s (× 0.5144).
 */
export function parseDataGov(
  dirJson: unknown,
  speedJson: unknown,
  stationId: string,
): WindReading | { error: string } {
  try {
    const dir = dirJson as DataGovStationsPayload;
    const spd = speedJson as DataGovStationsPayload;

    if (!dir.data?.readings?.length) return { error: 'No direction readings' };
    if (!spd.data?.readings?.length) return { error: 'No speed readings' };

    // Use the latest reading block (last element).
    const dirBlock = dir.data.readings[dir.data.readings.length - 1] as DataGovReadingBlock;
    const spdBlock = spd.data.readings[spd.data.readings.length - 1] as DataGovReadingBlock;

    if (!dirBlock.timestamp || !spdBlock.timestamp) return { error: 'Missing timestamp' };

    // Find station in direction readings.
    const dirEntry = dirBlock.data?.find((e) => e.stationId === stationId);
    if (!dirEntry) return { error: `Station ${stationId} not found in direction data` };

    // Find station in speed readings.
    const spdEntry = spdBlock.data?.find((e) => e.stationId === stationId);
    if (!spdEntry) return { error: `Station ${stationId} not found in speed data` };

    // Direction is already in degrees FROM; speed is in knots → m/s.
    const fromDeg = ((dirEntry.value % 360) + 360) % 360;
    const speedMs = spdEntry.value * 0.5144;

    return {
      fromDeg,
      speedMs,
      observedAt: dirBlock.timestamp,
      source: 'datagov',
      label: stationId,
    };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Failed to parse data.gov.sg response' };
  }
}

/** Parse an Open-Meteo forecast response into a WindReading. */
export function parseOpenMeteo(json: unknown): WindReading | { error: string } {
  try {
    const obj = json as OpenMeteoPayload;
    const cur = obj.current;
    if (!cur) return { error: 'No current data in response' };
    if (typeof cur.wind_speed_10m !== 'number') return { error: 'Missing wind_speed_10m' };
    if (typeof cur.wind_direction_10m !== 'number') return { error: 'Missing wind_direction_10m' };

    return {
      fromDeg: ((cur.wind_direction_10m % 360) + 360) % 360,
      speedMs: cur.wind_speed_10m,
      observedAt: cur.time ?? '',
      source: 'openmeteo',
      label: `${obj.latitude ?? '?'}, ${obj.longitude ?? '?'}`,
    };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Failed to parse Open-Meteo response' };
  }
}

/** Extract the station list from a data.gov.sg API response (either direction or speed). */
export function listDataGovStations(json: unknown): Array<{ id: string; name: string }> {
  try {
    const obj = json as DataGovStationsPayload;
    return obj.data?.stations?.map((s) => ({ id: s.id, name: s.name })) ?? [];
  } catch {
    return [];
  }
}

// ---- Fetchers ----

/**
 * Fetch wind data from data.gov.sg. Returns a reading or { error }.
 * `fetchFn` defaults to the global `fetch`; inject for testing.
 */
export async function fetchDataGov(
  stationId: string,
  fetchFn: typeof fetch = fetch,
): Promise<WindReading | { error: string }> {
  try {
    const [dirRes, spdRes] = await Promise.all([
      fetchFn('https://api-open.data.gov.sg/v2/real-time/api/wind-direction'),
      fetchFn('https://api-open.data.gov.sg/v2/real-time/api/wind-speed'),
    ]);

    if (!dirRes.ok) return { error: `Direction API ${dirRes.status}` };
    if (!spdRes.ok) return { error: `Speed API ${spdRes.status}` };

    const [dirJson, spdJson] = await Promise.all([dirRes.json(), spdRes.json()]);
    return parseDataGov(dirJson, spdJson, stationId);
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'fetchDataGov failed' };
  }
}

/**
 * Fetch wind data from Open-Meteo. Returns a reading or { error }.
 * `fetchFn` defaults to the global `fetch`; inject for testing.
 */
export async function fetchOpenMeteo(
  lat: number,
  lon: number,
  fetchFn: typeof fetch = fetch,
): Promise<WindReading | { error: string }> {
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=wind_speed_10m,wind_direction_10m&wind_speed_unit=ms`;
    const res = await fetchFn(url);
    if (!res.ok) return { error: `Open-Meteo ${res.status}` };
    const json = await res.json();
    return parseOpenMeteo(json);
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'fetchOpenMeteo failed' };
  }
}

// ---- Facade factor + clamp ----

/**
 * Apply the facade scale factor to a reading's speed, then clamp at 5 m/s.
 * Returns the adjusted reading; when clamping occurs, `clampedFrom` holds the pre-clamp value.
 */
export function applyFacadeFactor(
  r: { fromDeg: number; speedMs: number },
  factor: number,
): { fromDeg: number; speedMs: number; clampedFrom?: number } {
  const adjusted = r.speedMs * factor;
  if (adjusted > 5) {
    return { fromDeg: r.fromDeg, speedMs: 5, clampedFrom: adjusted };
  }
  return { fromDeg: r.fromDeg, speedMs: adjusted };
}
