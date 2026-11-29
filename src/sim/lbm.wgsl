// D3Q19 lattice Boltzmann, BGK + Smagorinsky, esoteric-pull streaming, Guo forcing (body force + fans).
// `C` and `W` are prepended at load time by wgslConstants() (src/sim/d3q19.ts).
//
// Populations are SoA, F[i*N + n], and hold the shifted value f_i - w_i.
// Cell types: 0 FLUID, 1 SOLID, 2 INLET, 3 OUTLET, 4 SLIP. Boundary cells (INLET,
// OUTLET, SLIP: the outermost layer) skip load and collision: they store feq(rho_b, u_b)
// built from the nearest interior cell m in fieldPrev.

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
  wind: vec3<f32>, // INLET velocity, lattice units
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

// Fans (actuator discs and rectangles), cell units; layout in src/sim/fans.ts (FANS_BYTES, packFans):
// disc[3k] = (center.xyz, radius | halfHeight), disc[3k+1] = (normal.xyz, force),
// disc[3k+2] = (tangent.xyz, halfWidth). halfWidth > 0 selects the rectangle, else the disc.
const MAX_FANS: u32 = 16u;
const FAN_U_CAP: f32 = 0.15; // no fan force where the pre-force lattice |u| exceeds this
struct Fans {
  count: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  disc: array<vec4<f32>, 48>,
};
@group(0) @binding(9) var<uniform> FAN: Fans;

// Fan force density at cell (x,y,z), given its pre-force velocity u0. A cell is in a fan when it lies
// in [-0.5, 0.5) cells of the fan plane (half-open, so an axis-aligned fan is exactly one cell thick
// wherever its centre sits) and, for a disc, within `radius` of the axis; for a rectangle, with
// r·tangent in [-halfWidth, halfWidth) and r·bitangent in [-halfHeight, halfHeight).
fn fanForce(x: i32, y: i32, z: i32, u0: vec3<f32>) -> vec3<f32> {
  var acc = vec3<f32>(0.0);
  let count = min(FAN.count, MAX_FANS);
  if (count == 0u || dot(u0, u0) > FAN_U_CAP * FAN_U_CAP) { return acc; }
  let p = vec3<f32>(f32(x), f32(y), f32(z));
  for (var k = 0u; k < count; k++) {
    let a = FAN.disc[3u * k];
    let b = FAN.disc[3u * k + 1u];
    let t = FAN.disc[3u * k + 2u];
    let d = p - a.xyz;
    let along = dot(d, b.xyz);
    if (along < -0.5 || along >= 0.5) { continue; }
    let r = d - along * b.xyz;
    if (t.w > 0.0) {
      let s = dot(r, t.xyz);
      let q = dot(r, cross(b.xyz, t.xyz));
      if (s < -t.w || s >= t.w || q < -a.w || q >= a.w) { continue; }
    } else if (dot(r, r) > a.w * a.w) { continue; }
    acc += b.w * b.xyz;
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

// Shifted equilibrium w_i * (drho + rho * (3cu + 4.5cu^2 - 1.5u^2)) for all 19 directions.
fn equilibrium(rho: f32, u: vec3<f32>) -> array<f32, 19> {
  var c = C;
  var w = W;
  var feq: array<f32, 19>;
  let drho = rho - 1.0;
  let usq = dot(u, u);
  for (var i = 0u; i < 19u; i++) {
    let cu = dot(vec3<f32>(c[i]), u);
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
  let y = i32((n / P.nx) % P.ny);
  let z = i32(n / (P.nx * P.ny));
  let even = P.parity == 0u;

  var f: array<f32, 19>;
  var j: array<u32, 19>; // j[i] = n + C[i] for odd i (NONE if out of range)
  for (var i = 1u; i < 19u; i += 2u) {
    j[i] = neighbour(x, y, z, c[i]);
  }

  var uOut: vec3<f32>;
  var rhoOut: f32;

  if (type_n != FLUID) {
    // ---- boundary: equilibrium from the nearest interior cell m (previous step) ----
    let mx = u32(clamp(x, 1, i32(P.nx) - 2));
    let my = u32(clamp(y, 1, i32(P.ny) - 2));
    let mz = u32(clamp(z, 1, i32(P.nz) - 2));
    let m = mx + P.nx * (my + P.ny * mz);
    var fm = fieldPrev[m];
    if (cellType(m) == SOLID) { fm = vec4<f32>(0.0, 0.0, 0.0, 1.0); } // no interior state: rest
    if (type_n == INLET) {
      rhoOut = fm.w; uOut = P.wind;
    } else if (type_n == OUTLET) {
      rhoOut = 1.0; uOut = fm.xyz;
    } else { // SLIP
      rhoOut = fm.w; uOut = vec3<f32>(fm.x, fm.y, 0.0);
    }
    f = equilibrium(rhoOut, uOut);
  } else {
    // ---- load (esoteric pull) ----
    f[0] = F[n];
    for (var i = 1u; i < 19u; i += 2u) {
      let ji = j[i];
      let src = neighbour(x, y, z, c[i + 1u]); // source of f[i] = n - C[i]

      // f[i] arrives from n - C[i]; it lives in this cell's own slots.
      var slotI = select(i, i + 1u, even);
      if (src == NONE || cellType(src) == SOLID) {
        slotI = select(i + 1u, i, even); // flip parity: our own outgoing f[i+1] from last step
      }
      f[i] = F[slotI * N + n];

      // f[i+1] arrives from j_i; it lives in the neighbour's slots.
      if (ji == NONE) {
        // Unreachable on real grids (outer layer is boundary or SOLID); kept memory-safe.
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
    // Fan force folds into the body force; its |u| cap uses the pre-force velocity mom / rho.
    let Fb = P.force + fanForce(x, y, z, mom / rho);
    let u = (mom + 0.5 * Fb) / rho;

    // Equilibrium (shifted) and non-equilibrium stress.
    let feq = equilibrium(rho, u);
    var pxx = 0.0; var pyy = 0.0; var pzz = 0.0;
    var pxy = 0.0; var pxz = 0.0; var pyz = 0.0;
    for (var i = 0u; i < 19u; i++) {
      let ci = vec3<f32>(c[i]);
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

    // ---- sponge: relax toward the far field feq(rho = 1, u = current wind) ----
    let sigma = sponge[n];
    if (sigma > 0.0) {
      let feqFar = equilibrium(1.0, P.wind);
      for (var i = 0u; i < 19u; i++) {
        f[i] = f[i] - sigma * (f[i] - feqFar[i]);
      }
    }
    uOut = u;
    rhoOut = rho;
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

  fieldNext[n] = vec4<f32>(uOut, rhoOut);
}

// ---- reinit: changed cells to shifted rest equilibrium at the mean FLUID-neighbour density ----
// Three ordered dispatches, so no changed cell reads a neighbour's field mid-rewrite and the
// result does not depend on thread order: reinitRhoMain computes rho_bar per changed cell;
// reinitApplyMain writes the cell's own slots F[n, 0..18] and both fields; reinitLinksMain then
// writes F[j_i, i] and F[j_i, i+1] (each such slot belongs to exactly one n, so pass 3 has no
// write conflicts, and it wins over pass 2 where a neighbour j_i is itself a changed cell).
@group(0) @binding(5) var<storage, read> reinitIdx: array<u32>;
@group(0) @binding(6) var<storage, read_write> reinitRho: array<f32>;
@group(0) @binding(3) var<storage, read_write> reinitPrev: array<vec4<f32>>;
// reinitRhoMain runs before the new types are uploaded: `types` (binding 2) still holds the
// old types and `reinitNewTypes` the new ones, so co-changed cells can be told apart.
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
  let y = i32((n / P.nx) % P.ny);
  let z = i32(n / (P.nx * P.ny));
  var sum = 0.0;
  var count = 0.0;
  for (var i = 1u; i < 19u; i++) {
    let m = neighbour(x, y, z, c[i]);
    // Only neighbours that were FLUID before this batch and stay FLUID (not co-changed).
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
  // A cell that becomes SOLID keeps the rho = 1, u = 0 convention (see lbm.ts), not rho_bar.
  // Its neighbours' link slots (reinitLinksMain) still use rho_bar, as they belong to fluid.
  let rho = select(reinitRho[k], 1.0, newCellType(n) == SOLID);
  let drho = rho - 1.0;
  for (var i = 0u; i < 19u; i++) {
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
  let y = i32((n / P.nx) % P.ny);
  let z = i32(n / (P.nx * P.ny));
  for (var i = 1u; i < 19u; i += 2u) {
    let ji = neighbour(x, y, z, c[i]);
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
