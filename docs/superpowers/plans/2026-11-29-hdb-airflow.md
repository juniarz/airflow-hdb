# HDB Flat 3D Airflow Simulator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A real-time 3D browser toy that simulates airflow through HDB 4-Room Type-2 flat 02-153, with wind, toggleable doors and windows, fans, flow overlays and per-room air-change stats.

**Architecture:** A hand-traced `floorplan.json` is voxelised (pure TypeScript) into a 10 cm grid that includes a 3 m outdoor margin. A D3Q19 lattice Boltzmann solver (BGK + Smagorinsky, esoteric-pull, WGSL compute) steps that grid on the GPU. Three.js (WebGPU renderer, sharing the solver's `GPUDevice`) draws the walls, a speed slice, particles and glyphs. A plain-DOM panel drives the scenario (wind, openings, fans), which is stored in the URL hash.

**Tech Stack:** Vite, TypeScript (strict), Three.js `three/webgpu`, raw WGSL, Vitest (Node), Playwright with Google Chrome (WebGPU).

**Spec:** `docs/superpowers/specs/2026-11-29-hdb-airflow-design.md`

## Global Constraints

- Node 22 (installed: v22.22.2). Target browsers: recent Chrome and Safari on macOS (Apple Silicon).
- Ceiling 2.6 m. Plan extent 12.525 m × 9.185 m. Plan top faces **South** (`northAngleDeg: 180`).
- Default `dx = 0.1` m; fallback `dx = 0.125` m. Outdoor margin 3 m on all sides; `nx = 186, ny = 152, nz = 28` at 10 cm.
- Lattice velocity scale: 5 m/s ↔ 0.1. So `dt = 0.1·dx/5` (2 ms at 10 cm), giving 500 steps per simulated second.
- Air viscosity `ν = 1.5e-5 m²/s`. Smagorinsky `Cs = 0.16`. Fan forcing is skipped in any cell where the local lattice |u| exceeds 0.15.
- Wind presets: SW monsoon 2.5 m/s from 225°; NE monsoon 3 m/s from 45°; Calm 0.3 m/s (direction unchanged). Wind slider 0–5 m/s.
- Initial openings: `D-SHELTER`, `D-BATH1`, `D-BATH2` closed; every other opening open.
- Default heights (sill/head, m): bedroom and kitchen windows 1.0/2.1; living/dining west window wall 0.1/2.1; bath vent windows 1.6/2.1; internal doors 0/2.1, 0.8 m wide; main door 0/2.1, 1.0 m wide. Casement `openFraction` defaults to 0.9.
- Room ratings: stuffy if ACH < 5, breezy if ACH > 20, otherwise ok.
- Slice heights: 0.5, 1.1 and 1.6 m. Room stats sample the 1.1 m slice. Particle count is 20 000.
- The source PDF (`/Users/aowjiarong/Downloads/02-153@763376.pdf`) and any image made from it are HDB copyright. Never commit them; `debug/plan-ref.png` is git-ignored.
- `src/plan/` and `src/sim/` must not import from `src/render/` or `src/ui/`.

## Review Focus

1. **Rapid toggling while running.** Clicking openings repeatedly mid-simulation must never produce NaN or a mass jump. Test: `toggleStorm` in Task 6.
2. **Extreme settings combined.** 5 m/s wind with three level-3 fans and everything open must stay finite. Test: `stability({wind: 5, fans: 3})` in Task 8.
3. **Fan intersecting a wall or outside the flat.** Forcing must touch only FLUID cells; placement outside the flat's interior is refused with a message. Tests: `fanInWall` in Task 8 and `canPlaceFan` in Task 12.
4. **Stale or hand-edited URL hash.** Unknown opening ids, out-of-range numbers or bad JSON must fall back to defaults field by field, never crash. Test: `decodeScenario` cases in Task 13.
5. **No WebGPU, or a GPU too small or slow.** Show a readable message instead of a blank page, and fall back to 12.5 cm when real time cannot be reached. Tests: `checkGpuSupport` in Task 9 and `chooseDx` in Task 9.

---

## File Structure

```
package.json, tsconfig.json, vite.config.ts, vitest.config.ts, playwright.config.ts, .gitignore
index.html                      app entry
src/plan/schema.ts              Floorplan types + validateFloorplan()
src/plan/floorplan.json         traced plan
src/plan/geometry.ts            polygonArea, pointInPolygon, wall helpers
src/plan/voxelize.ts            Grid type, voxelize(), openingCells(), setOpening()
src/sim/d3q19.ts                lattice constants (single source for TS + WGSL)
src/sim/units.ts                makeUnits()
src/sim/boundaries.ts           windVectorPlan(), assignWindBoundaries()
src/sim/lbm.wgsl                kernels: stepFluid, reinitCells, gather, slice
src/sim/lbm.ts                  LbmSolver class
src/sim/fans.ts                 Fan types, FAN_FORCE, fanToGpu()
src/sim/stats.ts                buildFluxSamples(), openingFlows(), roomStats()
src/render/scene.ts             renderer, camera, controls, wall/opening instanced meshes
src/render/slice.ts             speed slice plane + colormap
src/render/particles.ts         particle advection compute + streak rendering
src/render/glyphs.ts            arrow glyphs
src/render/labels.ts            room labels
src/gpu.ts                      checkGpuSupport(), chooseDx()
src/ui/scenario.ts              Scenario type, presets, encode/decode, A/B slots
src/ui/panel.ts, compass.ts, openings.ts, fans.ts, statsTable.ts, simControls.ts
src/app.ts                      wiring + main loop
debug/overlay.html, overlay.ts  2D tracing overlay
tests/unit/*.test.ts            Vitest
tests/gpu/harness.html, harness.ts, solver.spec.ts   Playwright GPU tests
tests/e2e/app.spec.ts           Playwright UI smoke tests
```

---

### Task 1: Scaffold and floorplan schema

**Files:**
- Create: `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `.gitignore`, `src/plan/schema.ts`, `src/plan/geometry.ts`
- Test: `tests/unit/schema.test.ts`, `tests/unit/geometry.test.ts`

**Interfaces:**
- Produces:
```ts
type Vec2 = [number, number];
interface Wall { id: string; a: Vec2; b: Vec2; thickness: number; structural: boolean; exterior: boolean }
type OpeningKind = 'window' | 'door' | 'grille';
interface Opening { id: string; kind: OpeningKind; wallId: string; offset: number; width: number;
  sill: number; head: number; openFraction: number; initiallyOpen: boolean; rooms: [string, string] } // 'outside' allowed
interface Room { id: string; name: string; polygon: Vec2[] }
interface Floorplan { ceiling: number; northAngleDeg: number; walls: Wall[]; openings: Opening[]; rooms: Room[] }
function validateFloorplan(raw: unknown): Floorplan   // throws Error listing every problem
function polygonArea(p: Vec2[]): number                // absolute, m²
function pointInPolygon(pt: Vec2, p: Vec2[]): boolean
function wallLength(w: Wall): number
function wallPoint(w: Wall, offset: number): Vec2       // point at distance offset from a
```

- [ ] **Step 1: Scaffold.** `npm init -y`, then install dev deps `vite typescript vitest @playwright/test` and dep `three` + `@types/three`. Pin `three` exactly (no caret). Set `"type": "module"` and scripts `dev`, `build`, `test` (vitest run), `test:gpu` (playwright test tests/gpu), `test:e2e` (playwright test tests/e2e). Use `tsconfig` with strict and `resolveJsonModule`. `.gitignore`: `node_modules`, `dist`, `debug/plan-ref.png`, `test-results`, `playwright-report`.

- [ ] **Step 2: Write the failing tests.**
```ts
// schema.test.ts
test('accepts a minimal valid plan')            // 1 wall, 1 room, 1 opening -> returns typed object
test('rejects opening on unknown wall')         // message contains the opening id and 'wallId'
test('rejects opening beyond wall length')      // offset+width > wallLength(w) + 1e-6
test('rejects sill >= head and head > ceiling')
test('rejects openFraction outside (0,1]')
test('rejects opening room id that is neither a room nor "outside"')
test('reports all problems at once')            // 2 bad openings -> both ids in message
// geometry.test.ts
expect(polygonArea([[0,0],[2,0],[2,3],[0,3]])).toBeCloseTo(6);
expect(pointInPolygon([1,1],[[0,0],[2,0],[2,2],[0,2]])).toBe(true);
expect(wallPoint({a:[0,0],b:[0,4]} as Wall, 1)).toEqual([0,1]);
```

- [ ] **Step 3: Run `npx vitest run`.** Expected: FAIL (modules not found).

- [ ] **Step 4: Implement `schema.ts` and `geometry.ts`.** Hand-written validation, no schema library.

- [ ] **Step 5: Run `npx vitest run`.** Expected: all PASS.

- [ ] **Step 6: Commit.** `git add -A && git commit -m "Scaffold project and floorplan schema"`

---

### Task 2: Trace the floorplan and check the tracing

**Files:**
- Create: `src/plan/floorplan.json`, `debug/overlay.html`, `debug/overlay.ts`
- Test: `tests/unit/floorplan.test.ts`

**Interfaces:**
- Consumes: `validateFloorplan`, `polygonArea`, `wallLength` (Task 1).
- Produces: `floorplan.json`. Coordinates are plan metres, with the origin at the top-left extent of the dimension chains, x to the right and y down the page. Walls and room polygons are traced on wall centrelines, the reference the dimension strings use.

Required ids. Trace more if the drawing shows them.
- Rooms: `main_bed, bed2, bed3, living_dining, corridor, kitchen, yard, bath1, bath2, shelter`. The air-con ledge is not a room (it counts as outside).
- Openings: `W-MB-S, W-MB-E, W-B2-S, W-B3-S, W-LD-S, W-LD-W, W-BATH1, W-BATH2, G-YARD` (grille, sill 0, head 2.1, openFraction 1), `D-MAIN, D-MB, D-B2, D-B3, D-BATH1, D-BATH2, D-SHELTER, D-YARD`. Openings shown dashed on the drawing (kitchen–living) are not walls at all.
- Wall thickness: exterior 0.2, internal partition 0.1, structural 0.2, shelter 0.3, unless the drawing clearly differs.

- [ ] **Step 1: Write the failing tests.**
```ts
const plan = validateFloorplan(raw);
test('validates')
test('overall extent matches dimension strings', () => {
  // min/max over exterior wall endpoints
  expect(maxX - minX).toBeCloseTo(12.525, 1);  // |diff| < 0.05
  expect(maxY - minY).toBeCloseTo(9.185, 1);
});
test('south facade partitions at 0, 3.150, 6.175, 9.075, 12.525')  // a vertical wall meets y=minY at each interior x (±0.05)
test('west column breaks at 4.785 and 6.735 down the left side')     // 4785, +1950
test('bottom chain 1.425 / 3.825 / 2.330 ends at x = 12.525')        // breaks at 4.945, 6.370, 10.195 (±0.05)
test('room areas within 5% of dimension-derived values', () => {
  const expected = { main_bed: 3.150*4.785, bed2: 3.025*3.535, bed3: 2.900*3.535,
                     kitchen: 3.825*2.450, yard: 1.425*2.450 };
  // |area/expected - 1| < 0.05
});
test('required opening ids exist')
test('initial state: D-SHELTER, D-BATH1, D-BATH2 closed, all others open')
test('northAngleDeg is 180 and ceiling is 2.6')
```

- [ ] **Step 2: Run `npx vitest run tests/unit/floorplan.test.ts`.** Expected: FAIL (file missing).

- [ ] **Step 3: Trace `floorplan.json` from the PDF.** Take positions from the dimension strings. Scale everything else from the drawing (about 22.7 mm per pixel at the PDF's default render). Use the default heights from Global Constraints.

- [ ] **Step 4: Run the floorplan tests.** Expected: PASS. If a dimension test fails, fix the tracing, not the test.

- [ ] **Step 5: Build the 2D overlay.** `debug/overlay.ts` draws walls (structural walls darker), openings (green if open, red if closed) and room names on a canvas over `debug/plan-ref.png`. It has sliders for scale, x/y offset and image opacity, and keeps the values in `localStorage`. Make the image with:
```bash
sips -s format png -Z 2400 "/Users/aowjiarong/Downloads/02-153@763376.pdf" --out debug/plan-ref.png
```

- [ ] **Step 6: Visual check.** Run `npx vite`, open `/debug/overlay.html`, align the overlay and take a screenshot. Walls must lie on the drawing's walls to within about 10 cm. **Human checkpoint:** show the screenshot to the user and get confirmation before Task 3.

- [ ] **Step 7: Commit.** `git add src/plan/floorplan.json debug/overlay.* tests/unit/floorplan.test.ts && git commit -m "Trace 4R-2 floorplan with dimension tests and overlay"`

---

### Task 3: Voxelizer and opening toggles

**Files:**
- Create: `src/plan/voxelize.ts`
- Test: `tests/unit/voxelize.test.ts`

**Interfaces:**
- Consumes: `Floorplan`, geometry helpers.
- Produces:
```ts
const enum CellType { FLUID = 0, SOLID = 1, INLET = 2, OUTLET = 3, SLIP = 4 }
interface Grid { nx: number; ny: number; nz: number; dx: number; margin: number;
  cellType: Uint8Array; roomId: Uint8Array;      // 0 = outside, r+1 = plan.rooms[r]
  openingId: Uint16Array;                         // 0 = none, o+1 = plan.openings[o]
  structural: Uint8Array }                        // 1 = structural wall cell
function voxelize(plan: Floorplan, dx: number, margin = 3): Grid
function idx(g: Grid, i: number, j: number, k: number): number   // i + nx*(j + ny*k)
function cellCenter(g: Grid, i: number, j: number, k: number): [number, number, number] // plan x, plan y, height z
function openingCells(g: Grid, o: number): Uint32Array          // every cell tagged o+1
function setOpening(g: Grid, plan: Floorplan, o: number, open: boolean): { indices: Uint32Array; types: Uint8Array }
```

Rules:
- Size: `nx = ceil((W + 2·margin)/dx)`, `ny = ceil((D + 2·margin)/dx)`, `nz = round(ceiling/dx) + 2`.
- Heights: cell `k` has centre height `(k − 0.5)·dx`. `k = 0` is the floor slab and `k = nz−1` the ceiling slab: SOLID inside the flat's footprint (the union of room polygons and walls), SLIP outside it.
- Wall cells are SOLID for `1 ≤ k ≤ nz−2`, except opening cells.
- Opening cells: inside the wall band, along the wall within `[offset, offset+width)`, with centre height in `[sill, head)`. When open, only the first `round(openFraction · widthCells)` columns along the wall are FLUID; the rest stay SOLID.
- Side faces (`i ∈ {0, nx−1}` or `j ∈ {0, ny−1}`) are OUTLET for `1 ≤ k ≤ nz−2`; Task 4 reassigns them.
- `roomId` is set for every non-wall cell whose centre lies in a room polygon.

- [ ] **Step 1: Write the failing tests.**
```ts
const g = voxelize(plan, 0.1);
test('grid size 186 x 152 x 28')
test('dx 0.125 gives nz = 23')
test('floor/ceiling SOLID under flat, SLIP in margin')
test('every opening has cells, and open state matches initiallyOpen')
test('W-LD-W sill 0.1: cells with centre height 0.05 SOLID, 0.15 FLUID')
test('openFraction 0.9 leaves about 10% of window columns SOLID')
test('setOpening returns exactly that opening\'s cells and flips their type')
test('connectivity: closing D-B2 separates bed2 from corridor', () => {
  // flood fill over FLUID cells with roomId != 0, starting at a bed2 cell at k=11
  // closed -> no corridor cell reached; reopen -> reached
});
test('room cell counts x dx^2 within 10% of polygon areas at k = 11') // walls eat the margin
```

- [ ] **Step 2: Run `npx vitest run tests/unit/voxelize.test.ts`.** Expected: FAIL.

- [ ] **Step 3: Implement `voxelize.ts`.** Rasterise each wall as an oriented rectangle (centreline ± thickness/2) by testing cell centres.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -am "Voxelize floorplan with opening toggles"` (add the new files first).

---

### Task 4: Units, lattice constants, wind boundaries

**Files:**
- Create: `src/sim/d3q19.ts`, `src/sim/units.ts`, `src/sim/boundaries.ts`
- Test: `tests/unit/sim-pure.test.ts`

**Interfaces:**
- Consumes: `Grid`, `CellType` (Task 3).
- Produces:
```ts
// d3q19.ts — FluidX3D ordering: odd i and i+1 are opposites
const C: readonly [number, number, number][];   // 19 entries:
// 0:(0,0,0) 1:(1,0,0) 2:(-1,0,0) 3:(0,1,0) 4:(0,-1,0) 5:(0,0,1) 6:(0,0,-1)
// 7:(1,1,0) 8:(-1,-1,0) 9:(1,0,1) 10:(-1,0,-1) 11:(0,1,1) 12:(0,-1,-1)
// 13:(1,-1,0) 14:(-1,1,0) 15:(1,0,-1) 16:(-1,0,1) 17:(0,1,-1) 18:(0,-1,1)
const W: readonly number[];                      // 1/3, 1/18 for 1..6, 1/36 for 7..18
function wgslConstants(): string                 // WGSL `const` arrays for C and W
// units.ts
const AIR_NU = 1.5e-5;
interface Units { dx: number; dt: number; uScale: number; tau0: number; stepsPerSecond: number }
function makeUnits(dx: number, uMaxPhys = 5, uMaxLat = 0.1): Units
// boundaries.ts
function windVectorPlan(fromDeg: number, northAngleDeg: number): [number, number]  // unit vector, plan axes
function assignWindBoundaries(g: Grid, dirPlan: [number, number]): Uint32Array     // changed indices
```

`windVectorPlan`: plan-right has bearing β+90 and plan-down has bearing β+180, where β = `northAngleDeg`. The wind blows toward φ = fromDeg + 180. Then `ux = cos(φ − (β+90))` and `uy = cos(φ − (β+180))`, in degrees.

`assignWindBoundaries`: a side face is INLET when `dot(dirPlan, inwardNormal) > −0.01`, otherwise OUTLET. An edge cell on two faces is INLET if either face is. Only side cells with `1 ≤ k ≤ nz−2` change.

- [ ] **Step 1: Write the failing tests.**
```ts
test('opposites: C[i+1] = -C[i] for odd i')
test('moments: sum W = 1; sum W c_a c_b = delta_ab/3')
test('makeUnits(0.1): dt 0.002, uScale 50, stepsPerSecond 500, tau0 ≈ 0.500009')
test('wind from 225 (SW), north 180 -> [-0.7071, 0.7071]')
test('wind from 45 (NE) -> [0.7071, -0.7071]')
test('wind from 180 (S) -> [0, 1]')
test('SW wind: x=nx-1 face and y=0 face INLET, x=0 and y=ny-1 OUTLET')
test('pure S wind: y=0 face INLET, y=ny-1 OUTLET, x faces INLET (tangential)')
test('slab layers k=0, nz-1 never change')
```

- [ ] **Step 2: Run `npx vitest run tests/unit/sim-pure.test.ts`.** Expected: FAIL.

- [ ] **Step 3: Implement the three modules.** `tau0 = 0.5 + 3·AIR_NU·dt/dx²`; `uScale = dx/dt` (m/s per lattice unit).

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Add lattice constants, units and wind boundaries"`

---

### Task 5: LBM core kernel with GPU test harness

**Files:**
- Create: `src/sim/lbm.wgsl`, `src/sim/lbm.ts`, `playwright.config.ts`, `tests/gpu/harness.html`, `tests/gpu/harness.ts`, `tests/gpu/solver.spec.ts`

**Interfaces:**
- Consumes: `Grid`, `CellType`, `idx` (Task 3); `Units`, `wgslConstants`, `C`, `W` (Task 4).
- Produces:
```ts
interface SolverParams { units: Units; cs?: number /* default 0.16 */; tau0?: number /* override */;
  wrap?: boolean /* periodic indexing, tests only */; bodyForce?: [number, number, number] /* lattice */ }
class LbmSolver {
  static create(device: GPUDevice, grid: Grid, params: SolverParams): Promise<LbmSolver>
  readonly grid: Grid
  readonly fieldBuffer: GPUBuffer     // vec4<f32> per cell (ux, uy, uz, rho), lattice units, latest step
  get t(): number
  step(n: number): void               // encodes n steps in one submit
  readField(): Promise<Float32Array>  // 4 floats per cell
  readSlice(k: number): Promise<Float32Array>   // nx*ny*4
  readCells(indices: Uint32Array): Promise<Float32Array>  // 4 per index, via gather kernel
  reset(): void                       // all FLUID/boundary cells to rest equilibrium rho=1, t=0
}
// harness.ts exposes window.gpuTests: Record<string, (opts?: any) => Promise<object>>
```

Kernel decisions (not determined by the tests):
- Populations are stored SoA as `F[i*N + n]`, keeping the **shifted** value `f_i − w_i` (fp32 accuracy near ρ = 1). One buffer (esoteric-pull), about 60 MB at 10 cm. Request `maxStorageBufferBindingSize` and `maxBufferSize` from the adapter. The field is double-buffered (`fieldPrev` / `fieldNext`), swapped every step.
- Workgroup size 64, linear cell index, 1D dispatch (12 369 groups at 10 cm). Neighbour `j_i = n + C[i]`. Indices are not wrapped unless `wrap` is set. Out-of-range neighbours are skipped for both load and store; only boundary-layer cells can reach them.
- Esoteric pull, for each odd i and its pair i+1, with `even = t % 2 == 0`:
```
load:  f[0] = F[n,0]
       f[i]   = even ? F[n, i+1]   : F[n, i]
       f[i+1] = even ? F[j_i, i]   : F[j_i, i+1]
       // source SOLID (j_i for f[i+1]; n−C[i] for f[i]): read the OTHER slot of the same pair
       // (flip parity) — that is the population this cell sent there last step (halfway bounce-back).
store: F[n,0] = f[0]
       even ? (F[j_i, i] = f[i];   F[n, i+1] = f[i+1])
            : (F[j_i, i+1] = f[i]; F[n, i]   = f[i+1])
```
- FLUID cells: load, then compute moments with the Guo half-force `u = (Σ f c + F/2)/ρ`. Next, `Q = sqrt(Σ_ab Π_ab²)` with `Π = Σ c c (f − feq)`, and `τ = (τ0 + sqrt(τ0² + 18·√2·Cs²·Q/ρ))/2`. Collide with BGK plus the Guo source `(1 − 1/(2τ))·w_i·[(c−u)/cs² + (c·u)c/cs⁴]·F`. Then store and write `fieldNext`.
- SOLID cells return immediately.
- Boundary cells (INLET, OUTLET, SLIP) are Task 6. Here they behave as FLUID.

- [ ] **Step 1: Playwright config.** Use `testDir: tests`, `use: { channel: 'chrome', headless: true, launchOptions: { args: ['--enable-unsafe-webgpu'] } }`, `timeout: 180_000`, and `webServer: { command: 'npx vite --port 5179 --strictPort', port: 5179, reuseExistingServer: true }`. Run `npx playwright install chrome` only if Chrome is not found (it is installed).

- [ ] **Step 2: Write the failing tests** in `solver.spec.ts`. Each one opens `/tests/gpu/harness.html` and calls `page.evaluate(() => gpuTests.X())`.
```ts
test('adapter available')                 // gpuTests.adapter() -> { ok: true }
test('rest: 1000 steps on flat grid, no wind', ...)
  // r = await gpuTests.rest(); expect(r.maxSpeed).toBeLessThan(1e-6); expect(r.massDrift).toBeLessThan(1e-5)
test('poiseuille: plates profile within 5%', ...)
  // flow between two plates (the spec says duct; plates have an exact closed-form profile, same check of viscosity + walls)
  // grid 4 x 4 x 34, SOLID at k=0 and k=33, wrap: true, tau0 0.8, cs 0, bodyForce [1e-6,0,0], 20000 steps
  // analytic u(z) = F/(2ν) (z-0.5)(32.5-z), ν = (tau0-0.5)/3, z = cell index
  // expect(r.maxRelError).toBeLessThan(0.05)
```
`massDrift` = |Σρ(t) − Σρ(0)| / Σρ(0), summed in Float64 over FLUID cells.

- [ ] **Step 3: Run `npm run test:gpu`.** Expected: FAIL (harness functions missing).

- [ ] **Step 4: Implement `lbm.wgsl`, `lbm.ts` and the harness functions `adapter`, `rest` and `poiseuille`.** Prepend `wgslConstants()` to the shader source at load time.

- [ ] **Step 5: Run `npm run test:gpu`.** Expected: 3 PASS. If the Poiseuille test fails, suspect the bounce-back parity rule first. Check it on a 1-cell-thick wall with a single moving population.

- [ ] **Step 6: Commit.** `git add -A && git commit -m "Add D3Q19 esoteric-pull LBM core with GPU tests"`

---

### Task 6: Wind boundaries and opening toggles on the GPU

**Files:**
- Modify: `src/sim/lbm.wgsl`, `src/sim/lbm.ts`, `tests/gpu/harness.ts`, `tests/gpu/solver.spec.ts`

**Interfaces:**
- Consumes: `assignWindBoundaries`, `windVectorPlan`, `makeUnits` (Task 4); `setOpening` (Task 3).
- Produces (added to `LbmSolver`):
```ts
setWind(uLattice: [number, number, number]): void    // uniform; caller also runs assignWindBoundaries + setCellTypes
setCellTypes(indices: Uint32Array, types: Uint8Array): void   // uploads types, runs reinitCells on them
```

Boundary cells skip load and collision. They set `feq(ρ_b, u_b)` and store it with the normal store pattern. Their source is `m` = the nearest interior cell (`clamp` each index into `[1, n−2]`), read from `fieldPrev`:
- **INLET:** `ρ_b = ρ(m)`, `u_b = wind`.
- **OUTLET:** `ρ_b = 1`, `u_b = u(m)`.
- **SLIP:** `ρ_b = ρ(m)`, `u_b = (ux(m), uy(m), 0)`.

`reinitCells` runs for each changed cell n. `ρ̄` is the mean `ρ` of its FLUID neighbours in `fieldPrev` (1 if there are none). It writes shifted equilibrium-at-rest `w_k·(ρ̄ − 1)` into all of `F[n, 0..18]` and into `F[j_i, i]`, `F[j_i, i+1]` for odd i, and sets `fieldPrev[n] = fieldNext[n] = (0, 0, 0, ρ̄)`.

- [ ] **Step 1: Write the failing tests.**
```ts
test('stability: 3 m/s SW, all open, 60 s simulated (30000 steps): no NaN/Inf')
  // r.nonFinite === 0; r.maxSpeedMs < 15
test('wind reaches indoors: after 5 s of SW 2.5 m/s, mean speed in bed2 at k=11 > 0.05 m/s')
test('toggleStorm: toggle every opening 20 times over 2000 steps under 2.5 m/s', ...)
  // r.nonFinite === 0; r.massDrift < 0.02
test('wind direction change mid-run (225 -> 45 at step 2000), 2000 more steps: finite')
test('rest still passes with boundaries active (wind 0)')
```

- [ ] **Step 2: Run `npm run test:gpu`.** Expected: the new tests FAIL.

- [ ] **Step 3: Implement the boundary branch, `setWind`, `setCellTypes` and `reinitCells`.** Then add harness functions `stability`, `indoorWind`, `toggleStorm` and `windChange`.

- [ ] **Step 4: Run `npm run test:gpu`.** Expected: all PASS. Record the runtime of the 30 000-step test. If it took more than 60 s (under 1× real time), note it for Task 9.

- [ ] **Step 5: Commit.** `git commit -am "Add wind boundaries and runtime opening toggles"`

---

### Task 7: Room stats and flux balance

**Files:**
- Create: `src/sim/stats.ts`
- Modify: `tests/gpu/harness.ts`, `tests/gpu/solver.spec.ts`
- Test: `tests/unit/stats.test.ts`

**Interfaces:**
- Consumes: `Grid`, `openingCells`, `cellCenter` (Task 3); `Units` (Task 4); `LbmSolver.readCells`, `readSlice` (Task 5).
- Produces:
```ts
interface FluxSample { opening: number; cells: Uint32Array; normal: [number, number, number] } // unit, rooms[0] -> rooms[1]
interface RoomStat { roomId: string; meanSpeed: number; ach: number; rating: 'stuffy' | 'ok' | 'breezy' }
function buildFluxSamples(plan: Floorplan, g: Grid): FluxSample[]
function sampleIndices(samples: FluxSample[]): Uint32Array          // concatenated, for readCells
function openingFlows(samples: FluxSample[], gathered: Float32Array, u: Units): Float64Array // m³/s, + = rooms[0]→rooms[1]
function roomStats(plan: Floorplan, g: Grid, flows: Float64Array, slice: Float32Array, k: number, u: Units): RoomStat[]
```

- **Samples:** each opening's sample is the middle layer of its cells across the wall thickness. The normal is the wall's perpendicular, oriented toward `rooms[1]`: test a point 0.3 m off the wall centre with `pointInPolygon`. "outside" means the point is in no room.
- **Flow:** `Σ ρ·(u·n)·uScale·dx²` over the sample's cells; closed cells contribute 0.
- **Room inflow:** the sum over openings touching the room of `max(0, flow into the room)`.
- **ACH:** `inflow·3600 / (polygonArea · ceiling)`.
- **Mean speed:** average `|u|·uScale` over the room's FLUID cells in the slice.

- [ ] **Step 1: Write the failing unit tests** with a synthetic 2-room plan and a hand-built `gathered` array.
```ts
test('sample normal points from rooms[0] to rooms[1]')
test('uniform 1 m/s through a 1 m^2 open opening -> flow ≈ 1 m³/s')
test('closed opening flow is 0')
test('ACH = inflow*3600/volume; rating thresholds 5 and 20')
test('meanSpeed ignores SOLID cells')
```
Add the GPU test:
```ts
test('flux balance: SW 2.5 m/s, all open, 20 s spin-up: |net into flat| / total inflow < 0.05')
```

- [ ] **Step 2: Run `npx vitest run tests/unit/stats.test.ts`.** Expected: FAIL.

- [ ] **Step 3: Implement `stats.ts` and the harness function `fluxBalance`.**

- [ ] **Step 4: Run `npx vitest run` and `npm run test:gpu`.** Expected: all PASS.

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Add per-opening flux and room ACH stats"`

---

### Task 8: Fans

**Files:**
- Create: `src/sim/fans.ts`
- Modify: `src/sim/lbm.wgsl`, `src/sim/lbm.ts`, `tests/gpu/harness.ts`, `tests/gpu/solver.spec.ts`
- Test: `tests/unit/fans.test.ts`

**Interfaces:**
- Consumes: `Grid`, `Opening`, `Units`.
- Produces:
```ts
type FanKind = 'standing' | 'ceiling' | 'window';
interface Fan { id: string; kind: FanKind; pos: [number, number, number]; dir: [number, number, number];
  level: 0 | 1 | 2 | 3; openingId?: string }     // plan metres; dir is unit
interface FanGpu { center: [number, number, number]; normal: [number, number, number]; radius: number; force: number } // cell units
const FAN_FORCE: readonly [0, number, number, number];  // [0, 4.5e-4, 1.25e-3, 2.45e-3] lattice force density
function makeFan(kind: FanKind, at: [number, number], plan: Floorplan, openingId?: string): Fan
function fanToGpu(f: Fan, g: Grid): FanGpu
// LbmSolver:
setFans(fans: FanGpu[]): void   // at most 16; extra fans throw
```

- **Kinds:**
  - Standing: Ø0.4 m, hub at 1.0 m, horizontal direction.
  - Ceiling: Ø1.2 m at 2.3 m, `dir = (0, 0, −1)`.
  - Window: centred on the opening; diameter `min(width, head − sill)`; direction is the opening normal (inward by default).
- **`FAN_FORCE` values** come from actuator-disc theory: `u ≈ sqrt(2f)` for a 1-cell disc, targeting 1.5, 2.5 and 3.5 m/s.
- **In the kernel:** a FLUID cell gets force `force·normal` when it is within `radius` of the disc axis and within 0.5 cells of the disc plane. Skip the force if the pre-force `|u| > 0.15`.

- [ ] **Step 1: Write the failing tests.**
```ts
// unit
test('ceiling fan dir is (0,0,-1), hub 2.3 m, radius 6 cells at dx 0.1')
test('window fan sits at opening centre with radius from min(width, head - sill)')
test('fanToGpu converts plan metres to cell coordinates')
// gpu
test('fanJet: standing fan in still air, 10 s; speed 0.5 m ahead: L1 in [0.8,2.0], L3 in [2.5,4.5] m/s')
test('fanInWall: fan disc overlapping a wall, 2000 steps: finite, SOLID cells unchanged in field')
test('stability({wind: 5, fans: 3}): 5 m/s SW + 3 level-3 standing fans, 20 s: finite')
```

- [ ] **Step 2: Run the tests.** Expected: FAIL.

- [ ] **Step 3: Implement `fans.ts`, the fan uniform (16 × 2 vec4 + count) and the forcing in the kernel.** Fold fan force into the Task 5 force term.

- [ ] **Step 4: Run the tests.** Expected: PASS. If `fanJet` is out of range, scale `FAN_FORCE` and record the final values in the file's comment.

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Add fan body forcing"`

---

### Task 9: 3D scene, main loop, speed slice, GPU check and resolution fallback

**Files:**
- Create: `index.html`, `src/app.ts`, `src/gpu.ts`, `src/render/scene.ts`, `src/render/slice.ts`
- Test: `tests/unit/gpu.test.ts`, `tests/e2e/app.spec.ts`

**Interfaces:**
- Consumes: everything from `src/plan` and `src/sim`.
- Produces:
```ts
// gpu.ts
type GpuCheck = { ok: true } | { ok: false; reason: string };
function checkGpuSupport(adapter: GPUAdapter | null, cells: number): GpuCheck  // needs 19*4*cells bytes buffer
function chooseDx(measuredRealTime: number, override?: number): 0.1 | 0.125        // < 1 -> 0.125
// scene.ts
interface SceneHandles { renderer: WebGPURenderer; device: GPUDevice; scene: Scene; camera: PerspectiveCamera;
  setView(v: 'top' | 'isoNE' | 'isoSW' | 'front'): void;
  setOpeningVisual(o: number, open: boolean): void;
  pickOpening(ev: PointerEvent): number | null;  // opening index
  pickFloor(ev: PointerEvent): [number, number] | null }  // plan metres
function createScene(canvas: HTMLCanvasElement, plan: Floorplan, g: Grid): Promise<SceneHandles>
// slice.ts
function createSlice(scene: Scene, g: Grid): { setHeight(z: number): void; update(data: Float32Array, uScale: number): void; mesh: Mesh }
function speedColor(ms: number): [number, number, number]   // 0 -> blue, >= 2 m/s -> red
```

- **Scene:**
  - World mapping: plan x → three x, plan y → three −z, height → three y, so the view is not mirrored.
  - Walls: an InstancedMesh of SOLID wall cells for `1 ≤ k ≤ nz−2`, semi-transparent (opacity 0.35), with structural cells darker.
  - Openings: an InstancedMesh per opening cell, green when open and red when closed.
  - No ceiling. OrbitControls.
  - The solver runs on `renderer.backend.device` after `await renderer.init()`.
- **Main loop:** each frame, `steps = min(64, round(speedFactor · stepsPerSecond · frameDt))`; read the slice every 100 ms.
- **Startup benchmark:** 200 steps timed with `onSubmittedWorkDone`. `chooseDx` picks the resolution; a `?dx=0.1` URL parameter overrides it. If the result is 0.125, rebuild the grid and solver.
- If `checkGpuSupport` fails, show the reason in a full-page message.

- [ ] **Step 1: Write the failing tests.**
```ts
// unit
test('checkGpuSupport(null) -> ok false, reason mentions WebGPU')
test('checkGpuSupport rejects adapter whose maxStorageBufferBindingSize < 19*4*cells')
test('chooseDx(0.8) = 0.125; chooseDx(1.3) = 0.1; chooseDx(0.5, 0.1) = 0.1')
test('speedColor(0) is blue-dominant, speedColor(3) is red-dominant')
// e2e
test('app loads: canvas present, no console errors, MLUPS readout > 0 within 10 s')
```

- [ ] **Step 2: Run the tests.** Expected: FAIL.

- [ ] **Step 3: Implement `gpu.ts`, `scene.ts`, `slice.ts`, `app.ts` and `index.html`.** At this point the wind is fixed at SW 2.5 m/s; the UI comes in Task 10.

- [ ] **Step 4: Run the tests.** Expected: PASS. Open the app with `npm run dev` and screenshot it. The slice should show flow entering through the south and west openings.

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Add 3D scene, speed slice and main loop"`

---

### Task 10: Control panel: wind, openings, room stats, sim controls, labels

**Files:**
- Create: `src/ui/scenario.ts`, `src/ui/panel.ts`, `src/ui/compass.ts`, `src/ui/openings.ts`, `src/ui/statsTable.ts`, `src/ui/simControls.ts`, `src/render/labels.ts`
- Modify: `src/app.ts`, `tests/e2e/app.spec.ts`
- Test: `tests/unit/scenario.test.ts`

**Interfaces:**
- Produces:
```ts
interface Scenario { windFromDeg: number; windSpeed: number; open: Record<string, boolean>; fans: Fan[] }
function defaultScenario(plan: Floorplan): Scenario   // SW preset, initiallyOpen states, no fans
const WIND_PRESETS: { sw: { fromDeg: 225, speed: 2.5 }; ne: { fromDeg: 45, speed: 3 }; calm: { speed: 0.3 } };
function openingPreset(plan: Floorplan, s: Scenario, p: 'allOpen' | 'allClosed' | 'night'): Scenario
// night: D-MB, D-B2, D-B3 closed; W-MB-S, W-MB-E, W-B2-S, W-B3-S open; others unchanged
function applyScenario(s: Scenario, prev: Scenario | null): void   // in app.ts: diffs and calls solver setters
```

UI elements:
- **Compass dial:** drag to set "from" degrees, with N drawn at true north.
- **Wind:** speed slider 0–5, step 0.1; preset buttons.
- **Openings:** checklist grouped by room; clicking an opening in 3D toggles it (via `pickOpening`).
- **Slice:** height buttons 0.5 / 1.1 / 1.6 plus a draggable height slider.
- **Stats table:** refreshed every 500 ms from `roomStats`, using `readCells(sampleIndices)` and the 1.1 m slice.
- **Labels:** DOM elements projected to room centroids, tinted by rating.
- **Sim controls:** play/pause, speed 0.25×/0.5×/1×/2×/4×, Reset, plus an MLUPS and real-time-factor readout.

- [ ] **Step 1: Write the failing tests.**
```ts
// unit
test('defaultScenario: SW 225/2.5, shelter and baths closed, no fans')
test('night preset closes bedroom doors, opens bedroom windows, leaves living alone')
test('calm preset changes speed only')
// e2e
test('NE preset button sets dial to 45 and speed 3')
test('unticking W-LD-W in checklist turns its 3D cells red (setOpeningVisual called) and updates stats within 2 s')
test('stats table has one row per room (10) with ACH numbers')
```

- [ ] **Step 2: Run the tests.** Expected: FAIL.

- [ ] **Step 3: Implement the modules above.** Use plain DOM, no framework.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Add control panel, room stats table and labels"`

---

### Task 11: Particles and arrow glyphs

**Files:**
- Create: `src/render/particles.ts`, `src/render/glyphs.ts`
- Modify: `src/app.ts`, `src/ui/panel.ts`, `tests/e2e/app.spec.ts`

**Interfaces:**
- Consumes: `LbmSolver.fieldBuffer`, `device`, `Grid`, `openingCells`.
- Produces:
```ts
function createParticles(h: SceneHandles, solver: LbmSolver, count = 20000):
  { advance(steps: number): void; seedEverywhere(): void; seedFromOpening(o: number): void; setVisible(v: boolean): void }
function createGlyphs(scene: Scene, g: Grid, spacing = 0.5):
  { update(slice: Float32Array, z: number, uScale: number): void; setVisible(v: boolean): void }
```

- **Particle storage:** positions are `vec4 (x, y, z, age)` in cell units, held in a Three `StorageInstancedBufferAttribute`. The advect compute pass gets its `GPUBuffer` via `renderer.backend.get(attr).buffer` after the first render. If that internal is unavailable in the pinned Three version, read back positions every frame instead (320 KB) and note this in the commit.
- **Advection:** trilinear `u` from `fieldBuffer`; `pos += u · steps`.
- **Respawn:** when age exceeds 600 frames, the particle enters a SOLID cell, or it leaves the domain. It respawns at a random cell from an uploaded seed list: indoor FLUID cells for "everywhere", or the opening's cells for "from opening".
- **Rendering:** each particle is a streak segment from `pos` to `pos − u·k`, where `k` gives about 0.3 m at 2 m/s, coloured by `speedColor`.
- **Glyphs:** an InstancedMesh of cones every 0.5 m on the slice plane, oriented and scaled by the slice velocity, hidden in SOLID cells.

- [ ] **Step 1: Write the failing e2e test.**
```ts
test('particles toggle on, seed from W-B2-S: after 5 s under SW wind, mean particle y increased (moved north)')
// expose window.__debug.particleStats() -> { meanY, count }
test('glyph toggle shows instanced mesh with count > 0')
```

- [ ] **Step 2: Run `npm run test:e2e`.** Expected: FAIL.

- [ ] **Step 3: Implement both modules and the panel toggles** ("Smoke": everywhere / from selected opening; "Arrows").

- [ ] **Step 4: Run `npm run test:e2e`.** Expected: PASS.

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Add particle streaks and arrow glyphs"`

---

### Task 12: Fan placement UI

**Files:**
- Create: `src/ui/fans.ts`
- Modify: `src/app.ts`, `src/render/scene.ts` (fan meshes and gizmo), `tests/e2e/app.spec.ts`
- Test: `tests/unit/fans-ui.test.ts`

**Interfaces:**
- Consumes: `makeFan`, `fanToGpu`, `LbmSolver.setFans`, `SceneHandles.pickFloor`, `Scenario`.
- Produces:
```ts
function canPlaceFan(kind: FanKind, at: [number, number], plan: Floorplan, g: Grid): { ok: true } | { ok: false; reason: string }
// ok only if the hub cell is FLUID with roomId != 0; at most 16 fans
function yawToDir(yawDeg: number, tiltDeg: number): [number, number, number]
```

Interaction flow:
1. Press "Add fan" and pick a type. Window fans pick an opening from a dropdown instead of the floor.
2. Click the floor to place the fan. If `canPlaceFan` fails, show `reason` as a toast.
3. Fan meshes: a disc plus a direction arrow. Dragging the arrow tip sets the yaw.
4. The panel lists fans with type, speed 0–3, a tilt slider (−45° to 45°, standing fans only) and Delete.
5. Every change goes through `applyScenario`.

- [ ] **Step 1: Write the failing tests.**
```ts
// unit
test('canPlaceFan rejects a point in the margin (outside)')
test('canPlaceFan rejects a point on a wall centreline')
test('canPlaceFan accepts living_dining centroid; rejects the 17th fan')
test('yawToDir(0, 0) = [1, 0, 0]; yawToDir(90, 0) = [0, 1, 0]')
// e2e
test('add standing fan in living room at level 3: panel lists it, speed near it rises above 1 m/s within 10 s')
```

- [ ] **Step 2: Run the tests.** Expected: FAIL.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Add fan placement and editing"`

---

### Task 13: URL scenario state and A/B slots

**Files:**
- Modify: `src/ui/scenario.ts`, `src/ui/panel.ts`, `src/app.ts`, `tests/unit/scenario.test.ts`, `tests/e2e/app.spec.ts`

**Interfaces:**
- Produces:
```ts
function encodeScenario(s: Scenario): string                          // URL-safe base64 of compact JSON
function decodeScenario(hash: string, plan: Floorplan): Scenario      // never throws; invalid fields -> defaults
function createSlots(): { save(slot: 'A' | 'B', s: Scenario): void; load(slot: 'A' | 'B'): Scenario | null; swap(current: 'A' | 'B'): 'A' | 'B' }
```

- **Hash updates:** `location.hash` is updated with `history.replaceState`, debounced to 300 ms, on every scenario change.
- **On load:** the app decodes the hash.
- **A/B slots:** kept in memory and also encoded into the hash as `#s=…&a=…&b=…`.

- [ ] **Step 1: Write the failing tests.**
```ts
test('round trip: decode(encode(s)) deep-equals s (with 2 fans)')
test('garbage hash -> defaultScenario')
test('unknown opening id ignored; known ones applied')
test('windSpeed 99 clamped to 5; windFromDeg -30 -> 330; fan level 7 -> fan dropped')
test('fan with pos outside the flat dropped')
// e2e
test('reloading the page restores a toggled window and wind preset')
test('save A, change wind, save B, swap -> wind returns to A value')
```

- [ ] **Step 2: Run the tests.** Expected: FAIL.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Persist scenario in URL with A/B slots"`

---

### Task 14: Visual check and performance report

**Files:**
- Create: `tests/e2e/visual.spec.ts`, `docs/results.md`

- [ ] **Step 1: Write `visual.spec.ts`.** For each of the SW and NE presets: load the app, run 20 simulated seconds, set the slice to 1.1 m with the top view, and screenshot to `test-results/visual-<preset>.png`. Assert from `openingFlows`:
  - SW: `W-B2-S` and `W-LD-W` flow inward; `D-MAIN` or `G-YARD` flows outward.
  - NE: `D-MAIN` or `G-YARD` flows inward.

- [ ] **Step 2: Run `npx playwright test tests/e2e/visual.spec.ts`.** Expected: PASS. Inspect both screenshots.

- [ ] **Step 3: Run the full suite:** `npx vitest run && npm run test:gpu && npm run test:e2e`. Expected: all PASS.

- [ ] **Step 4: Write `docs/results.md`.** Record MLUPS and the real-time factor at 10 cm, the chosen `dx`, the final `FAN_FORCE` values, and the per-room ACH table for both presets. Screenshots stay in `test-results/` (git-ignored).

- [ ] **Step 5: Commit.** `git add -A && git commit -m "Add visual checks and results"`
