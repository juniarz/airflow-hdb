// D2Q9 lattice Boltzmann, BGK + Smagorinsky, esoteric-pull streaming, Guo forcing (body force + fans).
// The 2D sibling of src/sim/lbm.wgsl, kept structurally identical. `C` and `W` are prepended at load
// time by wgslConstants2d() (src/sim2d/d2q9.ts).
//
// Populations are SoA, F[i*N + n], and hold the shifted value f_i - w_i.
// Cell types: 0 FLUID, 1 SOLID, 2 INLET, 3 OUTLET, 4 SLIP. Boundary cells (INLET,
// OUTLET, SLIP: the outer ring) skip load and collision: they store feq(rho_b, u_b)
// built from the nearest interior cell m in fieldPrev. Field is vec4 (ux, uy, 0, rho).
// One addition over lbm.wgsl: a Mach limiter folded into the sponge step (see SolverParams2D.uLimit).

struct Params {
  nx: u32,
  ny: u32,
  n: u32,       // nx*ny
  parity: u32,  // t % 2
  wrap: u32,    // 1 = periodic indexing (tests only)
  tau0: f32,
  cs: f32,      // Smagorinsky constant
  rowStride: u32, // cells per dispatch row (groupsX * 64)
  force: vec2<f32>,
  wind: vec2<f32>, // INLET velocity, lattice units
  uLimit: f32,     // Mach limiter speed (lattice), 0 = off (see SolverParams2D.uLimit)
  limitSigma: f32, // Mach limiter relaxation strength
  pad0: f32,
  pad1: f32,
};

const FLUID: u32 = 0u;
const SOLID: u32 = 1u;
const INLET: u32 = 2u;
const OUTLET: u32 = 3u;
const NONE: u32 = 0xffffffffu;

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read_write> F: array<f32>;
@group(0) @binding(2) var<storage, read> types: array<u32>; // 4 x u8 per u32
@group(0) @binding(3) var<storage, read> fieldPrev: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> fieldNext: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read> sponge: array<f32>; // per-cell sigma, 0 outside the sponge

// Segment fans, cell units; layout in src/sim2d/fans2d.ts (FANS2D_BYTES, packFans2d):
// seg[2k] = (center.xy, halfLength, force), seg[2k+1] = (normal.xy, 0, 0).
const MAX_FANS: u32 = 16u;
const FAN_U_CAP: f32 = 0.075; // no fan force where the pre-force lattice |u| exceeds this: 7.5 m/s, as 3D (0.15 at uMaxLat 0.1), at U_MAX_LAT_2D 0.05
struct Fans {
  count: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  seg: array<vec4<f32>, 32>,
};
@group(0) @binding(9) var<uniform> FAN: Fans;

// Fan force density at cell (x,y), given its pre-force velocity u0. A cell is in a fan when it lies
// in [-0.5, 0.5) cells of the fan line along the normal (half-open, so an axis-aligned fan is exactly
// one cell thick) and r·tangent in [-halfLength, halfLength), tangent = (-normal.y, normal.x).
fn fanForce(x: i32, y: i32, u0: vec2<f32>) -> vec2<f32> {
  var acc = vec2<f32>(0.0);
  let count = min(FAN.count, MAX_FANS);
  if (count == 0u || dot(u0, u0) > FAN_U_CAP * FAN_U_CAP) { return acc; }
  let p = vec2<f32>(f32(x), f32(y));
  for (var k = 0u; k < count; k++) {
    let a = FAN.seg[2u * k];
    let nrm = FAN.seg[2u * k + 1u].xy;
    let d = p - a.xy;
    let along = dot(d, nrm);
    if (along < -0.5 || along >= 0.5) { continue; }
    let s = dot(d, vec2<f32>(-nrm.y, nrm.x));
    if (s < -a.z || s >= a.z) { continue; }
    acc += a.w * nrm;
  }
  return acc;
}

fn cellType(n: u32) -> u32 {
  return (types[n >> 2u] >> ((n & 3u) * 8u)) & 0xffu;
}

fn wrapAxis(v: i32, size: u32) -> i32 {
  let s = i32(size);
  return ((v % s) + s) % s;
}

// Index of cell (x,y) + d, or NONE if it leaves the grid (non-wrapped).
fn neighbour(x: i32, y: i32, d: vec2<i32>) -> u32 {
  var a = x + d.x;
  var b = y + d.y;
  if (P.wrap != 0u) {
    a = wrapAxis(a, P.nx);
    b = wrapAxis(b, P.ny);
  } else if (a < 0 || b < 0 || a >= i32(P.nx) || b >= i32(P.ny)) {
    return NONE;
  }
  return u32(a) + P.nx * u32(b);
}

// Shifted equilibrium w_i * (drho + rho * (3cu + 4.5cu^2 - 1.5u^2)) for all 9 directions.
fn equilibrium(rho: f32, u: vec2<f32>) -> array<f32, 9> {
  var c = C;
  var w = W;
  var feq: array<f32, 9>;
  let drho = rho - 1.0;
  let usq = dot(u, u);
  for (var i = 0u; i < 9u; i++) {
    let cu = dot(vec2<f32>(c[i]), u);
    feq[i] = w[i] * (drho + rho * (3.0 * cu + 4.5 * cu * cu - 1.5 * usq));
  }
  return feq;
}

@compute @workgroup_size(64)
fn stepMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = gid.x + gid.y * P.rowStride;
  if (n >= P.n) { return; }
  let type_n = cellType(n);
  if (type_n == SOLID) { return; }

  // Function-scope copies: dynamic indexing of module-scope const arrays is not portable.
  var c = C;
  var w = W;

  let N = P.n;
  let x = i32(n % P.nx);
  let y = i32(n / P.nx);
  let even = P.parity == 0u;

  var f: array<f32, 9>;
  var j: array<u32, 9>; // j[i] = n + C[i] for odd i (NONE if out of range)
  for (var i = 1u; i < 9u; i += 2u) {
    j[i] = neighbour(x, y, c[i]);
  }

  var uOut: vec2<f32>;
  var rhoOut: f32;

  if (type_n != FLUID) {
    // ---- boundary: equilibrium from the nearest interior cell m (previous step) ----
    let mx = u32(clamp(x, 1, i32(P.nx) - 2));
    let my = u32(clamp(y, 1, i32(P.ny) - 2));
    let m = mx + P.nx * my;
    var fm = fieldPrev[m];
    if (cellType(m) == SOLID) { fm = vec4<f32>(0.0, 0.0, 0.0, 1.0); } // no interior state: rest
    if (type_n == INLET) {
      rhoOut = fm.w; uOut = P.wind;
    } else if (type_n == OUTLET) {
      rhoOut = 1.0; uOut = fm.xy;
    } else { // SLIP (unused in 2D: no slabs)
      rhoOut = fm.w; uOut = fm.xy;
    }
    f = equilibrium(rhoOut, uOut);
  } else {
    // ---- load (esoteric pull) ----
    f[0] = F[n];
    for (var i = 1u; i < 9u; i += 2u) {
      let ji = j[i];
      let src = neighbour(x, y, c[i + 1u]); // source of f[i] = n - C[i]

      // f[i] arrives from n - C[i]; it lives in this cell's own slots.
      var slotI = select(i, i + 1u, even);
      if (src == NONE || cellType(src) == SOLID) {
        slotI = select(i + 1u, i, even); // flip parity: our own outgoing f[i+1] from last step
      }
      f[i] = F[slotI * N + n];

      // f[i+1] arrives from j_i; it lives in the neighbour's slots.
      if (ji == NONE) {
        // Unreachable on real grids (outer ring is boundary or SOLID); kept memory-safe.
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
    var mom = vec2<f32>(0.0);
    for (var i = 0u; i < 9u; i++) {
      drho += f[i];
      mom += f[i] * vec2<f32>(c[i]);
    }
    let rho = 1.0 + drho;
    // Fan force folds into the body force; its |u| cap uses the pre-force velocity mom / rho.
    let Fb = P.force + fanForce(x, y, mom / rho);
    let u = (mom + 0.5 * Fb) / rho;

    // Equilibrium (shifted) and non-equilibrium stress (2 x 2).
    let feq = equilibrium(rho, u);
    var pxx = 0.0; var pyy = 0.0; var pxy = 0.0;
    for (var i = 0u; i < 9u; i++) {
      let ci = vec2<f32>(c[i]);
      let fneq = f[i] - feq[i];
      pxx += ci.x * ci.x * fneq; pyy += ci.y * ci.y * fneq; pxy += ci.x * ci.y * fneq;
    }
    let Q = sqrt(pxx * pxx + pyy * pyy + 2.0 * pxy * pxy);
    let tau0 = P.tau0;
    let tau = 0.5 * (tau0 + sqrt(tau0 * tau0 + 18.0 * sqrt(2.0) * P.cs * P.cs * Q / rho));
    let omega = 1.0 / tau;
    let srcScale = 1.0 - 0.5 * omega;

    // ---- collide: BGK + Guo source ----
    for (var i = 0u; i < 9u; i++) {
      let ci = vec2<f32>(c[i]);
      let cu = dot(ci, u);
      let Si = srcScale * w[i] * dot(3.0 * (ci - u) + 9.0 * cu * ci, Fb);
      f[i] = f[i] - omega * (f[i] - feq[i]) + Si;
    }

    // ---- sponge, then Mach limiter: one relaxation f -= s (f - feq(rhoT, uT)) ----
    // Sponge: toward the far field feq(rho = 1, u = current wind) by sigma. Mach limiter (overrides the
    // sponge where both apply): a cell faster than uLimit toward feq(rho, u capped at uLimit) by
    // limitSigma. A single equilibrium evaluation keeps register use as in lbm.wgsl (two halved MLUPS).
    var relax = sponge[n];
    var rhoT = 1.0;
    var uT = P.wind;
    let speed = length(u);
    if (P.uLimit > 0.0 && speed > P.uLimit) {
      relax = P.limitSigma;
      rhoT = rho;
      uT = u * (P.uLimit / speed);
    }
    if (relax > 0.0) {
      let feqT = equilibrium(rhoT, uT);
      for (var i = 0u; i < 9u; i++) {
        f[i] = f[i] - relax * (f[i] - feqT[i]);
      }
    }
    uOut = u;
    rhoOut = rho;
  }

  // ---- store (esoteric pull) ----
  F[n] = f[0];
  for (var i = 1u; i < 9u; i += 2u) {
    let ji = j[i];
    if (even) {
      if (ji != NONE) { F[i * N + ji] = f[i]; }
      F[(i + 1u) * N + n] = f[i + 1u];
    } else {
      if (ji != NONE) { F[(i + 1u) * N + ji] = f[i]; }
      F[i * N + n] = f[i + 1u];
    }
  }

  fieldNext[n] = vec4<f32>(uOut, 0.0, rhoOut);
}

// ---- reinit: changed cells to shifted rest equilibrium at the mean FLUID-neighbour density ----
// Same three ordered dispatches as lbm.wgsl: reinitRhoMain computes rho_bar per changed cell (from
// neighbours that were FLUID and stay FLUID); reinitApplyMain writes the cell's own slots and both
// fields (SOLID cells get rho = 1); reinitLinksMain then writes F[j_i, i] and F[j_i, i+1].
@group(0) @binding(5) var<storage, read> reinitIdx: array<u32>;
@group(0) @binding(6) var<storage, read_write> reinitRho: array<f32>;
@group(0) @binding(3) var<storage, read_write> reinitPrev: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read> reinitNewTypes: array<u32>;

fn newCellType(n: u32) -> u32 {
  return (reinitNewTypes[n >> 2u] >> ((n & 3u) * 8u)) & 0xffu;
}

@compute @workgroup_size(64)
fn reinitRhoMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let k = gid.x;
  if (k >= arrayLength(&reinitIdx)) { return; }
  let n = reinitIdx[k];
  var c = C;
  let x = i32(n % P.nx);
  let y = i32(n / P.nx);
  var sum = 0.0;
  var count = 0.0;
  for (var i = 1u; i < 9u; i++) {
    let m = neighbour(x, y, c[i]);
    if (m == NONE || cellType(m) != FLUID || newCellType(m) != FLUID) { continue; }
    sum += fieldPrev[m].w;
    count += 1.0;
  }
  reinitRho[k] = select(1.0, sum / count, count > 0.0);
}

@compute @workgroup_size(64)
fn reinitApplyMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let k = gid.x;
  if (k >= arrayLength(&reinitIdx)) { return; }
  let n = reinitIdx[k];
  var w = W;
  let N = P.n;
  let rho = select(reinitRho[k], 1.0, newCellType(n) == SOLID);
  let drho = rho - 1.0;
  for (var i = 0u; i < 9u; i++) {
    F[i * N + n] = w[i] * drho;
  }
  let v = vec4<f32>(0.0, 0.0, 0.0, rho);
  reinitPrev[n] = v;
  fieldNext[n] = v;
}

@compute @workgroup_size(64)
fn reinitLinksMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let k = gid.x;
  if (k >= arrayLength(&reinitIdx)) { return; }
  let n = reinitIdx[k];
  var c = C;
  var w = W;
  let N = P.n;
  let drho = reinitRho[k] - 1.0;
  let x = i32(n % P.nx);
  let y = i32(n / P.nx);
  for (var i = 1u; i < 9u; i += 2u) {
    let ji = neighbour(x, y, c[i]);
    if (ji == NONE) { continue; }
    F[i * N + ji] = w[i] * drho;
    F[(i + 1u) * N + ji] = w[i + 1u] * drho;
  }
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
