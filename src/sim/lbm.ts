/// <reference types="vite/client" />
import type { Grid } from '../plan/voxelize';
import { wgslConstants } from './d3q19';
import { MAX_FANS, type FanGpu } from './fans';
import type { Units } from './units';
import lbmSource from './lbm.wgsl?raw';

// TypeScript's DOM lib types the WebGPU interfaces but not these flag namespaces.
declare global {
  const GPUBufferUsage: {
    readonly MAP_READ: number; readonly MAP_WRITE: number; readonly COPY_SRC: number; readonly COPY_DST: number;
    readonly INDEX: number; readonly VERTEX: number; readonly UNIFORM: number; readonly STORAGE: number;
    readonly INDIRECT: number; readonly QUERY_RESOLVE: number;
  };
  const GPUShaderStage: { readonly VERTEX: number; readonly FRAGMENT: number; readonly COMPUTE: number };
  const GPUMapMode: { readonly READ: number; readonly WRITE: number };
}

export interface SolverParams {
  units: Units;
  cs?: number; // Smagorinsky constant, default 0.16
  tau0?: number; // override units.tau0
  wrap?: boolean; // periodic indexing, tests only
  bodyForce?: [number, number, number]; // lattice units
  /**
   * setWind changes the inlet velocity linearly over this many simulated seconds (default 4).
   * An instant change launches a pressure pulse of about u/c_s that the reflecting
   * equilibrium boundaries and near-inviscid air never damp, and it drives Mach-0.5+ jets.
   */
  windRampS?: number;
  /** Absorbing sponge next to the side faces: depth in metres (default 1.5) and peak sigma (default 0.1). */
  spongeDepthM?: number;
  spongeSigma?: number;
}

/**
 * Per-cell sponge strength: sigma = sigmaMax * s^2, where s in [0, 1] is the normalised depth
 * into the sponge (0 at its inner edge, 1 at the outer side face). Covers cells closer than
 * `depthM` to a side face (i or j), for k in 1..nz-2; the kernel applies it to FLUID cells only.
 * Zero everywhere for periodic (wrap) grids, which have no side faces.
 */
export function spongeSigma(grid: Grid, depthM: number, sigmaMax: number, wrap = false): Float32Array<ArrayBuffer> {
  const { nx, ny, nz } = grid;
  const out = new Float32Array(nx * ny * nz);
  const depth = depthM / grid.dx; // in cells
  if (wrap || depth <= 0 || sigmaMax <= 0) return out;
  const plane = nx * ny;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const d = Math.min(i, j, nx - 1 - i, ny - 1 - j); // cells from the outermost layer
      if (d >= depth) continue;
      const s = (depth - d) / depth;
      const sigma = sigmaMax * s * s;
      for (let k = 1; k <= nz - 2; k++) out[i + nx * j + plane * k] = sigma;
    }
  }
  return out;
}

type Vec3 = [number, number, number];

const WG = 64;
const MAX_GROUPS = 65535;
const PARAMS_BYTES = 64;
const WIND_OFFSET = 48;
const RAMP_CHUNK = 10; // steps per submit while the wind is ramping
/** Fan uniform (binding 9): count + 3 pad u32, then MAX_FANS x 2 vec4 (center.xyz, radius), (normal.xyz, force). */
const FANS_BYTES = 16 + MAX_FANS * 32;

export class LbmSolver {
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
  private windFrom: Vec3 = [0, 0, 0];
  private windTo: Vec3 = [0, 0, 0];
  private rampStart = 0;
  private windOnGpu: Vec3 = [0, 0, 0];

  private constructor(device: GPUDevice, grid: Grid, params: SolverParams, module: GPUShaderModule) {
    this.device = device;
    this.grid = grid;
    const n = (this.n = grid.nx * grid.ny * grid.nz);
    const S = GPUBufferUsage.STORAGE, D = GPUBufferUsage.COPY_DST, R = GPUBufferUsage.COPY_SRC;

    this.rampSteps = Math.max(0, Math.round((params.windRampS ?? 4) * params.units.stepsPerSecond));
    this.F = device.createBuffer({ label: 'lbm F', size: 19 * n * 4, usage: S | D | R });
    const packed = (this.packedTypes = new Uint32Array(Math.ceil(n / 4)));
    new Uint8Array(packed.buffer).set(grid.cellType);
    this.types = device.createBuffer({ label: 'lbm types', size: packed.byteLength, usage: S | D });
    device.queue.writeBuffer(this.types, 0, packed);
    const sigma = spongeSigma(grid, params.spongeDepthM ?? 1.5, params.spongeSigma ?? 0.1, params.wrap);
    this.sponge = device.createBuffer({ label: 'lbm sponge', size: sigma.byteLength, usage: S | D });
    device.queue.writeBuffer(this.sponge, 0, sigma);
    this.fans = device.createBuffer({ label: 'lbm fans', size: FANS_BYTES, usage: GPUBufferUsage.UNIFORM | D });
    this.fields = [0, 1].map((p) =>
      device.createBuffer({ label: `lbm field ${p}`, size: n * 16, usage: S | D | R }),
    ) as [GPUBuffer, GPUBuffer];

    this.restField = new Float32Array(n * 4);
    // rho = 1 in every cell, SOLID included, so a stale read of a SOLID cell's field is harmless.
    for (let c = 0; c < n; c++) this.restField[4 * c + 3] = 1;

    const groups = Math.ceil(n / WG);
    const gx = Math.min(groups, MAX_GROUPS);
    this.dispatch = [gx, Math.ceil(groups / gx)];

    const force = params.bodyForce ?? [0, 0, 0];
    this.params = [0, 1].map((parity) => {
      const buf = new ArrayBuffer(PARAMS_BYTES);
      const u = new Uint32Array(buf), f = new Float32Array(buf);
      u[0] = grid.nx; u[1] = grid.ny; u[2] = grid.nz; u[3] = n;
      u[4] = parity; u[5] = params.wrap ? 1 : 0;
      f[6] = params.tau0 ?? params.units.tau0;
      f[7] = params.cs ?? 0.16;
      f[8] = force[0]; f[9] = force[1]; f[10] = force[2];
      u[11] = gx * WG;
      // f[12..14] = wind (set by setWind), f[15] padding
      const gpu = device.createBuffer({ label: `lbm params ${parity}`, size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | D });
      device.queue.writeBuffer(gpu, 0, buf);
      return gpu;
    }) as [GPUBuffer, GPUBuffer];

    const stepLayout = device.createBindGroupLayout({
      label: 'lbm step layout',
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
      label: 'lbm step',
      layout: device.createPipelineLayout({ bindGroupLayouts: [stepLayout] }),
      compute: { module, entryPoint: 'stepMain' },
    });
    // Step at parity p reads fields[p] and writes fields[1-p].
    this.stepGroups = [0, 1].map((p) =>
      device.createBindGroup({
        label: `lbm step ${p}`,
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

    this.gatherPipeline = device.createComputePipeline({
      label: 'lbm gather',
      layout: 'auto',
      compute: { module, entryPoint: 'gatherMain' },
    });

    this.reinitRhoPipeline = device.createComputePipeline({
      label: 'lbm reinit rho',
      layout: 'auto',
      compute: { module, entryPoint: 'reinitRhoMain' },
    });
    this.reinitApplyPipeline = device.createComputePipeline({
      label: 'lbm reinit apply',
      layout: 'auto',
      compute: { module, entryPoint: 'reinitApplyMain' },
    });
    this.reinitLinksPipeline = device.createComputePipeline({
      label: 'lbm reinit links',
      layout: 'auto',
      compute: { module, entryPoint: 'reinitLinksMain' },
    });

    this.reset();
  }

  static async create(device: GPUDevice, grid: Grid, params: SolverParams): Promise<LbmSolver> {
    const module = device.createShaderModule({ label: 'lbm', code: wgslConstants() + lbmSource });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length) {
      throw new Error('lbm.wgsl: ' + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
    }
    device.pushErrorScope('validation');
    const solver = new LbmSolver(device, grid, params, module);
    const err = await device.popErrorScope();
    if (err) throw new Error('LbmSolver setup: ' + err.message);
    return solver;
  }

  /** Field (ux, uy, uz, rho) of the latest step. */
  get fieldBuffer(): GPUBuffer {
    return this.fields[this.time % 2];
  }

  /**
   * Cell types packed four per u32 (byte c%4 of word c/4 is cell c's CellType), kept current by
   * setCellTypes. Read-only for other passes (e.g. particle advection).
   */
  get typesBuffer(): GPUBuffer {
    return this.types;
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

  /** Inlet velocity in effect at step t of the current ramp. */
  private windAt(t: number): Vec3 {
    const a = this.rampSteps > 0 ? Math.min(1, Math.max(0, (t - this.rampStart) / this.rampSteps)) : 1;
    const [f, g] = [this.windFrom, this.windTo];
    return [f[0] + a * (g[0] - f[0]), f[1] + a * (g[1] - f[1]), f[2] + a * (g[2] - f[2])];
  }

  private writeWind(w: Vec3): void {
    const o = this.windOnGpu;
    if (o[0] === w[0] && o[1] === w[1] && o[2] === w[2]) return;
    this.windOnGpu = [w[0], w[1], w[2]];
    const buf = new Float32Array(w);
    for (const p of this.params) this.device.queue.writeBuffer(p, WIND_OFFSET, buf);
  }

  private encodeSteps(n: number): void {
    const enc = this.device.createCommandEncoder({ label: 'lbm steps' });
    const pass = enc.beginComputePass({ label: 'lbm steps' });
    pass.setPipeline(this.stepPipeline);
    for (let s = 0; s < n; s++) {
      pass.setBindGroup(0, this.stepGroups[(this.time + s) % 2]);
      pass.dispatchWorkgroups(this.dispatch[0], this.dispatch[1]);
    }
    pass.end();
    this.device.queue.submit([enc.finish()]);
    this.time += n;
  }

  /**
   * Replaces the active fans (cell units, see fanToGpu). At most MAX_FANS (16); more throws.
   * Fans persist across reset(). The kernel forces FLUID cells only.
   */
  setFans(fans: FanGpu[]): void {
    if (fans.length > MAX_FANS) throw new RangeError(`setFans: ${fans.length} fans, at most ${MAX_FANS}`);
    const buf = new ArrayBuffer(FANS_BYTES);
    new Uint32Array(buf, 0, 1)[0] = fans.length;
    const f = new Float32Array(buf, 16);
    fans.forEach((fan, k) => {
      const o = 8 * k;
      f.set([fan.center[0], fan.center[1], fan.center[2], fan.radius, fan.normal[0], fan.normal[1], fan.normal[2], fan.force], o);
    });
    this.device.queue.writeBuffer(this.fans, 0, buf);
  }

  /**
   * Uniform INLET velocity (lattice units), reached linearly over `windRampS` from the
   * current value. Caller also runs assignWindBoundaries + setCellTypes.
   */
  setWind(uLattice: [number, number, number]): void {
    this.windFrom = this.windAt(this.time);
    this.windTo = [uLattice[0], uLattice[1], uLattice[2]];
    this.rampStart = this.time;
  }

  /**
   * Sets the type of each cell in `indices` (CPU grid copy and GPU), then reinitialises the
   * cells whose type actually changed to rest equilibrium at the mean density of their FLUID
   * neighbours. The GPU-side copy decides what changed, since callers such as setOpening and
   * assignWindBoundaries have usually written grid.cellType already.
   */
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
    // The rho pass must see the old types in `this.types`, so it is submitted before the
    // upload; the new types go to a temporary buffer it reads alongside.
    const newTypes = d.createBuffer({ label: 'lbm reinit new types', size: this.packedTypes.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(newTypes, 0, this.packedTypes);

    const p = this.time % 2; // the next step reads fields[p] as fieldPrev
    const idxBuf = d.createBuffer({ label: 'lbm reinit idx', size: count * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(idxBuf, 0, Uint32Array.from(changed));
    const rhoBuf = d.createBuffer({ label: 'lbm reinit rho', size: count * 4, usage: GPUBufferUsage.STORAGE });
    const rhoGroup = d.createBindGroup({
      layout: this.reinitRhoPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.params[p] } },
        { binding: 2, resource: { buffer: this.types } },
        { binding: 3, resource: { buffer: this.fields[p] } },
        { binding: 5, resource: { buffer: idxBuf } },
        { binding: 6, resource: { buffer: rhoBuf } },
        { binding: 8, resource: { buffer: newTypes } },
      ],
    });
    const applyGroup = d.createBindGroup({
      layout: this.reinitApplyPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.params[p] } },
        { binding: 1, resource: { buffer: this.F } },
        { binding: 3, resource: { buffer: this.fields[p] } },
        { binding: 4, resource: { buffer: this.fields[1 - p] } },
        { binding: 5, resource: { buffer: idxBuf } },
        { binding: 6, resource: { buffer: rhoBuf } },
        { binding: 8, resource: { buffer: newTypes } },
      ],
    });
    const linksGroup = d.createBindGroup({
      layout: this.reinitLinksPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.params[p] } },
        { binding: 1, resource: { buffer: this.F } },
        { binding: 5, resource: { buffer: idxBuf } },
        { binding: 6, resource: { buffer: rhoBuf } },
      ],
    });
    const groups = Math.ceil(count / WG);
    const rhoEnc = d.createCommandEncoder({ label: 'lbm reinit rho' });
    const rhoPass = rhoEnc.beginComputePass({ label: 'lbm reinit rho' });
    rhoPass.setPipeline(this.reinitRhoPipeline);
    rhoPass.setBindGroup(0, rhoGroup);
    rhoPass.dispatchWorkgroups(groups);
    rhoPass.end();
    d.queue.submit([rhoEnc.finish()]);
    d.queue.writeBuffer(this.types, lo * 4, this.packedTypes, lo, hi - lo + 1);

    const enc = d.createCommandEncoder({ label: 'lbm reinit' });
    const pass = enc.beginComputePass({ label: 'lbm reinit' });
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

  readSlice(k: number): Promise<Float32Array> {
    const { nx, ny, nz } = this.grid;
    if (k < 0 || k >= nz) throw new RangeError(`slice ${k} outside 0..${nz - 1}`);
    const bytes = nx * ny * 16;
    return this.readRange(this.fieldBuffer, k * bytes, bytes);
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
    const enc = d.createCommandEncoder({ label: 'lbm gather' });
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

  /** Every cell to rest equilibrium (rho = 1, u = 0; SOLID fields too); t = 0. */
  reset(): void {
    const enc = this.device.createCommandEncoder({ label: 'lbm reset' });
    enc.clearBuffer(this.F); // shifted populations f - w = 0 is rest equilibrium at rho = 1
    this.device.queue.submit([enc.finish()]);
    for (const f of this.fields) this.device.queue.writeBuffer(f, 0, this.restField);
    this.time = 0;
    // Air is at rest again: ramp the wind up from zero.
    this.windFrom = [0, 0, 0];
    this.rampStart = 0;
  }

  /** Frees the solver's GPU buffers; the solver must not be used afterwards. */
  destroy(): void {
    for (const b of [this.F, this.types, this.sponge, this.fans, ...this.fields, ...this.params]) b.destroy();
  }

  private async readRange(src: GPUBuffer, offset: number, size: number): Promise<Float32Array> {
    const d = this.device;
    const staging = d.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = d.createCommandEncoder({ label: 'lbm readback' });
    enc.copyBufferToBuffer(src, offset, staging, 0, size);
    d.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return out;
  }
}
