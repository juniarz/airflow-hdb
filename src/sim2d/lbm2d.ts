/// <reference types="vite/client" />
import type { Grid } from '../plan/voxelize';
import type { Units } from '../sim/units';
import { wgslConstants2d } from './d2q9';
import { FANS2D_BYTES, packFans2d, type FanGpu2D } from './fans2d';
import lbmSource from './lbm2d.wgsl?raw';

export interface SolverParams2D {
  /** Use makeUnits2d (src/sim2d/units2d.ts). */
  units: Units;
  cs?: number; // Smagorinsky constant, default 0.16
  tau0?: number; // override units.tau0
  wrap?: boolean; // periodic indexing, tests only
  bodyForce?: [number, number]; // lattice units
  /** setWind ramps the inlet velocity linearly over this many simulated seconds (default 4); see LbmSolver. */
  windRampS?: number;
  /** Absorbing sponge next to the outer ring: depth in metres (default 1.5) and peak sigma (default 0.1). */
  spongeDepthM?: number;
  spongeSigma?: number;
  /**
   * Mach limiter, a safety net only: a FLUID cell faster than uLimit (lattice; default 0.2, i.e. 20 m/s
   * with makeUnits2d; 0 = off) relaxes toward feq(rho, u capped at uLimit) by limitSigma (default 0.5)
   * per step. With makeUnits2d (dx 0.05, margin 6, SW, all open) it never triggers in sw2d (2.5 m/s, max
   * 0.183); at 3 m/s it touches up to 67 outdoor wake cells (stable without it too); at 5 m/s it caps up
   * to 397 outdoor cells and is load-bearing: without it 5 m/s goes NaN at ~15 s.
   */
  uLimit?: number;
  limitSigma?: number;
}

/**
 * Per-cell sponge strength on a one-layer grid: sigma = sigmaMax * s^2, s in [0, 1] the normalised
 * depth into the sponge (as spongeSigma in lbm.ts). Zero everywhere for wrap grids.
 */
export function spongeSigma2d(grid: Grid, depthM: number, sigmaMax: number, wrap = false): Float32Array<ArrayBuffer> {
  const { nx, ny } = grid;
  const out = new Float32Array(nx * ny);
  const depth = depthM / grid.dx;
  if (wrap || depth <= 0 || sigmaMax <= 0) return out;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const d = Math.min(i, j, nx - 1 - i, ny - 1 - j);
      if (d >= depth) continue;
      const s = (depth - d) / depth;
      out[i + nx * j] = sigmaMax * s * s;
    }
  }
  return out;
}

type Vec2 = [number, number];

const WG = 64;
const MAX_GROUPS = 65535;
const PARAMS_BYTES = 64;
const WIND_OFFSET = 40;
const RAMP_CHUNK = 10; // steps per submit while the wind is ramping

/**
 * Top-down D2Q9 solver on a one-layer grid (rasterize2d). Same public API as LbmSolver, with 2D
 * wind and fans; the field is vec4 (ux, uy, 0, rho) per cell so 3D field readers decode it as is.
 */
export class LbmSolver2D {
  readonly grid: Grid;
  private readonly device: GPUDevice;
  private readonly n: number;
  private readonly F: GPUBuffer;
  private readonly types: GPUBuffer;
  private readonly sponge: GPUBuffer;
  private readonly fans: GPUBuffer;
  private readonly fields: [GPUBuffer, GPUBuffer];
  private readonly params: [GPUBuffer, GPUBuffer];
  private readonly stepPipeline: GPUComputePipeline;
  private readonly stepGroups: [GPUBindGroup, GPUBindGroup];
  private readonly gatherPipeline: GPUComputePipeline;
  private readonly reinitRhoPipeline: GPUComputePipeline;
  private readonly reinitApplyPipeline: GPUComputePipeline;
  private readonly reinitLinksPipeline: GPUComputePipeline;
  private readonly packedTypes: Uint32Array<ArrayBuffer>;
  private readonly dispatch: [number, number];
  private readonly restField: Float32Array<ArrayBuffer>;
  private time = 0;
  private readonly rampSteps: number;
  private windFrom: Vec2 = [0, 0];
  private windTo: Vec2 = [0, 0];
  private rampStart = 0;
  private windOnGpu: Vec2 = [0, 0];

  private constructor(device: GPUDevice, grid: Grid, params: SolverParams2D, module: GPUShaderModule) {
    if (grid.nz !== 1) throw new RangeError(`LbmSolver2D: grid has nz = ${grid.nz}, expected 1 (use rasterize2d)`);
    this.device = device;
    this.grid = grid;
    const n = (this.n = grid.nx * grid.ny);
    const S = GPUBufferUsage.STORAGE, D = GPUBufferUsage.COPY_DST, R = GPUBufferUsage.COPY_SRC;

    this.rampSteps = Math.max(0, Math.round((params.windRampS ?? 4) * params.units.stepsPerSecond));
    this.F = device.createBuffer({ label: 'lbm2d F', size: 9 * n * 4, usage: S | D | R });
    const packed = (this.packedTypes = new Uint32Array(Math.ceil(n / 4)));
    new Uint8Array(packed.buffer).set(grid.cellType);
    this.types = device.createBuffer({ label: 'lbm2d types', size: packed.byteLength, usage: S | D });
    device.queue.writeBuffer(this.types, 0, packed);
    const sigma = spongeSigma2d(grid, params.spongeDepthM ?? 1.5, params.spongeSigma ?? 0.1, params.wrap);
    this.sponge = device.createBuffer({ label: 'lbm2d sponge', size: sigma.byteLength, usage: S | D });
    device.queue.writeBuffer(this.sponge, 0, sigma);
    this.fans = device.createBuffer({ label: 'lbm2d fans', size: FANS2D_BYTES, usage: GPUBufferUsage.UNIFORM | D });
    this.fields = [0, 1].map((p) =>
      device.createBuffer({ label: `lbm2d field ${p}`, size: n * 16, usage: S | D | R }),
    ) as [GPUBuffer, GPUBuffer];

    this.restField = new Float32Array(n * 4);
    for (let c = 0; c < n; c++) this.restField[4 * c + 3] = 1;

    const groups = Math.ceil(n / WG);
    const gx = Math.min(groups, MAX_GROUPS);
    this.dispatch = [gx, Math.ceil(groups / gx)];

    const force = params.bodyForce ?? [0, 0];
    this.params = [0, 1].map((parity) => {
      const buf = new ArrayBuffer(PARAMS_BYTES);
      const u = new Uint32Array(buf), f = new Float32Array(buf);
      u[0] = grid.nx; u[1] = grid.ny; u[2] = n; u[3] = parity;
      u[4] = params.wrap ? 1 : 0;
      f[5] = params.tau0 ?? params.units.tau0;
      f[6] = params.cs ?? 0.16;
      u[7] = gx * WG;
      f[8] = force[0]; f[9] = force[1];
      // f[10..11] = wind (set by setWind)
      f[12] = params.uLimit ?? 0.2;
      f[13] = params.limitSigma ?? 0.5;
      const gpu = device.createBuffer({ label: `lbm2d params ${parity}`, size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | D });
      device.queue.writeBuffer(gpu, 0, buf);
      return gpu;
    }) as [GPUBuffer, GPUBuffer];

    const stepLayout = device.createBindGroupLayout({
      label: 'lbm2d step layout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      ],
    });
    this.stepPipeline = device.createComputePipeline({
      label: 'lbm2d step',
      layout: device.createPipelineLayout({ bindGroupLayouts: [stepLayout] }),
      compute: { module, entryPoint: 'stepMain' },
    });
    // Step at parity p reads fields[p] and writes fields[1-p].
    this.stepGroups = [0, 1].map((p) =>
      device.createBindGroup({
        label: `lbm2d step ${p}`,
        layout: stepLayout,
        entries: [
          { binding: 0, resource: { buffer: this.params[p] } },
          { binding: 1, resource: { buffer: this.F } },
          { binding: 2, resource: { buffer: this.types } },
          { binding: 3, resource: { buffer: this.fields[p] } },
          { binding: 4, resource: { buffer: this.fields[1 - p] } },
          { binding: 7, resource: { buffer: this.sponge } },
          { binding: 9, resource: { buffer: this.fans } },
        ],
      }),
    ) as [GPUBindGroup, GPUBindGroup];

    const pipe = (label: string, entryPoint: string) =>
      device.createComputePipeline({ label, layout: 'auto', compute: { module, entryPoint } });
    this.gatherPipeline = pipe('lbm2d gather', 'gatherMain');
    this.reinitRhoPipeline = pipe('lbm2d reinit rho', 'reinitRhoMain');
    this.reinitApplyPipeline = pipe('lbm2d reinit apply', 'reinitApplyMain');
    this.reinitLinksPipeline = pipe('lbm2d reinit links', 'reinitLinksMain');

    this.reset();
  }

  static async create(device: GPUDevice, grid: Grid, params: SolverParams2D): Promise<LbmSolver2D> {
    const module = device.createShaderModule({ label: 'lbm2d', code: wgslConstants2d() + lbmSource });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length) {
      throw new Error('lbm2d.wgsl: ' + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
    }
    device.pushErrorScope('validation');
    const solver = new LbmSolver2D(device, grid, params, module);
    const err = await device.popErrorScope();
    if (err) throw new Error('LbmSolver2D setup: ' + err.message);
    return solver;
  }

  /** Field (ux, uy, 0, rho) of the latest step. */
  get fieldBuffer(): GPUBuffer {
    return this.fields[this.time % 2];
  }

  /** Cell types packed four per u32, kept current by setCellTypes (see LbmSolver.typesBuffer). */
  get typesBuffer(): GPUBuffer {
    return this.types;
  }

  /** Per-cell sponge sigma (f32, 0 outside the sponge). */
  get spongeBuffer(): GPUBuffer {
    return this.sponge;
  }

  get t(): number {
    return this.time;
  }

  step(n: number): void {
    while (n > 0) {
      const ramping = this.time < this.rampStart + this.rampSteps;
      const k = ramping ? Math.min(n, RAMP_CHUNK) : n;
      this.writeWind(ramping ? this.windAt(this.time + k / 2) : this.windTo);
      this.encodeSteps(k);
      n -= k;
    }
  }

  private windAt(t: number): Vec2 {
    const a = this.rampSteps > 0 ? Math.min(1, Math.max(0, (t - this.rampStart) / this.rampSteps)) : 1;
    const [f, g] = [this.windFrom, this.windTo];
    return [f[0] + a * (g[0] - f[0]), f[1] + a * (g[1] - f[1])];
  }

  private writeWind(w: Vec2): void {
    const o = this.windOnGpu;
    if (o[0] === w[0] && o[1] === w[1]) return;
    this.windOnGpu = [w[0], w[1]];
    const buf = new Float32Array(w);
    for (const p of this.params) this.device.queue.writeBuffer(p, WIND_OFFSET, buf);
  }

  private encodeSteps(n: number): void {
    const enc = this.device.createCommandEncoder({ label: 'lbm2d steps' });
    const pass = enc.beginComputePass({ label: 'lbm2d steps' });
    pass.setPipeline(this.stepPipeline);
    for (let s = 0; s < n; s++) {
      pass.setBindGroup(0, this.stepGroups[(this.time + s) % 2]);
      pass.dispatchWorkgroups(this.dispatch[0], this.dispatch[1]);
    }
    pass.end();
    this.device.queue.submit([enc.finish()]);
    this.time += n;
  }

  /** Replaces the active fans (cell units, see fanToGpu2d). At most 16; more throws. Persist across reset(). */
  setFans(fans: FanGpu2D[]): void {
    this.device.queue.writeBuffer(this.fans, 0, packFans2d(fans));
  }

  /**
   * Uniform INLET velocity (lattice units, plan x and y), reached linearly over `windRampS`.
   * Caller also runs assignWindBoundaries + setCellTypes. A 3-vector is accepted and its z ignored.
   */
  setWind(uLattice: [number, number] | [number, number, number]): void {
    this.windFrom = this.windAt(this.time);
    this.windTo = [uLattice[0], uLattice[1]];
    this.rampStart = this.time;
  }

  /** As LbmSolver.setCellTypes: sets types and reinitialises the cells whose type changed. */
  setCellTypes(indices: Uint32Array, types: Uint8Array): void {
    if (types.length !== indices.length) {
      throw new RangeError(`setCellTypes: ${indices.length} indices but ${types.length} types`);
    }
    const { cellType } = this.grid;
    const bytes = new Uint8Array(this.packedTypes.buffer);
    const changed: number[] = [];
    let lo = Infinity, hi = -1;
    for (let k = 0; k < indices.length; k++) {
      const c = indices[k];
      if (c >= this.n) throw new RangeError(`setCellTypes: cell ${c} outside 0..${this.n - 1}`);
      const t = types[k];
      cellType[c] = t;
      if (bytes[c] === t) continue;
      bytes[c] = t;
      changed.push(c);
      lo = Math.min(lo, c >> 2);
      hi = Math.max(hi, c >> 2);
    }
    const count = changed.length;
    if (count === 0) return;
    const d = this.device;
    const S = GPUBufferUsage.STORAGE, D = GPUBufferUsage.COPY_DST;
    // The rho pass must see the old types in `this.types`, so it is submitted before the upload.
    const newTypes = d.createBuffer({ label: 'lbm2d reinit new types', size: this.packedTypes.byteLength, usage: S | D });
    d.queue.writeBuffer(newTypes, 0, this.packedTypes);

    const p = this.time % 2; // the next step reads fields[p] as fieldPrev
    const idxBuf = d.createBuffer({ label: 'lbm2d reinit idx', size: count * 4, usage: S | D });
    d.queue.writeBuffer(idxBuf, 0, Uint32Array.from(changed));
    const rhoBuf = d.createBuffer({ label: 'lbm2d reinit rho', size: count * 4, usage: S });
    const group = (pipeline: GPUComputePipeline, entries: [number, GPUBuffer][]) =>
      d.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: entries.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
      });
    const rhoGroup = group(this.reinitRhoPipeline, [
      [0, this.params[p]], [2, this.types], [3, this.fields[p]], [5, idxBuf], [6, rhoBuf], [8, newTypes],
    ]);
    const applyGroup = group(this.reinitApplyPipeline, [
      [0, this.params[p]], [1, this.F], [3, this.fields[p]], [4, this.fields[1 - p]], [5, idxBuf], [6, rhoBuf], [8, newTypes],
    ]);
    const linksGroup = group(this.reinitLinksPipeline, [[0, this.params[p]], [1, this.F], [5, idxBuf], [6, rhoBuf]]);
    const groups = Math.ceil(count / WG);
    const rhoEnc = d.createCommandEncoder({ label: 'lbm2d reinit rho' });
    const rhoPass = rhoEnc.beginComputePass({ label: 'lbm2d reinit rho' });
    rhoPass.setPipeline(this.reinitRhoPipeline);
    rhoPass.setBindGroup(0, rhoGroup);
    rhoPass.dispatchWorkgroups(groups);
    rhoPass.end();
    d.queue.submit([rhoEnc.finish()]);
    d.queue.writeBuffer(this.types, lo * 4, this.packedTypes, lo, hi - lo + 1);

    const enc = d.createCommandEncoder({ label: 'lbm2d reinit' });
    const pass = enc.beginComputePass({ label: 'lbm2d reinit' });
    pass.setPipeline(this.reinitApplyPipeline);
    pass.setBindGroup(0, applyGroup);
    pass.dispatchWorkgroups(groups);
    pass.setPipeline(this.reinitLinksPipeline);
    pass.setBindGroup(0, linksGroup);
    pass.dispatchWorkgroups(groups);
    pass.end();
    d.queue.submit([enc.finish()]);
    idxBuf.destroy();
    rhoBuf.destroy();
    newTypes.destroy();
  }

  readField(): Promise<Float32Array> {
    return this.readRange(this.fieldBuffer, 0, this.n * 16);
  }

  /** As LbmSolver.readSlice: the one layer (k must be 0), nx·ny vec4 (ux, uy, 0, rho). */
  readSlice(k: number): Promise<Float32Array> {
    if (k !== 0) throw new RangeError(`slice ${k} outside 0..0 (2D grid)`);
    return this.readField();
  }

  async readCells(indices: Uint32Array): Promise<Float32Array> {
    if (indices.length === 0) return new Float32Array(0);
    const d = this.device;
    const idxBuf = d.createBuffer({ size: indices.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(idxBuf, 0, indices as Uint32Array<ArrayBuffer>);
    const outBuf = d.createBuffer({ size: indices.length * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const bg = d.createBindGroup({
      layout: this.gatherPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.fieldBuffer } },
        { binding: 1, resource: { buffer: idxBuf } },
        { binding: 2, resource: { buffer: outBuf } },
      ],
    });
    const enc = d.createCommandEncoder({ label: 'lbm2d gather' });
    const pass = enc.beginComputePass();
    pass.setPipeline(this.gatherPipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(indices.length / WG));
    pass.end();
    d.queue.submit([enc.finish()]);
    try {
      return await this.readRange(outBuf, 0, indices.length * 16);
    } finally {
      idxBuf.destroy();
      outBuf.destroy();
    }
  }

  /** Every cell to rest equilibrium (rho = 1, u = 0; SOLID fields too); t = 0; wind ramps from zero. */
  reset(): void {
    const enc = this.device.createCommandEncoder({ label: 'lbm2d reset' });
    enc.clearBuffer(this.F);
    this.device.queue.submit([enc.finish()]);
    for (const f of this.fields) this.device.queue.writeBuffer(f, 0, this.restField);
    this.time = 0;
    this.windFrom = [0, 0];
    this.rampStart = 0;
  }

  /** Frees the solver's GPU buffers; the solver must not be used afterwards. */
  destroy(): void {
    for (const b of [this.F, this.types, this.sponge, this.fans, ...this.fields, ...this.params]) b.destroy();
  }

  private async readRange(src: GPUBuffer, offset: number, size: number): Promise<Float32Array> {
    const d = this.device;
    const staging = d.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = d.createCommandEncoder({ label: 'lbm2d readback' });
    enc.copyBufferToBuffer(src, offset, staging, 0, size);
    d.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return out;
  }
}
