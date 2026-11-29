import { describe, expect, test } from 'vitest';
import { checkGpuSupport, chooseDx, gpuUnavailableReason } from '../../src/gpu';
import { speedColor } from '../../src/render/slice';

const fakeAdapter = (maxStorageBufferBindingSize: number, maxBufferSize = maxStorageBufferBindingSize) =>
  ({ limits: { maxStorageBufferBindingSize, maxBufferSize } }) as unknown as GPUAdapter;

describe('checkGpuSupport', () => {
  test('checkGpuSupport(null) -> ok false, reason mentions WebGPU', () => {
    const r = checkGpuSupport(null, 1000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/WebGPU/);
  });

  test('checkGpuSupport rejects adapter whose maxStorageBufferBindingSize < 19*4*cells', () => {
    const cells = 1_000_000;
    const need = 19 * 4 * cells;
    const r = checkGpuSupport(fakeAdapter(need - 4, 4 * need), cells);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/storage buffer/i);
    expect(checkGpuSupport(fakeAdapter(need), cells)).toEqual({ ok: true });
  });

  test('checkGpuSupport rejects adapter whose maxBufferSize is too small', () => {
    const cells = 1_000_000;
    const need = 19 * 4 * cells;
    const r = checkGpuSupport(fakeAdapter(need, need - 4), cells);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/buffer size/i);
  });
});

test('chooseDx(0.8) = 0.125; chooseDx(1.3) = 0.1; chooseDx(0.5, 0.1) = 0.1', () => {
  expect(chooseDx(0.8)).toBe(0.125);
  expect(chooseDx(1.3)).toBe(0.1);
  expect(chooseDx(0.5, 0.1)).toBe(0.1);
  expect(chooseDx(1.3, 0.125)).toBe(0.125);
  expect(chooseDx(1)).toBe(0.1);
});

test('speedColor(0) is blue-dominant, speedColor(3) is red-dominant', () => {
  const [r0, g0, b0] = speedColor(0);
  expect(b0).toBeGreaterThan(r0);
  expect(b0).toBeGreaterThan(g0);
  const [r3, g3, b3] = speedColor(3);
  expect(r3).toBeGreaterThan(g3);
  expect(r3).toBeGreaterThan(b3);
  expect(speedColor(4)).toEqual(speedColor(6)); // saturates at 4 m/s
  expect(speedColor(2)).not.toEqual(speedColor(4));
  for (const v of [...speedColor(0.7), ...speedColor(1.4)]) {
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThanOrEqual(1);
  }
});

describe('gpuUnavailableReason', () => {
  test('insecure context -> explains the address and lists the fixes', () => {
    const r = gpuUnavailableReason({ secure: false, hasGpu: false });
    expect(r).toMatch(/insecure address/);
    expect(r).toMatch(/localhost/);
    expect(r).toMatch(/npm run dev:lan/);
    expect(r).toMatch(/unsafely-treat-insecure-origin-as-secure/);
  });
  test('secure context without navigator.gpu -> generic message with the Firefox note', () => {
    const r = gpuUnavailableReason({ secure: true, hasGpu: false });
    expect(r).toMatch(/WebGPU is not available/);
    expect(r).toMatch(/Firefox on macOS/);
    expect(r).not.toMatch(/insecure/);
  });
});
