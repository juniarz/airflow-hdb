import { describe, expect, test } from 'vitest';
import {
  parseDataGov,
  parseOpenMeteo,
  listDataGovStations,
  fetchDataGov,
  fetchOpenMeteo,
  applyFacadeFactor,
} from '../../src/wind/liveWind';

// ---- Fixtures (inlined to avoid module import of JSON in tests) ----

const DIR_JSON = {
  code: 0,
  data: {
    stations: [
      { id: 'S108', deviceId: 'S108', name: 'Marina Barrage', location: { latitude: 1.2799, longitude: 103.8703 } },
      { id: 'S109', deviceId: 'S109', name: 'Ang Mo Kio Avenue 5', location: { latitude: 1.3793, longitude: 103.85 } },
    ],
    readings: [
      {
        timestamp: '2026-11-29T18:29:00+08:00',
        data: [
          { stationId: 'S108', value: 87 },
          { stationId: 'S109', value: 115 },
        ],
      },
    ],
  },
};

const SPEED_JSON = {
  code: 0,
  data: {
    stations: [
      { id: 'S108', deviceId: 'S108', name: 'Marina Barrage', location: { latitude: 1.2799, longitude: 103.8703 } },
      { id: 'S109', deviceId: 'S109', name: 'Ang Mo Kio Avenue 5', location: { latitude: 1.3793, longitude: 103.85 } },
    ],
    readings: [
      {
        timestamp: '2026-11-29T18:29:00+08:00',
        data: [
          { stationId: 'S108', value: 1.9 },
          { stationId: 'S109', value: 2.5 },
        ],
      },
    ],
  },
};

const OPEN_METEO_JSON = {
  latitude: 1.3521,
  longitude: 103.8198,
  generationtime_ms: 0.268,
  utc_offset_seconds: 0,
  timezone: 'GMT',
  timezone_abbreviation: 'GMT',
  elevation: 46.0,
  current_units: { time: 'iso8601', interval: 'seconds', wind_speed_10m: 'm/s', wind_direction_10m: 'degrees' },
  current: { time: '2026-11-29T10:30', interval: 900, wind_speed_10m: 3.2, wind_direction_10m: 225 },
};

// ---- parseDataGov ----

describe('parseDataGov', () => {
  test('knots are converted to m/s (× 0.5144)', () => {
    const result = parseDataGov(DIR_JSON, SPEED_JSON, 'S108');
    expect(result).not.toHaveProperty('error');
    if ('error' in result) throw new Error('expected reading');
    // 87 knots × 0.5144 = 44.7528 m/s (extreme but tests the conversion)
    expect(result.fromDeg).toBe(87);
    expect(result.speedMs).toBeCloseTo(1.9 * 0.5144, 6);
  });

  test('missing station returns error', () => {
    const result = parseDataGov(DIR_JSON, SPEED_JSON, 'ZZZZ');
    expect(result).toHaveProperty('error');
    if (!('error' in result)) throw new Error('expected error');
    expect(typeof result.error).toBe('string');
  });

  test('malformed direction JSON returns error', () => {
    const result = parseDataGov('not json' as unknown as Record<string, unknown>, SPEED_JSON, 'S108');
    expect(result).toHaveProperty('error');
  });

  test('malformed speed JSON returns error', () => {
    const result = parseDataGov(DIR_JSON, 'bad' as unknown as Record<string, unknown>, 'S108');
    expect(result).toHaveProperty('error');
  });

  test('missing readings key returns error', () => {
    const bad = { code: 0, data: {} };
    const result = parseDataGov(bad as Record<string, unknown>, SPEED_JSON, 'S108');
    expect(result).toHaveProperty('error');
  });

  test('missing speed readings key returns error', () => {
    const bad = { code: 0, data: {} };
    const result = parseDataGov(DIR_JSON, bad as Record<string, unknown>, 'S108');
    expect(result).toHaveProperty('error');
  });

  test('uses the latest reading (last element in readings array)', () => {
    const multiReadingDir = {
      code: 0,
      data: { stations: [], readings: [
        { timestamp: '2026-11-29T18:00:00+08:00', data: [{ stationId: 'S108', value: 10 }] },
        { timestamp: '2026-11-29T18:29:00+08:00', data: [{ stationId: 'S108', value: 45 }] },
      ]},
    };
    const multiReadingSpeed = {
      code: 0,
      data: { stations: [], readings: [
        { timestamp: '2026-11-29T18:00:00+08:00', data: [{ stationId: 'S108', value: 1 }] },
        { timestamp: '2026-11-29T18:29:00+08:00', data: [{ stationId: 'S108', value: 5 }] },
      ]},
    };
    const result = parseDataGov(multiReadingDir, multiReadingSpeed, 'S108');
    expect(result).not.toHaveProperty('error');
    if ('error' in result) throw new Error('expected reading');
    expect(result.fromDeg).toBe(45);
  });
});

// ---- parseOpenMeteo ----

describe('parseOpenMeteo', () => {
  test('parses wind speed and direction from current', () => {
    const result = parseOpenMeteo(OPEN_METEO_JSON);
    expect(result).not.toHaveProperty('error');
    if ('error' in result) throw new Error('expected reading');
    expect(result.fromDeg).toBe(225);
    expect(result.speedMs).toBe(3.2);
  });

  test('missing current returns error', () => {
    const bad = { current: null };
    const result = parseOpenMeteo(bad as Record<string, unknown>);
    expect(result).toHaveProperty('error');
  });

  test('missing wind_speed_10m returns error', () => {
    const bad = { current: { time: '2026-01-01T00:00', interval: 900, wind_direction_10m: 90 } };
    const result = parseOpenMeteo(bad as Record<string, unknown>);
    expect(result).toHaveProperty('error');
  });

  test('missing wind_direction_10m returns error', () => {
    const bad = { current: { time: '2026-01-01T00:00', interval: 900, wind_speed_10m: 5 } };
    const result = parseOpenMeteo(bad as Record<string, unknown>);
    expect(result).toHaveProperty('error');
  });

  test('malformed JSON returns error', () => {
    const result = parseOpenMeteo('not json' as unknown as Record<string, unknown>);
    expect(result).toHaveProperty('error');
  });
});

// ---- listDataGovStations ----

describe('listDataGovStations', () => {
  test('extracts id and name from stations array', () => {
    const result = listDataGovStations(DIR_JSON);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ id: 'S108', name: 'Marina Barrage' });
    expect(result[1]).toEqual({ id: 'S109', name: 'Ang Mo Kio Avenue 5' });
  });

  test('empty stations returns empty array', () => {
    const result = listDataGovStations({ code: 0, data: { readings: [] } } as Record<string, unknown>);
    expect(result).toEqual([]);
  });

  test('missing data key returns empty array', () => {
    const result = listDataGovStations({ code: 0 } as Record<string, unknown>);
    expect(result).toEqual([]);
  });
});

// ---- applyFacadeFactor ----

describe('applyFacadeFactor', () => {
  test('applies factor then clamps at 5 m/s', () => {
    const reading: Parameters<typeof applyFacadeFactor>[0] = { fromDeg: 180, speedMs: 10 };
    const result = applyFacadeFactor(reading, 0.6);
    expect(result.fromDeg).toBe(180);
    // 10 × 0.6 = 6 > 5, so clamped to 5
    expect(result.speedMs).toBe(5);
    expect(result.clampedFrom).toBeCloseTo(6, 6); // pre-clamp adjusted value
  });

  test('no clamp when factor keeps speed under 5', () => {
    const reading: Parameters<typeof applyFacadeFactor>[0] = { fromDeg: 90, speedMs: 2 };
    const result = applyFacadeFactor(reading, 0.6);
    expect(result.fromDeg).toBe(90);
    expect(result.speedMs).toBeCloseTo(1.2, 6);
    expect(result.clampedFrom).toBeUndefined();
  });

  test('direction is preserved', () => {
    const reading: Parameters<typeof applyFacadeFactor>[0] = { fromDeg: 315, speedMs: 1 };
    const result = applyFacadeFactor(reading, 0.5);
    expect(result.fromDeg).toBe(315);
  });

  test('factor of 1 does not change speed', () => {
    const reading: Parameters<typeof applyFacadeFactor>[0] = { fromDeg: 45, speedMs: 3 };
    const result = applyFacadeFactor(reading, 1.0);
    expect(result.speedMs).toBe(3);
    expect(result.clampedFrom).toBeUndefined();
  });
});

// ---- fetchDataGov ----

describe('fetchDataGov', async () => {
  test('returns reading on success with injected fetchFn', async () => {
    const dirResp = JSON.stringify(DIR_JSON);
    const speedResp = JSON.stringify(SPEED_JSON);
    let callCount = 0;
    const mockFetch = async (url: string | URL) => {
      callCount++;
      const u = String(url);
      return {
        ok: true,
        json: async () => (u.includes('wind-direction') ? DIR_JSON : SPEED_JSON),
      } as Response;
    };
    const result = await fetchDataGov('S108', mockFetch as unknown as typeof fetch);
    expect(result).not.toHaveProperty('error');
  });

  test('returns error on non-200 response', async () => {
    const mockFetch = async (): Promise<Response> => ({ ok: false, status: 500 } as Response);
    const result = await fetchDataGov('S108', mockFetch as unknown as typeof fetch);
    expect(result).toHaveProperty('error');
  });

  test('returns error on rejected fetch', async () => {
    const mockFetch = async (): Promise<Response> => { throw new Error('network'); };
    const result = await fetchDataGov('S108', mockFetch as unknown as typeof fetch);
    expect(result).toHaveProperty('error');
  });

  test('returns error on malformed JSON from API', async () => {
    const mockFetch = async (): Promise<Response> => ({
      ok: true,
      json: async () => ({ not: 'valid' }),
    } as Response);
    const result = await fetchDataGov('S108', mockFetch as unknown as typeof fetch);
    expect(result).toHaveProperty('error');
  });
});

// ---- fetchOpenMeteo ----

describe('fetchOpenMeteo', async () => {
  test('returns reading on success with injected fetchFn', async () => {
    const mockFetch = async (): Promise<Response> => ({
      ok: true,
      json: async () => OPEN_METEO_JSON,
    } as Response);
    const result = await fetchOpenMeteo(1.3521, 103.8198, mockFetch as unknown as typeof fetch);
    expect(result).not.toHaveProperty('error');
    if ('error' in result) throw new Error('expected reading');
    expect(result.fromDeg).toBe(225);
    expect(result.speedMs).toBe(3.2);
  });

  test('returns error on non-200 response', async () => {
    const mockFetch = async (): Promise<Response> => ({ ok: false, status: 404 } as Response);
    const result = await fetchOpenMeteo(1.3521, 103.8198, mockFetch as unknown as typeof fetch);
    expect(result).toHaveProperty('error');
  });

  test('returns error on rejected fetch', async () => {
    const mockFetch = async (): Promise<Response> => { throw new Error('network'); };
    const result = await fetchOpenMeteo(1.3521, 103.8198, mockFetch as unknown as typeof fetch);
    expect(result).toHaveProperty('error');
  });
});
