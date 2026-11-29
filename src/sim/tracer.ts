/// <reference types="vite/client" />
import { CellType, idx, type Grid } from '../plan/voxelize';
import { rectCells, type FanGpu } from './fans';
import type { Units } from './units';
import tracerSource from './tracer.wgsl?raw';

/** Molecular-plus-a-bit diffusivity of the cool-air dye (m²/s); small next to the jet's mixing. */
export const COOL_D = 0.02;
/** Substeps per LBM step: |u| <= 0.15 lattice (the fan cap) moves at most 1 cell per substep. */
const SUBSTEPS_PER_STEP = 0.15;
const WG = 64;
const MAX_GROUPS = 65535;
const PARAMS_BYTES = 48;

/** Tracer substeps for a batch of `steps` LBM steps: ceil(0.15 · steps) (0 for no steps). */
export function tracerSubsteps(steps: number): number {
  return steps > 0 ? Math.max(1, Math.ceil(steps * SUBSTEPS_PER_STEP)) : 0;
}

/** Explicit diffusion number for a substep of `h` LBM steps: D·dt·h / dx², clamped to 1/6 for stability. */
export function diffusionCoef(units: Units, h: number): number {
  return Math.min(1 / 6, (COOL_D * units.dt * h) / (units.dx * units.dx));
}

/**
 * Tracer source cells: the FLUID cells of every running aircon outlet (rectangular actuators with
 * force > 0), using the LBM kernel's rectangle test (rectCells). Sorted, without duplicates.
 */
export function sourceCells(fans: readonly FanGpu[], g: Grid): Uint32Array {
  const set = new Set<number>();
  for (const f of fans) {
    if (!((f.halfWidth ?? 0) > 0) || !(f.force > 0)) continue;
    for (const [i, j, k] of rectCells(f)) {
      if (i < 0 || j < 0 || k < 0 || i >= g.nx || j >= g.ny || k >= g.nz) continue;
      const c = idx(g, i, j, k);
      if (g.cellType[c] === CellType.FLUID) set.add(c);
    }
  }
  return Uint32Array.from([...set].sort((a, b) => a - b));
}

/** The solver buffers the tracer reads: LbmSolver, or LbmSolver2D on a one-layer grid. */
export interface TracerFlow {
  readonly fieldBuffer: GPUBuffer;
  readonly typesBuffer: GPUBuffer;
  readonly spongeBuffer: GPUBuffer;
}

/**
 * Cool-air tracer: a passive scalar c in [0, 1] per cell, carried by the solver's velocity field.
 * Each substep (h LBM steps) is a semi-Lagrangian backtrace with trilinear sampling (SOLID corners read
 * as the cell's own value), an explicit 6-neighbour diffusion step, then sinks (SOLID, INLET, OUTLET,
 * SLIP -> 0; FLUID relaxed by c·(1 − σ) with the solver's sponge σ), clamping, and the sources (aircon
 * outlet cells -> 1). c lives in `c0`; `c1` is scratch. Not buoyant: cool air does not sink.
 * Runs unchanged on a 2D grid (nz = 1) with an LbmSolver2D; there the sources are set with
 * setSourceCells (airconSourceCells2d), since 2D aircons are segments, not rectangles.
 */
export class Tracer {
  private readonly device: GPUDevice;
  private readonly grid: Grid;
  private readonly solver: TracerFlow;
  private readonly units: Units;
  private readonly n: number;
  private readonly c0: GPUBuffer;
  private readonly c1: GPUBuffer;
  private readonly params: GPUBuffer;
  private readonly pbuf = new ArrayBuffer(PARAMS_BYTES);
  private src: GPUBuffer;
  private nSrc = 0;
  private readonly layout: GPUBindGroupLayout;
  private readonly advectPipeline: GPUComputePipeline;
  private readonly diffusePipeline: GPUComputePipeline;
  private readonly sourcePipeline: GPUComputePipeline;
  private readonly groups = new Map<GPUBuffer, GPUBindGroup>(); // one per solver field buffer (parity)
  private readonly dispatch: [number, number];
  /** Whether c may be non-zero somewhere (a source has run since the last reset). */
  private dyed = false;

  private constructor(device: GPUDevice, grid: Grid, solver: TracerFlow, units: Units, module: GPUShaderModule) {
    this.device = device;
    this.grid = grid;
    this.solver = solver;
    this.units = units;
    const n = (this.n = grid.nx * grid.ny * grid.nz);
    const S = GPUBufferUsage.STORAGE, D = GPUBufferUsage.COPY_DST, R = GPUBufferUsage.COPY_SRC;
    this.c0 = device.createBuffer({ label: 'tracer c0', size: n * 4, usage: S | D | R });
    this.c1 = device.createBuffer({ label: 'tracer c1', size: n * 4, usage: S | D | R });
    this.src = device.createBuffer({ label: 'tracer sources', size: 4, usage: S | D });
    this.params = device.createBuffer({ label: 'tracer params', size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | D });

    const groups = Math.ceil(n / WG);
    const gx = Math.min(groups, MAX_GROUPS);
    this.dispatch = [gx, Math.ceil(groups / gx)];
    const u = new Uint32Array(this.pbuf);
    u[0] = grid.nx; u[1] = grid.ny; u[2] = grid.nz; u[3] = n;
    u[4] = gx * WG;

    const C = GPUShaderStage.COMPUTE;
    this.layout = device.createBindGroupLayout({
      label: 'tracer layout',
      entries: [
        { binding: 0, visibility: C, buffer: { type: 'uniform' } },
        { binding: 1, visibility: C, buffer: { type: 'storage' } },
        { binding: 2, visibility: C, buffer: { type: 'storage' } },
        { binding: 3, visibility: C, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: C, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: C, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: C, buffer: { type: 'read-only-storage' } },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    const pipe = (entryPoint: string) => device.createComputePipeline({ label: `tracer ${entryPoint}`, layout, compute: { module, entryPoint } });
    this.advectPipeline = pipe('advectMain');
    this.diffusePipeline = pipe('diffuseMain');
    this.sourcePipeline = pipe('sourceMain');
    this.reset();
  }

  static async create(device: GPUDevice, grid: Grid, solver: TracerFlow, units: Units): Promise<Tracer> {
    const module = device.createShaderModule({ label: 'tracer', code: tracerSource });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length) throw new Error('tracer.wgsl: ' + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
    device.pushErrorScope('validation');
    const t = new Tracer(device, grid, solver, units, module);
    const err = await device.popErrorScope();
    if (err) throw new Error('Tracer setup: ' + err.message);
    return t;
  }

  /** Number of source cells (FLUID cells of running aircon outlets). */
  get sourceCount(): number {
    return this.nSrc;
  }

  /** Whether advance() does any work: some aircon is running, or c may still be non-zero. */
  get active(): boolean {
    return this.nSrc > 0 || this.dyed;
  }

  /** Replaces the sources with the running aircon outlets among `fans` (other kinds are ignored). */
  setSources(fans: readonly FanGpu[]): void {
    this.setSourceCells(sourceCells(fans, this.grid));
  }

  /** Replaces the sources with these cell indices (sorted, FLUID; e.g. airconSourceCells2d in 2D). */
  setSourceCells(cells: Uint32Array): void {
    this.src.destroy();
    this.src = this.device.createBuffer({ label: 'tracer sources', size: Math.max(4, cells.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    if (cells.length) this.device.queue.writeBuffer(this.src, 0, cells);
    this.nSrc = cells.length;
    this.groups.clear();
  }

  /**
   * Advances c by `steps` LBM steps through the solver's latest field (call right after solver.step(steps)).
   * Split into tracerSubsteps(steps) substeps. Does nothing while inactive.
   */
  advance(steps: number): void {
    const subs = tracerSubsteps(steps);
    if (subs === 0 || !this.active) return;
    if (this.nSrc > 0) this.dyed = true;
    const h = steps / subs;
    const u = new Uint32Array(this.pbuf), f = new Float32Array(this.pbuf);
    u[5] = this.nSrc;
    f[8] = h;
    f[9] = diffusionCoef(this.units, h);
    this.device.queue.writeBuffer(this.params, 0, this.pbuf);
    const bg = this.bindGroup();
    const enc = this.device.createCommandEncoder({ label: 'tracer' });
    const pass = enc.beginComputePass({ label: 'tracer' });
    pass.setBindGroup(0, bg);
    for (let s = 0; s < subs; s++) {
      pass.setPipeline(this.advectPipeline);
      pass.dispatchWorkgroups(this.dispatch[0], this.dispatch[1]);
      pass.setPipeline(this.diffusePipeline);
      pass.dispatchWorkgroups(this.dispatch[0], this.dispatch[1]);
      if (this.nSrc > 0) {
        pass.setPipeline(this.sourcePipeline);
        pass.dispatchWorkgroups(Math.ceil(this.nSrc / WG));
      }
    }
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }

  private bindGroup(): GPUBindGroup {
    const field = this.solver.fieldBuffer;
    const cached = this.groups.get(field);
    if (cached) return cached;
    const bg = this.device.createBindGroup({
      label: 'tracer',
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: this.params } },
        { binding: 1, resource: { buffer: this.c0 } },
        { binding: 2, resource: { buffer: this.c1 } },
        { binding: 3, resource: { buffer: field } },
        { binding: 4, resource: { buffer: this.solver.typesBuffer } },
        { binding: 5, resource: { buffer: this.solver.spongeBuffer } },
        { binding: 6, resource: { buffer: this.src } },
      ],
    });
    this.groups.set(field, bg);
    return bg;
  }

  /** Row k of c (nx·ny floats). */
  readSlice(k: number): Promise<Float32Array> {
    const { nx, ny, nz } = this.grid;
    if (k < 0 || k >= nz) throw new RangeError(`tracer slice ${k} outside 0..${nz - 1}`);
    const bytes = nx * ny * 4;
    return this.readRange(k * bytes, bytes);
  }

  /** All of c (debug and tests). */
  read(): Promise<Float32Array> {
    return this.readRange(0, this.n * 4);
  }

  /** c = 0 everywhere; the tracer goes inactive until a source runs. */
  reset(): void {
    const enc = this.device.createCommandEncoder({ label: 'tracer reset' });
    enc.clearBuffer(this.c0);
    enc.clearBuffer(this.c1);
    this.device.queue.submit([enc.finish()]);
    this.dyed = false;
  }

  /** Frees the tracer's GPU buffers (the solver's are not touched). Call only when no work using them is in flight. */
  destroy(): void {
    for (const b of [this.c0, this.c1, this.src, this.params]) b.destroy();
    this.groups.clear();
  }

  private async readRange(offset: number, size: number): Promise<Float32Array> {
    const d = this.device;
    const staging = d.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = d.createCommandEncoder({ label: 'tracer readback' });
    enc.copyBufferToBuffer(this.c0, offset, staging, 0, size);
    d.queue.submit([enc.finish()]);
    try {
      await staging.mapAsync(GPUMapMode.READ);
      return new Float32Array(staging.getMappedRange().slice(0));
    } finally {
      staging.destroy();
    }
  }
}
