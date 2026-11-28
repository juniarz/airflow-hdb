// D3Q19 lattice Boltzmann, BGK + Smagorinsky, esoteric-pull streaming, Guo forcing.
// `C` and `W` are prepended at load time by wgslConstants() (src/sim/d3q19.ts).
//
// Populations are SoA, F[i*N + n], and hold the shifted value f_i - w_i.
// Cell types: 0 FLUID, 1 SOLID, 2 INLET, 3 OUTLET, 4 SLIP. In this kernel every
// non-SOLID type behaves as FLUID (boundary branch is added later).

struct Params {
  nx: u32,
  ny: u32,
  nz: u32,
  n: u32,       // nx*ny*nz
  parity: u32,  // t % 2
  wrap: u32,    // 1 = periodic indexing (tests only)
  tau0: f32,
  cs: f32,      // Smagorinsky constant
  force: vec3<f32>,
  rowStride: u32, // cells per dispatch row (groupsX * 64)
};

const SOLID: u32 = 1u;
const NONE: u32 = 0xffffffffu;

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read_write> F: array<f32>;
@group(0) @binding(2) var<storage, read> types: array<u32>; // 4 x u8 per u32
@group(0) @binding(3) var<storage, read> fieldPrev: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> fieldNext: array<vec4<f32>>;

fn cellType(n: u32) -> u32 {
  return (types[n >> 2u] >> ((n & 3u) * 8u)) & 0xffu;
}

fn wrapAxis(v: i32, size: u32) -> i32 {
  let s = i32(size);
  return ((v % s) + s) % s;
}

// Index of cell (x,y,z) + d, or NONE if it leaves the grid (non-wrapped).
fn neighbour(x: i32, y: i32, z: i32, d: vec3<i32>) -> u32 {
  var a = x + d.x;
  var b = y + d.y;
  var c = z + d.z;
  if (P.wrap != 0u) {
    a = wrapAxis(a, P.nx);
    b = wrapAxis(b, P.ny);
    c = wrapAxis(c, P.nz);
  } else if (a < 0 || b < 0 || c < 0 || a >= i32(P.nx) || b >= i32(P.ny) || c >= i32(P.nz)) {
    return NONE;
  }
  return u32(a) + P.nx * (u32(b) + P.ny * u32(c));
}

@compute @workgroup_size(64)
fn stepMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = gid.x + gid.y * P.rowStride;
  if (n >= P.n) { return; }
  if (cellType(n) == SOLID) { return; }

  // Function-scope copies: dynamic indexing of module-scope const arrays is not portable.
  var c = C;
  var w = W;

  let N = P.n;
  let x = i32(n % P.nx);
  let y = i32((n / P.nx) % P.ny);
  let z = i32(n / (P.nx * P.ny));
  let even = P.parity == 0u;

  // ---- load (esoteric pull) ----
  var f: array<f32, 19>;
  var j: array<u32, 19>; // j[i] = n + C[i] for odd i (NONE if out of range)
  f[0] = F[n];
  for (var i = 1u; i < 19u; i += 2u) {
    let ji = neighbour(x, y, z, c[i]);
    let src = neighbour(x, y, z, c[i + 1u]); // source of f[i] = n - C[i]
    j[i] = ji;

    // f[i] arrives from n - C[i]; it lives in this cell's own slots.
    var slotI = select(i, i + 1u, even);
    if (src == NONE || cellType(src) == SOLID) {
      slotI = select(i + 1u, i, even); // flip parity: our own outgoing f[i+1] from last step
    }
    f[i] = F[slotI * N + n];

    // f[i+1] arrives from j_i; it lives in the neighbour's slots.
    if (ji == NONE) {
      // No memory to bounce through; mirror the incoming opposite population.
      f[i + 1u] = f[i];
    } else {
      var slotJ = select(i + 1u, i, even);
      if (cellType(ji) == SOLID) {
        slotJ = select(i, i + 1u, even); // flip parity: what we sent into the wall last step
      }
      f[i + 1u] = F[slotJ * N + ji];
    }
  }

  // ---- moments (shifted: rho = 1 + sum f) with Guo half-force ----
  var drho = 0.0;
  var mom = vec3<f32>(0.0);
  for (var i = 0u; i < 19u; i++) {
    drho += f[i];
    mom += f[i] * vec3<f32>(c[i]);
  }
  let rho = 1.0 + drho;
  let Fb = P.force;
  let u = (mom + 0.5 * Fb) / rho;
  let usq = dot(u, u);

  // Equilibrium (shifted) and non-equilibrium stress.
  var feq: array<f32, 19>;
  var pxx = 0.0; var pyy = 0.0; var pzz = 0.0;
  var pxy = 0.0; var pxz = 0.0; var pyz = 0.0;
  for (var i = 0u; i < 19u; i++) {
    let ci = vec3<f32>(c[i]);
    let cu = dot(ci, u);
    feq[i] = w[i] * (drho + rho * (3.0 * cu + 4.5 * cu * cu - 1.5 * usq));
    let fneq = f[i] - feq[i];
    pxx += ci.x * ci.x * fneq; pyy += ci.y * ci.y * fneq; pzz += ci.z * ci.z * fneq;
    pxy += ci.x * ci.y * fneq; pxz += ci.x * ci.z * fneq; pyz += ci.y * ci.z * fneq;
  }
  let Q = sqrt(pxx * pxx + pyy * pyy + pzz * pzz + 2.0 * (pxy * pxy + pxz * pxz + pyz * pyz));
  let tau0 = P.tau0;
  let tau = 0.5 * (tau0 + sqrt(tau0 * tau0 + 18.0 * sqrt(2.0) * P.cs * P.cs * Q / rho));
  let omega = 1.0 / tau;
  let srcScale = 1.0 - 0.5 * omega;

  // ---- collide: BGK + Guo source ----
  for (var i = 0u; i < 19u; i++) {
    let ci = vec3<f32>(c[i]);
    let cu = dot(ci, u);
    let Si = srcScale * w[i] * dot(3.0 * (ci - u) + 9.0 * cu * ci, Fb);
    f[i] = f[i] - omega * (f[i] - feq[i]) + Si;
  }

  // ---- store (esoteric pull) ----
  F[n] = f[0];
  for (var i = 1u; i < 19u; i += 2u) {
    let ji = j[i];
    if (even) {
      if (ji != NONE) { F[i * N + ji] = f[i]; }
      F[(i + 1u) * N + n] = f[i + 1u];
    } else {
      if (ji != NONE) { F[(i + 1u) * N + ji] = f[i]; }
      F[i * N + n] = f[i + 1u];
    }
  }

  fieldNext[n] = vec4<f32>(u, rho);
}

// ---- gather: copy field values for a list of cell indices ----
@group(0) @binding(0) var<storage, read> gatherField: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read> gatherIdx: array<u32>;
@group(0) @binding(2) var<storage, read_write> gatherOut: array<vec4<f32>>;

@compute @workgroup_size(64)
fn gatherMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let k = gid.x;
  if (k >= arrayLength(&gatherIdx)) { return; }
  let n = gatherIdx[k];
  if (n >= arrayLength(&gatherField)) {
    gatherOut[k] = vec4<f32>(0.0);
    return;
  }
  gatherOut[k] = gatherField[n];
}
