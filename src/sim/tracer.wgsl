// Cool-air tracer: a passive scalar c in [0, 1] per cell, carried by the LBM velocity.
// One substep = advectMain (c0 -> c1), diffuseMain (c1 -> c0, with sinks and clamping), sourceMain (c0).
// Positions are in cell units with cell (i, j, k) at the integer point (i, j, k), as in the LBM kernel.
// A one-layer grid (nz = 1, the 2D solver) works as is: the backtrace stays on k = 0, and the k +- 1
// diffusion neighbours are off-grid, so they read as the cell's own value (no flux).

struct Params {
  nx: u32,
  ny: u32,
  nz: u32,
  n: u32,
  rowStride: u32, // cells per dispatch row (groupsX * 64)
  nSrc: u32,
  pad0: u32,
  pad1: u32,
  h: f32,    // LBM steps per substep: backtrace distance = u * h cells
  diff: f32, // explicit diffusion number D dt h / dx^2, <= 1/6
  pad2: f32,
  pad3: f32,
};

const FLUID: u32 = 0u;
const SOLID: u32 = 1u;

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read_write> c0: array<f32>; // current c
@group(0) @binding(2) var<storage, read_write> c1: array<f32>; // scratch (after advection)
@group(0) @binding(3) var<storage, read> field: array<vec4<f32>>; // ux, uy, uz, rho (lattice)
@group(0) @binding(4) var<storage, read> types: array<u32>; // 4 x u8 per u32
@group(0) @binding(5) var<storage, read> sponge: array<f32>;
@group(0) @binding(6) var<storage, read> src: array<u32>; // aircon outlet cells

fn cellType(n: u32) -> u32 {
  return (types[n >> 2u] >> ((n & 3u) * 8u)) & 0xffu;
}

fn cellIndex(i: u32, j: u32, k: u32) -> u32 {
  return i + P.nx * (j + P.ny * k);
}

// Bit test, not v != v: shader compilers may assume floats are never NaN.
fn finite(v: f32) -> bool {
  return (bitcast<u32>(v) & 0x7f800000u) != 0x7f800000u;
}

// c0 at a cell; a SOLID cell reads as `own` so no tracer is pulled out of (or pushed into) walls.
fn cAt(i: u32, j: u32, k: u32, own: f32) -> f32 {
  let m = cellIndex(i, j, k);
  return select(c0[m], own, cellType(m) == SOLID);
}

@compute @workgroup_size(64)
fn advectMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = gid.x + gid.y * P.rowStride;
  if (n >= P.n) { return; }
  if (cellType(n) != FLUID) {
    c1[n] = 0.0;
    return;
  }
  let own = c0[n];
  var u = field[n].xyz;
  if (!(finite(u.x) && finite(u.y) && finite(u.z))) { u = vec3<f32>(0.0); }
  let i = n % P.nx;
  let j = (n / P.nx) % P.ny;
  let k = n / (P.nx * P.ny);
  let top = vec3<f32>(f32(P.nx - 1u), f32(P.ny - 1u), f32(P.nz - 1u));
  let p = clamp(vec3<f32>(f32(i), f32(j), f32(k)) - u * P.h, vec3<f32>(0.0), top);
  // max(.., 0) and min(.., top) keep a one-layer (2D, nz = 1) grid on k = 0 with t.z = 0; no-ops in 3D
  let b = max(min(floor(p), top - vec3<f32>(1.0)), vec3<f32>(0.0));
  let t = p - b;
  let a0 = vec3<u32>(b);
  let a1 = min(a0 + vec3<u32>(1u), vec3<u32>(top));
  let x00 = mix(cAt(a0.x, a0.y, a0.z, own), cAt(a1.x, a0.y, a0.z, own), t.x);
  let x10 = mix(cAt(a0.x, a1.y, a0.z, own), cAt(a1.x, a1.y, a0.z, own), t.x);
  let x01 = mix(cAt(a0.x, a0.y, a1.z, own), cAt(a1.x, a0.y, a1.z, own), t.x);
  let x11 = mix(cAt(a0.x, a1.y, a1.z, own), cAt(a1.x, a1.y, a1.z, own), t.x);
  c1[n] = mix(mix(x00, x10, t.y), mix(x01, x11, t.y), t.z);
}

// c1 at a neighbour for the Laplacian: SOLID or off-grid reads as `own` (zero flux through walls).
// INLET / OUTLET / SLIP cells hold 0, so they act as sinks.
fn c1Nb(i: i32, j: i32, k: i32, own: f32) -> f32 {
  if (i < 0 || j < 0 || k < 0 || i >= i32(P.nx) || j >= i32(P.ny) || k >= i32(P.nz)) { return own; }
  let m = cellIndex(u32(i), u32(j), u32(k));
  return select(c1[m], own, cellType(m) == SOLID);
}

@compute @workgroup_size(64)
fn diffuseMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = gid.x + gid.y * P.rowStride;
  if (n >= P.n) { return; }
  if (cellType(n) != FLUID) {
    c0[n] = 0.0; // SOLID holds 0; inlet, outlet and slip boundaries are clean outdoor air
    return;
  }
  let v = c1[n];
  let i = i32(n % P.nx);
  let j = i32((n / P.nx) % P.ny);
  let k = i32(n / (P.nx * P.ny));
  let lap = c1Nb(i - 1, j, k, v) + c1Nb(i + 1, j, k, v) + c1Nb(i, j - 1, k, v) + c1Nb(i, j + 1, k, v)
    + c1Nb(i, j, k - 1, v) + c1Nb(i, j, k + 1, v) - 6.0 * v;
  var c = (v + P.diff * lap) * (1.0 - sponge[n]);
  if (!finite(c)) { c = 0.0; }
  c0[n] = clamp(c, 0.0, 1.0);
}

@compute @workgroup_size(64)
fn sourceMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = gid.x;
  if (s >= P.nSrc) { return; }
  c0[src[s]] = 1.0;
}
