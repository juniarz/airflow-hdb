import { describe, expect, test } from 'vitest';
import raw from '../../src/plan/floorplan.json';
import { validateFloorplan } from '../../src/plan/schema';
import { voxelize } from '../../src/plan/voxelize';
import {
  DEFAULT_PERF, PERF_PRESETS, PERF_RESOLUTIONS, activePreset, dxLabel, type PerfSettings,
} from '../../src/config';
import { buildHash, decodePerf, defaultScenario, encodePerf, parseHash } from '../../src/ui/scenario';
import { parseDxOverride } from '../../src/gpu';

const plan = validateFloorplan(raw);

describe('PERF_PRESETS', () => {
  test('match the spec table', () => {
    expect(PERF_PRESETS.low).toEqual({ resolution: 0.2, margin: 3, particles: 5000, res2d: 0.05 });
    expect(PERF_PRESETS.medium).toEqual({ resolution: 0.125, margin: 6, particles: 20000, res2d: 0.05 });
    expect(PERF_PRESETS.high).toEqual({ resolution: 0.1, margin: 6, particles: 40000, res2d: 0.05 });
  });

  test('default is Auto at margin 6 with 20k particles, which is no preset (Custom)', () => {
    expect(DEFAULT_PERF).toEqual({ resolution: 'auto', margin: 6, particles: 20000, res2d: 0.05, mode: '3d', z2d: 1.1, smoke: 'off', smokeOpening: -1, coolOn: false, cam3d: '', cam2d: '' });
    expect(activePreset(DEFAULT_PERF)).toBeNull();
  });

  test('activePreset recognises each preset, and any single changed field is Custom', () => {
    for (const name of ['low', 'medium', 'high'] as const) {
      const p = PERF_PRESETS[name];
      expect(activePreset({ ...p })).toBe(name);
      expect(activePreset({ ...p, particles: p.particles + 1000 })).toBeNull();
      expect(activePreset({ ...p, margin: p.margin === 3 ? 6 : 3 })).toBeNull();
      expect(activePreset({ ...p, resolution: 'auto' })).toBeNull();
      expect(activePreset({ ...p, res2d: 0.1 })).toBeNull();
      // the mode and the 2D height are not part of a preset
      expect(activePreset({ ...DEFAULT_PERF, ...p, mode: '2d', z2d: 1.6 })).toBe(name);
    }
  });

  test('dxLabel has no float noise', () => {
    expect(PERF_RESOLUTIONS.map(dxLabel)).toEqual(['10 cm', '12.5 cm', '15 cm', '20 cm']);
  });
});

describe('encodePerf / decodePerf', () => {
  test('round trip of every preset and some custom settings', () => {
    const cases: PerfSettings[] = [
      ...Object.values(PERF_PRESETS).map((p) => ({ ...DEFAULT_PERF, ...p })), DEFAULT_PERF,
      { resolution: 0.15, margin: 3, particles: 0, res2d: 0.025, mode: '2d', z2d: 0.5, smoke: 'off', smokeOpening: -1, coolOn: false, cam3d: '', cam2d: '' },
      { resolution: 'auto', margin: 6, particles: 50000, res2d: 0.1, mode: '3d', z2d: 1.6, smoke: 'everywhere', smokeOpening: 0, coolOn: true, cam3d: '', cam2d: '' },
      { resolution: 0.2, margin: 3, particles: 5000, res2d: 0.05, mode: '2d', z2d: 1.1, smoke: 'opening', smokeOpening: 2, coolOn: false, cam3d: '', cam2d: '' },
    ];
    for (const s of cases) expect(decodePerf(encodePerf(s))).toEqual(s);
  });

  test('is compact and URL-hash safe', () => {
    const e = encodePerf({ ...DEFAULT_PERF, ...PERF_PRESETS.medium });
    expect(e.length).toBeLessThanOrEqual(28);
    expect(e).not.toMatch(/[&=#\s]/);
  });

  test('garbage never throws and gives the defaults', () => {
    for (const g of ['', 'zzz', '%%%', '....', 'a.b.c.d', 'NaN.NaN.NaN.NaN', '\u0000', 'x'.repeat(5000)]) {
      expect(() => decodePerf(g)).not.toThrow();
      expect(decodePerf(g)).toEqual(DEFAULT_PERF);
    }
    // @ts-expect-error: non-string input from a hand-edited hash
    expect(decodePerf(undefined)).toEqual(DEFAULT_PERF);
  });

  test('out-of-range values are snapped or clamped field by field', () => {
    // resolution in mm snaps to the nearest allowed; margin snaps to 3 or 6; particles (thousands) clamp to 0..50
    expect(decodePerf('130.6.20.50').resolution).toBe(0.125);
    expect(decodePerf('900.6.20.50').resolution).toBe(0.2);
    expect(decodePerf('1.6.20.50').resolution).toBe(0.1);
    expect(decodePerf('100.10.20.50').margin).toBe(6);
    expect(decodePerf('100.0.20.50').margin).toBe(3);
    expect(decodePerf('100.6.999.50').particles).toBe(50000);
    expect(decodePerf('100.6.-5.50').particles).toBe(0);
    expect(decodePerf('100.6.7.5')).toEqual({ resolution: 0.1, margin: 6, particles: 7000, res2d: 0.025, mode: '3d', z2d: 1.1, smoke: 'off', smokeOpening: -1, coolOn: false, cam3d: '', cam2d: '' });
    expect(decodePerf('100.6.7.5.99.junk').particles).toBe(7000); // extra fields are ignored
    expect(decodePerf('100.6.20.5').res2d).toBe(0.025);
    expect(decodePerf('100.6.20.1000').res2d).toBe(0.1);
    // one bad field keeps the others
    expect(decodePerf('200.x.5.50')).toEqual({ resolution: 0.2, margin: 6, particles: 5000, res2d: 0.05, mode: '3d', z2d: 1.1, smoke: 'off', smokeOpening: -1, coolOn: false, cam3d: '', cam2d: '' });
  });

  test('mode and 2D height: `.2` / `.3` and the height in dm; old four-field URLs load in 3D at 1.1 m', () => {
    expect(encodePerf({ ...DEFAULT_PERF, mode: '2d', z2d: 1.6 })).toBe('a.6.20.50.2.16.0.0.-1..');
    expect(encodePerf(DEFAULT_PERF)).toBe('a.6.20.50.3.11.0.0.-1..');
    expect(decodePerf('a.6.20.50.2.5')).toMatchObject({ mode: '2d', z2d: 0.5 });
    expect(decodePerf('a.6.20.50')).toMatchObject({ mode: '3d', z2d: 1.1 });
    expect(decodePerf('200.3.5.50')).toMatchObject({ resolution: 0.2, margin: 3, mode: '3d', z2d: 1.1 });
    // the height snaps to 0.5 / 1.1 / 1.6; a bad mode keeps 3D, and keeps the other fields
    expect(decodePerf('a.6.20.50.2.12').z2d).toBe(1.1);
    expect(decodePerf('a.6.20.50.2.99').z2d).toBe(1.6);
    expect(decodePerf('a.6.20.50.2.0').z2d).toBe(0.5);
    expect(decodePerf('a.6.20.50.7.16')).toMatchObject({ mode: '3d', z2d: 1.6 });
    expect(decodePerf('a.6.20.50.x.16')).toMatchObject({ mode: '3d', z2d: 1.6, particles: 20000 });
    expect(decodePerf('a.6.20.50.2.')).toMatchObject({ mode: '2d', z2d: 1.1 });
  });
});

describe('hash p=', () => {
  test('parseHash reads p, and buildHash writes it after the scenario', () => {
    const s = defaultScenario(plan);
    const low = { ...DEFAULT_PERF, ...PERF_PRESETS.low, mode: '2d' as const };
    const h = buildHash(s, null, null, low);
    expect(h).toMatch(/^#s=[^&]+&p=/);
    expect(decodePerf(parseHash(h).p ?? '')).toEqual(low);
    expect(buildHash(s, null, null)).not.toContain('p=');
  });
});

test('?dx= accepts every resolution option', () => {
  expect(parseDxOverride('?dx=0.15')).toBe(0.15);
  expect(parseDxOverride('?dx=0.2')).toBe(0.2);
  expect(parseDxOverride('?dx=0.3')).toBeUndefined();
});

describe.each([[0.15, 3], [0.15, 6], [0.2, 3], [0.2, 6]])('grid at dx %s, margin %s', (dx, margin) => {
  test('builds with the expected size', () => {
    const g = voxelize(plan, dx, margin);
    expect(g.dx).toBe(dx);
    expect(g.margin).toBe(margin);
    expect(g.nz).toBe(Math.round(plan.ceiling / dx) + 2);
    expect(g.cellType.length).toBe(g.nx * g.ny * g.nz);
  });
});
