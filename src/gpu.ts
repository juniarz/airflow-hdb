/** WebGPU capability checks and the resolution choice. Pure, so it unit-tests in Node. */
import { PERF_RESOLUTIONS, type Resolution3d } from './config';

export type GpuCheck = { ok: true } | { ok: false; reason: string };

/**
 * Why WebGPU is missing, as a message for the user. Browsers hide `navigator.gpu` outside secure
 * contexts (https or localhost), so that case gets its own advice.
 */
export function gpuUnavailableReason({ secure, hasGpu }: { secure: boolean; hasGpu: boolean }): string {
  if (!secure) {
    return (
      'This page was opened from an insecure address, so the browser has turned WebGPU off. Fixes: ' +
      '(1) open it via http://localhost on the same machine; ' +
      '(2) run "npm run dev:lan" and open the https address it prints, accepting the one-time certificate warning; ' +
      '(3) in Chromium browsers, add this address under chrome://flags/#unsafely-treat-insecure-origin-as-secure.'
    );
  }
  void hasGpu;
  return 'WebGPU is not available in this browser. Use a recent Chrome, Edge or Safari with WebGPU enabled (Firefox on macOS may need a recent version), on a computer with a supported GPU.';
}

/** Bytes of the largest solver buffer: 19 populations x f32 per cell. */
export const populationBytes = (cells: number): number => 19 * 4 * cells;

const mb = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MB`;

/** Can `adapter` hold the solver's population buffer for a grid of `cells` cells? */
export function checkGpuSupport(adapter: GPUAdapter | null, cells: number): GpuCheck {
  if (!adapter) {
    return { ok: false, reason: gpuUnavailableReason({ secure: true, hasGpu: false }) };
  }
  const need = populationBytes(cells);
  const { maxStorageBufferBindingSize, maxBufferSize } = adapter.limits;
  if (maxStorageBufferBindingSize < need) {
    return {
      ok: false,
      reason: `This GPU's largest storage buffer binding (${mb(maxStorageBufferBindingSize)}) is smaller than the ${mb(need)} the simulation needs.`,
    };
  }
  if (maxBufferSize < need) {
    return {
      ok: false,
      reason: `This GPU's maximum buffer size (${mb(maxBufferSize)}) is smaller than the ${mb(need)} the simulation needs.`,
    };
  }
  return { ok: true };
}

/**
 * Grid spacing: `override` (0.1 or 0.125) wins; otherwise 10 cm if the benchmark reached real time
 * (simulated seconds per wall second >= 1), else 12.5 cm.
 */
export function chooseDx(measuredRealTime: number, override?: number): 0.1 | 0.125 {
  if (override === 0.1 || override === 0.125) return override;
  return measuredRealTime < 1 ? 0.125 : 0.1;
}

/** `?dx=` from a URL query string, one of the resolution options (0.1, 0.125, 0.15, 0.2); anything else is ignored. */
export function parseDxOverride(search: string): Resolution3d | undefined {
  const v = Number(new URLSearchParams(search).get('dx'));
  return (PERF_RESOLUTIONS as readonly number[]).includes(v) ? (v as Resolution3d) : undefined;
}
