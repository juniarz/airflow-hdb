# HDB Airflow Simulator, Phase 2: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Apply the owner's floorplan corrections. Add performance controls, a wall-mounted aircon with a cool-air tracer, and a fast top-down 2D solver.

**Architecture:** This extends the existing app on branch `feat/airflow-sim`. The plan data changes in `floorplan.json`, plus a panel-expansion helper. A new `src/sim2d/` module mirrors `src/sim/` for D2Q9. The tracer is a separate WGSL pass that reads the LBM field. App rebuild logic is centralised so that resolution, margin and mode switches all go through one path.

**Tech Stack:** Unchanged: Vite, TypeScript, three 0.187 WebGPU, WGSL, Vitest, Playwright with Chrome.

**Spec:** `docs/superpowers/specs/2026-11-29-hdb-airflow-phase2-design.md`, on top of `docs/superpowers/specs/2026-11-29-hdb-airflow-design.md`.

## Global Constraints

- Every Phase 1 global constraint still holds (see `docs/superpowers/plans/2026-11-29-hdb-airflow.md`), except where the Phase 2 spec overrides it.
- **Panel ids** are `<parent>-<n>`, with n starting at 1 from the wall's `a` end.
  - W-MB-S and W-LD-S have 4 panels.
  - W-B2-S, W-B3-S and G-YARD have 3 panels.
  - W-MB-E and W-LD-W are removed.
  - G-YARD becomes a window with sill 1.2 m, head 2.1 m and openFraction 0.9.
- **Aircon:** hub height 2.2 m, outlet 0.8 m wide, tilted 30° downward, Low/Med/High at about 1.5/2.5/3.5 m/s measured 0.5 m ahead.
- **Tracer:** c ∈ [0, 1]. Source cells are set to 1. Boundaries, the sponge and SOLID cells go to 0. No buoyancy.
- **2D:** D2Q9 at default 5 cm and default height 1.1 m. ACH is hidden in 2D.
- **Performance presets:**

  | Preset | Resolution | Margin | Particles |
  |---|---|---|---|
  | Low | 20 cm | 3 m | 5k |
  | Medium | 12.5 cm | 6 m | 20k |
  | High | 10 cm | 6 m | 40k |

  - Resolution options: Auto, 10, 12.5, 15 or 20 cm.
  - Margin: 3 or 6 m.
  - Particles: 0–50k.
  - Performance settings are saved in the URL hash as `p=`.
- **Repository rules:**
  - Never commit `reference/`, `debug/plan-ref.png` or `.superpowers/`.
  - Never use `pkill` or `killall`.
  - Use explicit `git add` paths.

- **Testing cadence (user request):** during each task run only vitest, tsc and the new or changed GPU/e2e tests (`-g`). The full `test:gpu` and `test:e2e` suites run once, after all tasks are complete, before the final review.

## Review Focus

1. **Old URLs** with removed or unsplit window ids must load without crashing, falling back to defaults. Owner: Task 15.
2. **Rebuild while things are in flight.** A rebuild (resolution, margin or 2D/3D switch) while readbacks or GPU batches are still running must not throw or leak. Owner: Task 16.
3. **Tracer stability.** The tracer must never go outside [0, 1] or become NaN at 5 m/s wind with aircon High. Owner: Task 18.
4. **2D height inside a window band.** At a 2D height that is inside some windows' sill-to-head band but not others, only the matching windows are open. Owner: Task 19.
5. **Low preset (20 cm).** It must keep every wall and door, and every door must stay toggleable. Owner: Task 16, which reuses the final-review voxel tests at dx 0.2.

---

### Task 15: Floorplan corrections and panel UI

**Files:** `src/plan/floorplan.json`, `src/ui/openings.ts`, `src/ui/scenario.ts` (presets), `tests/unit/floorplan.test.ts`, `tests/unit/scenario.test.ts`, `tests/e2e/*` (any that reference changed ids), `tests/gpu/*` (any that reference changed ids), `docs/results.md`

**Interfaces:**
- Produces: the new opening ids.
- Produces: `windowGroup(id): string`, which strips the `-n` suffix. Used to group panels in the checklist and in presets.

- [ ] **Step 1. Update the tests first.**
  - Assert that W-MB-E and W-LD-W are absent.
  - Assert the panel ids exist with the counts above, and that the panels of each window tile the original span (the widths sum to the parent width within 1e-6, contiguous, ordered).
  - Assert G-YARD panels are `window` with sill 1.2, head 2.1 and openFraction 0.9.
  - Assert the Night preset closes D-MB, D-B2 and D-B3, opens every panel of W-MB-S, W-B2-S and W-B3-S, and leaves everything else unchanged.
  - At dx ∈ {0.1, 0.125, 0.2}: every opening has at least 1 cell, and D-MB separates main_bed from the corridor.
  - Run them and confirm they FAIL.
- [ ] **Step 2. Edit `floorplan.json`.** Replace each parent window with its panels and remove the two windows. Keep each parent's original span, taken from the current file.
- [ ] **Step 3. Update the UI.**
  - Openings checklist: each window gets a header row with a tri-state tick box, and its panels are listed underneath.
  - Presets use `windowGroup`.
  - Fix any e2e or GPU tests that reference the old ids. Use the nearest panel equivalents, for example `W-B2-S-2` for "smoke from W-B2-S". Do not weaken any assertions.
  - Remove references to W-LD-W from the SW visual test. Assert instead that the W-LD-S panels or the bedroom panels flow inward. If a direction assertion now fails because the geometry really changed, report it; do not weaken it.
- [ ] **Step 4. Verify.** Run vitest, test:e2e, test:gpu and tsc.
- [ ] **Step 5. Overlay checkpoint.** Regenerate the overlay screenshot (`debug/overlay.html`) and a screenshot of the 3D app at 12.5 cm showing D-MB. Save both to the SDD workspace. **Human checkpoint:** the controller shows them to the user.
- [ ] **Step 6. Refresh `docs/results.md`** numbers using the visual e2e run.
- [ ] **Step 7. Commit** with the message "Apply owner floorplan corrections: window panels, removed windows, G-YARD window".

### Task 16: Performance controls and a single rebuild path

**Files:** `src/app.ts`, `src/config.ts`, `src/ui/perfPanel.ts` (new), `src/ui/scenario.ts` (perf encode/decode), `tests/unit/perf.test.ts`, `tests/e2e/perf.spec.ts`

**Interfaces:**
- Produces:
  ```ts
  interface PerfSettings {
    resolution: 'auto' | 0.1 | 0.125 | 0.15 | 0.2;
    margin: 3 | 6;
    particles: number;   // 0–50000
    res2d: 0.025 | 0.05 | 0.1;
  }
  ```
- Produces: `PERF_PRESETS: Record<'low' | 'medium' | 'high', PerfSettings>`.
- Produces: `encodePerf` and `decodePerf`. `decodePerf` never throws; values are clamped or snapped to the allowed sets.
- Produces, in app.ts: `rebuild(reason)`. It does all of the following in order:
  1. pause the loop;
  2. wait until no batches or readbacks are in flight;
  3. destroy the solver, particles and stats buffers;
  4. voxelize at the new dx and margin;
  5. create the solver and scene geometry;
  6. re-apply the scenario with `force`;
  7. resume.
- Task 19's 2D/3D switch reuses `rebuild`.

- [ ] **Step 1. Write failing tests.**
  - Unit: `decodePerf` on garbage, out-of-range values and a round trip; the preset values; `voxelize` at dx 0.15 and 0.2 with margins 3 and 6 builds, and every door still separates its rooms (reuse the final-review helper).
  - e2e: choose Low, then check the HUD shows dx 20 cm, the scenario survives (a closed window stays closed) and MLUPS > 0; choose High, then check the HUD shows 10 cm; set particles to 0, then check `particleStats().count` is 0.
- [ ] **Step 2. Implement `perfPanel.ts`:** preset buttons, a resolution select, margin buttons, a particles slider and a 2D resolution select (enabled in 2D mode only after Task 19; disabled until then).
- [ ] **Step 3. Implement `rebuild`.**
  - Auto resolution keeps today's benchmark behaviour.
  - Store perf settings in the hash as `p=`, and load them before the first build.
- [ ] **Step 4. Verify and commit** with the message "Add performance presets and rebuild path".

### Task 17: Aircon jet

**Files:** `src/sim/fans.ts`, `src/ui/fans.ts`, `src/ui/fansPanel.ts`, `src/render/scene.ts` (aircon mesh), `src/sim/lbm.wgsl` (rectangular disc support if needed), `tests/unit/fans.test.ts`, `tests/gpu/*`

**Interfaces:**
- `FanKind` gains `'aircon'`.
- `makeFan('aircon', at, plan)` snaps to the nearest interior wall face within 0.5 m of the room-side point `at`.
  - Hub: 0.15 m into the room, at z = 2.2.
  - dir: the inward normal rotated 30° down.
  - `width` 0.8, `height` 0.15.
- `canPlaceFan('aircon', …)` requires a wall within 0.5 m and a hub cell that is FLUID and indoor.
- `fanToGpu` needs rectangle support.
  - Extend `FanGpu` with an optional `halfWidth` and `halfHeight`, plus a `tangent` vector.
  - The kernel tests the rectangle when `halfWidth > 0`, otherwise the disc.
  - Keep the uniform at 2 × vec4 per fan if possible, otherwise 3 × vec4. Document the layout.
- `AIRCON_FORCE` levels 1–3 are calibrated by a GPU test.

- [ ] **Step 1. Write failing tests.**
  - Unit: snap-to-wall, dir tilt, `canPlaceFan` rules, and a URL round trip with an aircon.
  - GPU `airconJet`: in a closed room with no wind, after 10 s simulated, the speed 0.5 m along dir from the outlet lies in [0.8, 2.2], [1.5, 3.5] and [2.5, 4.5] m/s for Low, Med and High.
- [ ] **Step 2. Implement** the kernel rectangle, the fan kind, the panel option ("Aircon": click a wall inside a room) and the mesh (a white box on the wall).
- [ ] **Step 3. Verify and commit** with the message "Add wall-mounted aircon jet".

### Task 18: Cool-air tracer

**Files:** `src/sim/tracer.wgsl` (new), `src/sim/tracer.ts` (new), `src/app.ts`, `src/render/slice.ts` (cool overlay), `src/ui/statsTable.ts` (Cool % column), `src/sim/stats.ts` (`roomCool`), `tests/gpu/*`, `tests/unit/*`

**Interfaces:**
- Produces:
  ```ts
  class Tracer {
    static create(device, grid, solver): Promise<Tracer>;
    setSources(fans: FanGpu[]): void;         // aircon outlets only
    advance(simSeconds: number, units: Units): void;
    readSlice(k): Promise<Float32Array>;      // nx*ny
    reset(): void;
    destroy(): void;
  }
  ```
  - Storage: ping-pong f32 buffers.
- Produces: `roomCool(plan, g, cSlice, k): Record<roomId, number>`, the percentage per room.

Algorithm:
- Semi-Lagrangian backtrace: `x − u·Δt_cells`, with trilinear sampling of c from the previous buffer.
- Then apply diffusion D = 0.02 m²/s as one explicit 7-point step, clamped for stability.
- Set source cells to 1. Set SOLID cells to 0. Relax boundary and sponge cells toward 0, using σ from the sponge buffer.
- Clamp c to [0, 1].
- Substep so that |u|·Δt ≤ 1 cell.
- Read the current field buffer (it alternates by parity).

Steps:
- [ ] **Step 1. Write failing tests.**
  - GPU `coolRoom`: closed main_bed, aircon High, no wind, 30 s → main_bed Cool % > 50; bed2 (closed) < 1.
  - GPU `coolBounds`: SW 5 m/s, all open, aircon High in the living room, 20 s → every c is finite and within [0, 1].
  - Unit: `roomCool` masking.
- [ ] **Step 2. Implement the tracer and wire it in.**
  - The app advances the tracer after each completed batch's steps.
  - Add a slice overlay toggle, "Cool air", that blends blue by c.
  - Add a Cool % column and a label suffix.
  - Reset clears c.
  - Rebuild re-creates the tracer.
- [ ] **Step 3. Verify and commit** with the message "Add cool-air tracer".

### Task 19: Fast 2D solver core

**Files:** `src/sim2d/d2q9.ts`, `src/sim2d/rasterize2d.ts`, `src/sim2d/lbm2d.wgsl`, `src/sim2d/lbm2d.ts` (all new), `tests/unit/rasterize2d.test.ts`, `tests/gpu/solver2d.spec.ts`, harness additions

**Interfaces:**
- Produces:
  ```ts
  interface Grid2D {
    nx, ny, dx, margin, z: number;
    cellType: Uint8Array;
    roomId: Uint8Array;
    openingId: Uint16Array;
  }
  function rasterize2d(plan: Floorplan, dx: number, margin: number, z: number): Grid2D;
  function setOpening2d(g: Grid2D, plan, o, open): { indices, types };
  ```
  - Same rules as `voxelize` at a single height, including the thin-wall minimum layer.
- Produces `LbmSolver2D` with the same public API shape as `LbmSolver`:
  - `create(device, grid2d, params)`
  - `step`, `setWind`, `setCellTypes`, `setFans`
  - `readField` (vec4 per cell: ux, uy, 0, ρ)
  - `readCells`, `reset`, `destroy`, `t`
  - `fieldBuffer`
  - D2Q9 with esoteric-pull, BGK + Smagorinsky (Cs 0.16), Guo forcing, INLET/OUTLET boundaries, a 1.5 m sponge and a 4 s wind ramp.
  - Fans are line segments across their diameter or width at hub position. Ceiling fans are skipped.
- `windVectorPlan` and `assignWindBoundaries` logic: reuse it, or add a 2D sibling.

- [ ] **Step 1. Write failing tests.**
  - Unit: at z = 1.1, a window with sill 1.0 is open and G-YARD (sill 1.2) is solid. At z = 1.6, G-YARD is open. Every door still separates its rooms at dx 0.05.
  - GPU:
    - rest at 2D: maxSpeed < 1e-6;
    - Poiseuille between two plates in 2D within 5%;
    - stability: SW 3 m/s, 60 s at 5 cm, finite;
    - SW visual-style: south openings at 1.1 m flow inward on average.
- [ ] **Step 2. Implement**, reusing the 3D kernel's structure.
- [ ] **Step 3. Verify and commit** with the message "Add D2Q9 2D solver".

### Task 20: 2D mode in the app

**Files:** `src/app.ts`, `src/render/scene.ts` (orthographic top view, 2D geometry), `src/render/slice.ts`, `src/render/particles.ts` (2D sampling path), `src/render/glyphs.ts`, `src/ui/panel.ts` (2D/3D switch, height select), `src/ui/statsTable.ts`, `src/sim/tracer.ts` (2D variant or a z-collapsed mode), `tests/e2e/mode2d.spec.ts`

**Requirements:**
- The 2D/3D switch goes through `rebuild`. The scenario and perf settings are kept, and the mode is stored in the `p=` hash.
- 2D view:
  - An orthographic top-down camera.
  - Walls drawn as flat dark cells. Openings drawn as coloured strips that can be clicked to toggle.
  - The slice fills the whole plane.
- Smoke and arrows work in 2D. Particles use 2D sampling.
- Cool air works in 2D. The tracer needs a 2D variant, or run it on nz = 1.
- Stats table in 2D: mean speed and Cool % only. Hide ACH and show the note "ACH needs 3D".
- The height select (0.5 / 1.1 / 1.6 m) rebuilds the 2D grid.
- Ceiling fans in 2D appear greyed in the list, with the note "not simulated in 2D".

- [ ] **Step 1. Write failing e2e tests.**
  - Switch to 2D: the HUD shows "2D" and dx 5 cm, MLUPS > 0, the scenario is kept, and the URL `p=` contains the mode.
  - Toggling an opening in 2D changes its visual.
  - Smoke from a W-B2-S panel moves north.
  - Switch back to 3D: the scene is restored.
- [ ] **Step 2. Implement.**
- [ ] **Step 3. Verify and commit** with the message "Add 2D mode".

### Task 21: Furniture blocks (execute after Task 18, before Task 19)

**Files:** `src/plan/furniture.ts` (new: Block type, presets, rasterise), `src/plan/compose.ts` (new: compose cell types from base + openings + furniture), `src/app.ts`, `src/ui/furniturePanel.ts` (new), `src/ui/scenario.ts` (encode/decode), `src/render/scene.ts` (block meshes, drag/rotate handles), `tests/unit/furniture.test.ts`, `tests/e2e/furniture.spec.ts`

**Interfaces:**
- Produces:
  ```ts
  interface Block {
    id: string;
    preset?: string;
    x: number; y: number;
    length: number; width: number; height: number;
    bottom: number;
    rotationDeg: number;
  }
  ```
- Produces: `FURNITURE_PRESETS` (values in spec §5).
- Produces: `furnitureCells(g: Grid, b: Block): Uint32Array`, for indoor non-wall cells only, using the thin-layer rule.
- Produces: `composeCellTypes(g, plan, open: Record<string, boolean>, blocks: Block[]): Uint8Array`. Used by app.ts in place of per-opening `setOpening` diffing:
  1. compute the composed types;
  2. diff them against the current `g.cellType`;
  3. upload only the changed cells via `setCellTypes`.
- `voxelize` keeps returning base geometry. Store a `baseCellType` copy in Grid, or compute it once, so compose can restore cells under deleted furniture.
- Produces: `canPlaceBlock(b, plan)`, true when the centre is in a room polygon and the sizes are within the limits.
- Produces: `Scenario.furniture: Block[]`, at most 40. Decode drops invalid blocks.

- [ ] **Step 1. Write failing tests.**
  - Unit:
    - a block's cells are SOLID with the right count for an axis-aligned 1 × 0.5 × 1 box at dx 0.1 (±1 layer);
    - rotation 90° swaps the footprint;
    - a raised table keeps the cells below its bottom FLUID;
    - a thin 0.05 m top still gets one layer at dx 0.125;
    - a block never changes a wall or outdoor cell;
    - deleting a block restores the cells exactly;
    - composition with a closed door under a block is still SOLID after the door opens;
    - decode drops oversize, out-of-flat and NaN blocks;
    - the URL round trip keeps blocks.
  - e2e:
    - add a Bed preset in main_bed and see it in the list;
    - edit its height and see the mesh update and the solver cells change (dev hook `isCellSolid(planXYZ)`);
    - drag-move it and see x/y change;
    - reload and see the block restored.
- [ ] **Step 2. Implement** the furniture data, compose, the panel, and the meshes with drag and rotate handles. Reuse the fan aim-drag pattern: capture phase, and disable OrbitControls while dragging.
- [ ] **Step 3. Verify** with vitest, tsc and the new e2e test only. Commit with the message "Add furniture blocks".

### Task 22: Live wind from public APIs (execute after Task 20)

**Files:** `src/wind/liveWind.ts` (new; pure parsers and the fetchers), `src/ui/liveWindPanel.ts` (new), `src/app.ts`, `src/ui/panel.ts`, `tests/unit/liveWind.test.ts`, `tests/e2e/liveWind.spec.ts`, README.md

**Interfaces:**
- Produces: `interface WindReading { fromDeg: number; speedMs: number; observedAt: string; source: 'datagov' | 'openmeteo'; label: string }`.
- Produces the pure parsers below. Both return a reading or `{ error }` and never throw.
  - `parseDataGov(dirJson, speedJson, stationId): WindReading | { error: string }`
  - `parseOpenMeteo(json): WindReading | { error: string }`
- Produces `listDataGovStations(json): { id, name }[]`.
- Produces the fetchers. Both return `{ error }` on failure and never throw.
  - `fetchDataGov(stationId, fetchFn = fetch)`
  - `fetchOpenMeteo(lat, lon, fetchFn = fetch)`
- Produces `applyFacadeFactor(r, factor): { fromDeg, speedMs, clampedFrom? }`.

- [ ] **Step 1: Check the APIs.** Use curl to confirm the current response shapes and CORS headers of the data.gov.sg real-time wind endpoints (try the v2 `api-open.data.gov.sg/v2/real-time/api/wind-direction` and `wind-speed`, falling back to v1 `api.data.gov.sg/v1/environment/...`) and of Open-Meteo `/v1/forecast?current=wind_speed_10m,wind_direction_10m&wind_speed_unit=ms`. Save trimmed sample payloads as test fixtures under `tests/fixtures/`. They contain public station data only.
- [ ] **Step 2: Write failing unit tests** using the fixtures:
  - knots are converted to m/s;
  - a missing station gives an error;
  - malformed JSON gives an error;
  - Open-Meteo is parsed;
  - the station list is read;
  - the façade factor and the clamp at 5 m/s work;
  - the fetchers handle non-200 responses and rejected fetches through injected `fetchFn`s.
- [ ] **Step 3: Implement the UI.**
  - Add a source select, a station select (filled on first open) or lat/lon inputs, a "Fetch live wind" button, an Auto-refresh toggle (every 5 min), a façade factor slider (0.3–1.0, default 0.6), and a status line.
  - A manual wind change turns auto-refresh off.
  - Store settings in localStorage, never in the URL.
  - Applying a reading goes through `setScenario`, the same path as the wind presets.
- [ ] **Step 4: Write the e2e test.** Use Playwright `page.route` to stub both APIs with the fixtures. Check that Fetch sets the dial and speed, that an error leaves the wind unchanged and shows a message, and that a manual change turns Auto-refresh off.
- [ ] **Step 5: Verify and commit.** Run vitest, tsc and the new e2e test only, then commit with the message "Add live wind from data.gov.sg and Open-Meteo".
