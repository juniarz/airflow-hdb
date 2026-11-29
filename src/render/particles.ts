import {
  Float32BufferAttribute, InstancedBufferGeometry, LineBasicNodeMaterial, LineSegments, StorageInstancedBufferAttribute, type Node,
} from 'three/webgpu';
import { float, instancedBufferAttribute, mix, positionLocal, vec3 } from 'three/tsl';
import { CellType, openingCells, type Grid } from '../plan/voxelize';
import { unitsFor } from '../sim/active';
import type { SceneHandles } from './scene';
import { STOPS } from './slice';

/** Frames a particle lives before it respawns. */
export const MAX_AGE = 600;
/** Streak duration (s): a streak is the path of the last STREAK_S seconds, 0.3 m at 2 m/s. */
export const STREAK_S = 0.15;
const WG = 64;

/** Indoor FLUID cells (roomId != 0): the "everywhere" seed list. */
export function seedCellsEverywhere(g: Grid): Uint32Array {
  const out: number[] = [];
  for (let c = 0; c < g.cellType.length; c++) if (g.roomId[c] !== 0 && g.cellType[c] === CellType.FLUID) out.push(c);
  return Uint32Array.from(out);
}

/** The opening's cells that are FLUID now (none if it is closed). */
export function seedCellsFromOpening(g: Grid, o: number): Uint32Array {
  return openingCells(g, o).filter((c) => g.cellType[c] === CellType.FLUID);
}

/** Streak factor k in cells per lattice velocity: a streak is pos - u·k, STREAK_S seconds of travel. */
export function streakCells(dx: number, uScale: number): number {
  return (STREAK_S * uScale) / dx;
}

/** WGSL speed (m/s) -> linear RGB, the same stops as speedColor (which are sRGB). */
function rampWgsl(): string {
  const v = (c: number[]) => `vec3f(${c.map((x) => x.toFixed(4)).join(', ')})`;
  const segs = STOPS.slice(0, -1).map(([s0, a], n) => {
    const [s1, b] = STOPS[n + 1];
    return `  if (x <= ${s1.toFixed(4)}) { return toLinear(mix(${v(a)}, ${v(b)}, (x - ${s0.toFixed(4)}) / ${(s1 - s0).toFixed(4)})); }`;
  });
  const last = STOPS[STOPS.length - 1];
  return `
fn toLinear(c: vec3f) -> vec3f {
  return select(c / 12.92, pow((c + 0.055) / 1.055, vec3f(2.4)), c > vec3f(0.04045));
}
fn ramp(ms: f32) -> vec3f {
  let x = clamp(ms, 0.0, ${last[0].toFixed(4)});
${segs.join('\n')}
  return toLinear(${v(last[1])});
}`;
}

const SHADER = /* wgsl */ `
struct Params {
  nx: u32, ny: u32, nz: u32, seedCount: u32,
  frame: u32, reseed: u32, count: u32, substeps: u32,
  h: f32, streakK: f32, uScale: f32, maxAge: f32,
};
@group(0) @binding(0) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> tail: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> col: array<vec4f>;
@group(0) @binding(3) var<storage, read> field: array<vec4f>;
@group(0) @binding(4) var<storage, read> types: array<u32>;
@group(0) @binding(5) var<storage, read> seeds: array<u32>;
@group(0) @binding(6) var<uniform> P: Params;

fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn rnd(s: ptr<function, u32>) -> f32 {
  *s = pcg(*s);
  return f32(*s >> 8u) / 16777216.0;
}
fn cellIndex(i: u32, j: u32, k: u32) -> u32 { return i + P.nx * (j + P.ny * k); }
fn cellType(c: u32) -> u32 { return (types[c >> 2u] >> ((c & 3u) * 8u)) & 0xffu; }
fn u(i: u32, j: u32, k: u32) -> vec3f { return field[cellIndex(i, j, k)].xyz; }

// Trilinear velocity at p (cell units: cell (i,j,k) spans [i, i+1), centre i + 0.5). On a one-layer
// (2D) grid the upper clamp is max(.., 0) = 0 in z, so it is bilinear on k = 0 and particles stay flat.
fn sampleU(p: vec3f) -> vec3f {
  let n = vec3f(f32(P.nx), f32(P.ny), f32(P.nz));
  let f = clamp(p - vec3f(0.5), vec3f(0.0), max(n - vec3f(1.001), vec3f(0.0)));
  let b = floor(f);
  let t = f - b;
  let i0 = vec3u(b);
  let i1 = min(i0 + vec3u(1u), vec3u(P.nx - 1u, P.ny - 1u, P.nz - 1u));
  let x00 = mix(u(i0.x, i0.y, i0.z), u(i1.x, i0.y, i0.z), t.x);
  let x10 = mix(u(i0.x, i1.y, i0.z), u(i1.x, i1.y, i0.z), t.x);
  let x01 = mix(u(i0.x, i0.y, i1.z), u(i1.x, i0.y, i1.z), t.x);
  let x11 = mix(u(i0.x, i1.y, i1.z), u(i1.x, i1.y, i1.z), t.x);
  return mix(mix(x00, x10, t.y), mix(x01, x11, t.y), t.z);
}

fn usable(p: vec3f) -> bool {
  let n = vec3f(f32(P.nx), f32(P.ny), f32(P.nz));
  if (any(p < vec3f(0.0)) || any(p >= n)) { return false; }
  let c = vec3u(p);
  return cellType(cellIndex(c.x, c.y, c.z)) != ${CellType.SOLID}u;
}
${rampWgsl()}

@compute @workgroup_size(${WG})
fn advect(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= P.count) { return; }
  var p = pos[id];
  var s = pcg(id ^ pcg(P.frame * 2654435769u + 12345u));
  var alive = P.reseed == 0u && p.w < P.maxAge;
  if (alive) {
    for (var n = 0u; n < P.substeps; n++) {
      p = vec4f(p.xyz + sampleU(p.xyz) * P.h, p.w);
      if (!usable(p.xyz)) { alive = false; break; }
    }
    p.w += 1.0;
    alive = alive && p.w < P.maxAge;
  }
  if (!alive && P.seedCount > 0u) {
    let c = seeds[pcg(s) % P.seedCount];
    s = pcg(s + 1u);
    let i = c % P.nx;
    let j = (c / P.nx) % P.ny;
    let k = c / (P.nx * P.ny);
    let jitter = vec3f(rnd(&s), rnd(&s), rnd(&s));
    // a full reseed staggers the ages so the particles do not all respawn in the same frame
    let age = select(0.0, floor(rnd(&s) * P.maxAge), P.reseed != 0u);
    p = vec4f(vec3f(f32(i), f32(j), f32(k)) + jitter, age);
  }
  let v = sampleU(p.xyz);
  pos[id] = p;
  tail[id] = vec4f(p.xyz - v * P.streakK, 0.0);
  col[id] = vec4f(ramp(length(v) * P.uScale), 1.0);
}
`;

export interface Particles {
  /** Advects every particle by `steps` solver steps (call right after solver.step(steps)). */
  advance(steps: number): void;
  seedEverywhere(): void;
  /** Seeds from opening `o`'s FLUID cells; if it has none (closed), seeds everywhere and returns false. */
  seedFromOpening(o: number): boolean;
  setVisible(v: boolean): void;
  readonly visible: boolean;
  /** One-off readback (debug/tests): mean plan y (m) and count of live particles. */
  stats(): Promise<{ meanY: number; count: number }>;
  /** Number of particles allocated. */
  readonly count: number;
  /**
   * Removes the streaks from the scene and frees their GPU buffers. Call only when no GPU work
   * that uses them is in flight (the app's rebuild waits for that first).
   */
  dispose(): void;
}

/** The solver buffers and grid the particles read: LbmSolver, or LbmSolver2D on a one-layer grid. */
export interface ParticleFlow {
  readonly grid: Grid;
  readonly fieldBuffer: GPUBuffer;
  readonly typesBuffer: GPUBuffer;
}

/**
 * Smoke-streak particles advected on the GPU through the solver's field. Positions live in a Three
 * StorageInstancedBufferAttribute (vec4 x, y, z, age in cell units); after Three has created its
 * GPUBuffer on the first render (renderer.backend.get(attr).buffer), our own compute pass writes it.
 * Each particle draws as one instanced line segment from pos to pos - u·k, coloured by speed.
 */
export function createParticles(h: SceneHandles, solver: ParticleFlow, count = 20000): Particles {
  const { device, renderer, scene } = h;
  const g = solver.grid;
  const units = unitsFor(g);
  // 2D (nz = 1): streaks lie flat just above the plan plane at the grid's height
  const flatY = g.nz === 1 ? ((g as Grid & { z?: number }).z ?? 1.1) + 0.04 : null;
  count = Math.max(0, Math.floor(count));
  // A zero-sized storage binding is invalid, so 0 particles still allocate one (dead, never drawn).
  const alloc = Math.max(1, count);

  const posArr = new Float32Array(alloc * 4);
  for (let n = 0; n < alloc; n++) posArr[4 * n + 3] = 1e9; // dead until the first advance
  const posAttr = new StorageInstancedBufferAttribute(posArr, 4);
  const tailAttr = new StorageInstancedBufferAttribute(new Float32Array(alloc * 4), 4);
  const colAttr = new StorageInstancedBufferAttribute(new Float32Array(alloc * 4), 4);

  // One line segment (vertex 0 = tail, vertex 1 = head) instanced per particle.
  const geo = new InstancedBufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0], 3));
  geo.instanceCount = count;
  const toWorld = (c: Node<'vec4'>) => {
    // cell units -> plan metres -> world (coords.ts: plan x -> x, height -> y, plan y -> +z)
    const p = c.xyz.mul(g.dx);
    return vec3(p.x.sub(g.margin), flatY === null ? p.z.sub(g.dx) : float(flatY), p.y.sub(g.margin));
  };
  const head = toWorld(instancedBufferAttribute(posAttr, 'vec4' as const));
  const tl = toWorld(instancedBufferAttribute(tailAttr, 'vec4' as const));
  const mat = new LineBasicNodeMaterial({ transparent: true, opacity: 0.85, depthWrite: false });
  mat.positionNode = mix(tl, head, positionLocal.x);
  mat.colorNode = instancedBufferAttribute(colAttr, 'vec4' as const).xyz;
  mat.opacityNode = float(0.85);
  const lines = new LineSegments(geo, mat);
  lines.name = 'smoke';
  lines.frustumCulled = false;
  lines.renderOrder = 4;
  lines.visible = false;
  scene.add(lines);

  const module = device.createShaderModule({ label: 'particles', code: SHADER });
  const pipeline = device.createComputePipeline({ label: 'particles advect', layout: 'auto', compute: { module, entryPoint: 'advect' } });
  const params = device.createBuffer({ label: 'particles params', size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const pbuf = new ArrayBuffer(48);
  const pu = new Uint32Array(pbuf), pf = new Float32Array(pbuf);
  pu[0] = g.nx; pu[1] = g.ny; pu[2] = g.nz;
  pu[6] = count;
  pf[9] = streakCells(g.dx, units.uScale);
  pf[10] = units.uScale;
  pf[11] = MAX_AGE;

  let seeds: GPUBuffer | null = null;
  let seedCount = 0;
  let reseed = true;
  let frame = 0;
  const groups = new Map<GPUBuffer, GPUBindGroup>(); // one per solver field buffer (parity)

  const setSeeds = (cells: Uint32Array) => {
    seeds?.destroy();
    seedCount = cells.length;
    seeds = device.createBuffer({ label: 'particle seeds', size: Math.max(4, cells.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    if (cells.length) device.queue.writeBuffer(seeds, 0, cells);
    groups.clear();
    reseed = true;
  };

  /** Three's GPUBuffer for an attribute, or undefined before its first render. */
  const gpuOf = (attr: StorageInstancedBufferAttribute) =>
    (renderer.backend as unknown as { get(o: object): { buffer?: GPUBuffer } }).get(attr).buffer;

  const bindGroup = (): GPUBindGroup | null => {
    const field = solver.fieldBuffer;
    const cached = groups.get(field);
    if (cached) return cached;
    const [p, t, c] = [gpuOf(posAttr), gpuOf(tailAttr), gpuOf(colAttr)];
    if (!p || !t || !c || !seeds) return null;
    const bg = device.createBindGroup({
      label: 'particles',
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: p } },
        { binding: 1, resource: { buffer: t } },
        { binding: 2, resource: { buffer: c } },
        { binding: 3, resource: { buffer: field } },
        { binding: 4, resource: { buffer: solver.typesBuffer } },
        { binding: 5, resource: { buffer: seeds } },
        { binding: 6, resource: { buffer: params } },
      ],
    });
    groups.set(field, bg);
    return bg;
  };

  const self: Particles = {
    get visible() {
      return lines.visible;
    },
    advance(steps) {
      if (!lines.visible || steps <= 0 || seedCount === 0 || count === 0) return;
      const bg = bindGroup();
      if (!bg) return; // not rendered yet: Three creates the buffers on the first render
      const substeps = Math.min(16, Math.max(1, Math.ceil(steps / 4)));
      pu[3] = seedCount;
      pu[4] = frame++;
      pu[5] = reseed ? 1 : 0;
      pu[7] = substeps;
      pf[8] = steps / substeps;
      device.queue.writeBuffer(params, 0, pbuf);
      reseed = false;
      const enc = device.createCommandEncoder({ label: 'particles' });
      const pass = enc.beginComputePass({ label: 'particles advect' });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(count / WG));
      pass.end();
      device.queue.submit([enc.finish()]);
    },
    seedEverywhere() {
      setSeeds(seedCellsEverywhere(g));
    },
    seedFromOpening(o) {
      const cells = seedCellsFromOpening(g, o);
      if (cells.length === 0) {
        self.seedEverywhere();
        return false;
      }
      setSeeds(cells);
      return true;
    },
    setVisible(v) {
      lines.visible = v;
    },
    get count() {
      return count;
    },
    dispose() {
      scene.remove(lines);
      geo.dispose();
      mat.dispose();
      for (const a of [posAttr, tailAttr, colAttr]) a.dispose();
      params.destroy();
      seeds?.destroy();
      seeds = null;
      seedCount = 0;
      groups.clear();
    },
    async stats() {
      const src = gpuOf(posAttr);
      if (!src || count === 0) return { meanY: NaN, count: 0 };
      const staging = device.createBuffer({ size: count * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(src, 0, staging, 0, count * 16);
      device.queue.submit([enc.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const a = new Float32Array(staging.getMappedRange().slice(0));
      staging.unmap();
      staging.destroy();
      let sum = 0, n = 0;
      for (let q = 0; q < count; q++) {
        if (!(a[4 * q + 3] < MAX_AGE)) continue;
        sum += a[4 * q + 1] * g.dx - g.margin;
        n++;
      }
      return { meanY: n ? sum / n : NaN, count: n };
    },
  };
  return self;
}
