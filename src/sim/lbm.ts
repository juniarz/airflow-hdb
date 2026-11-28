/// <reference types="vite/client" />
import { CellType, type Grid } from '../plan/voxelize';
import { wgslConstants } from './d3q19';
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
}

const WG = 64;
const MAX_GROUPS = 65535;
const PARAMS_BYTES = 48;

export class LbmSolver {
  readonly grid: Grid;
  private readonly device: GPUDevice;
  private readonly n: number;
  private readonly F: GPUBuffer;
  private readonly types: GPUBuffer;
  private readonly fields: [GPUBuffer, GPUBuffer];
  private readonly params: [GPUBuffer, GPUBuffer];
  private readonly stepPipeline: GPUComputePipeline;
  private readonly stepGroups: [GPUBindGroup, GPUBindGroup];
  private readonly gatherPipeline: GPUComputePipeline;
  private readonly dispatch: [number, number];
  private readonly restField: Float32Array<ArrayBuffer>;
  private time = 0;

  private constructor(device: GPUDevice, grid: Grid, params: SolverParams, module: GPUShaderModule) {
    this.device = device;
    this.grid = grid;
    const n = (this.n = grid.nx * grid.ny * grid.nz);
    const S = GPUBufferUsage.STORAGE, D = GPUBufferUsage.COPY_DST, R = GPUBufferUsage.COPY_SRC;

    this.F = device.createBuffer({ label: 'lbm F', size: 19 * n * 4, usage: S | D | R });
    const packed = new Uint32Array(Math.ceil(n / 4));
    new Uint8Array(packed.buffer).set(grid.cellType);
    this.types = device.createBuffer({ label: 'lbm types', size: packed.byteLength, usage: S | D });
    device.queue.writeBuffer(this.types, 0, packed);
    this.fields = [0, 1].map((p) =>
      device.createBuffer({ label: `lbm field ${p}`, size: n * 16, usage: S | D | R }),
    ) as [GPUBuffer, GPUBuffer];

    this.restField = new Float32Array(n * 4);
    for (let c = 0; c < n; c++) if (grid.cellType[c] !== CellType.SOLID) this.restField[4 * c + 3] = 1;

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
        ],
      }),
    ) as [GPUBindGroup, GPUBindGroup];

    this.gatherPipeline = device.createComputePipeline({
      label: 'lbm gather',
      layout: 'auto',
      compute: { module, entryPoint: 'gatherMain' },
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

  get t(): number {
    return this.time;
  }

  step(n: number): void {
    if (n <= 0) return;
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

  /** All non-SOLID cells to rest equilibrium (rho = 1, u = 0); t = 0. */
  reset(): void {
    const enc = this.device.createCommandEncoder({ label: 'lbm reset' });
    enc.clearBuffer(this.F); // shifted populations f - w = 0 is rest equilibrium at rho = 1
    this.device.queue.submit([enc.finish()]);
    for (const f of this.fields) this.device.queue.writeBuffer(f, 0, this.restField);
    this.time = 0;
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
