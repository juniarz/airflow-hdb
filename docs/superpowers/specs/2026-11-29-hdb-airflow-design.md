# HDB Flat 3D Airflow Simulator — Design

Date: 2026-11-29
Status: Approved in brainstorming, pending spec review

## Goal

An interactive, real-time, browser-based 3D airflow toy for a specific flat:
HDB 4-Room Type-2 (floor plan "4R-2"). The user explores how wind, open/closed
doors and windows, and fans change airflow through the flat. Qualitative,
not engineering-grade.

Source drawing: HDB floor plan PDF (4-Room Type-2), kept outside the repo.

## Non-goals

- Thermal effects (buoyancy, solar gain). Possible later extension.
- Furniture. Possible later extension (solid boxes).
- Neighbouring units, corridor, building above/below.
- Engineering-accurate numbers.

## Site facts

- Overall plan: 12.525 m × 9.185 m. Ceiling height 2.6 m.
- Plan dimensions (mm): top row 3150 / 3025 / 2900 / 3450; left column
  4785 / 1950 / 2450; living/dining 7035; bottom row 1425 / 3825 / 2330;
  bedroom 3 depth 3535 + 1100.
- Orientation: plan top faces **South**. So plan-right = West, plan-left = East,
  plan-bottom = North (plan is rotated 180° from a north-up map).
  - South facade (plan top): Main Bedroom, Bedroom 2, Bedroom 3 windows; Living/Dining short window.
  - West facade (plan right): Living/Dining window wall.
  - East facade (plan left): Main Bedroom side window.
  - North (plan bottom): main door + gate, kitchen, service yard grille.
- Monsoon presets: SW 2.5 m/s (Jun–Sep), NE 3 m/s (Dec–Mar), Calm 0.3 m/s.

## Architecture

Vite + TypeScript app. Three.js (WebGPU renderer) for the scene; raw WGSL
compute shaders for the solver. Targets recent Chrome or Safari on macOS
(Apple Silicon).

```
src/
  plan/floorplan.json   hand-traced plan data (metres)
  plan/schema.ts        types + validation of floorplan.json
  plan/voxelize.ts      plan -> voxel buffers (pure TS, no GPU)
  sim/lbm.wgsl          D3Q19 LBM kernels (collide+stream, forcing, toggles)
  sim/lbm.ts            GPU buffer setup, stepping, readback
  sim/stats.ts          per-room flux / air changes per hour
  render/               scene, slice plane, particles, arrow glyphs
  ui/                   panel, opening picking, fan placement, URL state
  app.ts                wiring
```

`plan/` and `sim/` have no dependency on `render/` or `ui/`.

## 1. Solver

- **Domain:** flat plus a 3 m outdoor margin on all sides. At 10 cm cells:
  about 186 × 152 × 28 (z: 26 interior cells + floor + ceiling), about 800k cells.
  The outdoor margin spans the same z-band with free-slip top and bottom.
- **Method:** D3Q19 lattice Boltzmann, BGK collision with a Smagorinsky
  LES eddy viscosity (C_s ≈ 0.16) for stability at high Reynolds number.
  Single-buffer "esoteric-pull" streaming, fp32. Memory ≈ 60 MB.
- **Units:** a fixed scale maps 5 m/s (the slider maximum) to a lattice velocity
  of 0.1 (Mach constraint). With dx = 0.1 m, dt = 0.1 · 0.1 / 5 = 2 ms, so 1×
  real time needs 500 steps per second, about 400 MLUPS on 800k cells. The speed
  control runs N steps per frame. If the GPU falls short, the app shows the real
  achieved real-time factor and the 12.5 cm fallback is used. Fan forces are
  capped so that the local |u_lattice| stays at or below 0.15.
- **Cell types** (u8 buffer): FLUID, SOLID, INLET, OUTLET.
  - Walls: halfway bounce-back.
  - Inlet: on the upwind outer faces of the margin. Equilibrium velocity
    boundary at the wind vector.
  - Outlet: on the downwind outer faces. Zero-gradient (copy from neighbour).
  - Inlet and outlet faces are reassigned when the wind direction changes.
- **Fans:** Guo body forcing applied to cells inside a disc (centre, normal,
  radius, thickness ≈ 1 cell). The force magnitude is set per speed level
  (off/1/2/3). Ceiling fans have a normal of −z.
- **Toggles:** each opening owns its voxels via `openingId`. Opening a door or
  window sets its voxels to FLUID, initialised to equilibrium at the
  neighbour-averaged density with u = 0. Closing it sets them to SOLID.
- **Startup:** the whole domain starts at rest, at equilibrium with ρ = 1.

## 2. Floor plan model

`floorplan.json`, in metres. Plan coordinates: origin at the top-left outer
corner, x to the right, y down the page. It also holds `northAngle` (top = South).

- `walls[]`: `{id, a:[x,y], b:[x,y], thickness, structural}`
- `openings[]`: `{id, kind: window|door|grille, wallId, offset, width,
  sill, head, openFraction, initiallyOpen, room labels}`
- `rooms[]`: `{id, name, polygon}`, used for labels and stats only.

Tracing comes from the dimension strings; undimensioned items are scaled from
the drawing (±10 cm). A 2D debug overlay draws the traced plan over a PNG of
the PDF to check alignment.

**Default heights (editable):**

| Element | Sill (m) | Head (m) | Width |
|---|---|---|---|
| Bedroom / kitchen windows | 1.0 | 2.1 | per plan |
| Living/Dining west window wall | 0.1 | 2.1 | per plan |
| Bath vent windows | 1.6 | 2.1 | per plan |
| Internal doors | 0 | 2.1 | 0.8 m |
| Main door | 0 | 2.1 | 1.0 m |

- Everything above a door or window head is solid up to 2.6 m.
- The service yard grille is modelled as fully open.
- The air-con ledge counts as outdoor.
- Casement windows get `openFraction` (default 0.9). Only that fraction of the
  opening's columns become fluid.

**Initial state:**
- Household shelter door closed.
- Bath doors closed.
- Everything else open.

**Voxelizer:** a pure function `voxelize(plan, dx) → {nx, ny, nz, cellType: Uint8Array,
roomId: Uint8Array, openingId: Uint16Array, origin}`. It maps plan coordinates
to world coordinates using the margin.

## 3. UI and visualisation

**View**
- Full-window 3D view with a right-hand panel.
- Orbit, pan and zoom, plus preset views: top-down, isometric NE, isometric SW, and front.
- Walls are semi-transparent; structural walls are darker. There is no ceiling.

**Wind**
- Compass dial (true-north aware), 0–360°.
- Speed slider, 0–5 m/s.
- Presets: SW monsoon, NE monsoon, Calm.

**Openings**
- Click a door or window in 3D to toggle it (green = open, red = closed).
- The panel has a checklist grouped by room.
- Presets: All open, All closed, Night mode (bedroom doors closed, bedroom windows open).

**Fans**
- Types:
  - Standing: Ø0.4 m, hub at 1.0 m.
  - Ceiling: Ø1.2 m, hanging near the ceiling.
  - Window: fills an opening, blows in or out.
- Placement:
  - Click the floor to place a fan.
  - Drag the arrow gizmo to aim it.
  - Use the panel to set speed or delete it.

**Overlays** (each can be toggled)
1. Speed heatmap slice at 0.5, 1.1 or 1.6 m (draggable), blue → red.
2. About 20k particles advected on the GPU with short trails. They can be
   seeded everywhere or injected from a selected opening.
3. Arrow glyphs on a sparse grid on the slice.

**Room stats table**
- Mean speed at 1.1 m for each room.
- Air changes per hour, worked out from the net inflow through each room's
  openings and internal doorways (sampled on the GPU and read back about every
  0.5 s).
- Rating: stuffy (< 5 ACH), ok, breezy (> 20 ACH). Room labels use the same tint.

**Simulation controls**
- Play/pause, speed 0.25×–4×, Reset.
- MLUPS and real-time-factor readout.

**Persistence**
- The full scenario (wind, opening states, fans) is serialised into the URL hash.
- A/B scenario slots with a one-click swap.

## 4. Testing

**Unit tests** (Vitest, Node, no GPU)
- `floorplan.json` passes schema validation.
- Every opening lies on its wall and within the wall's length.
- Traced plan totals match the PDF dimension strings: 12.525 m wide, 9.185 m
  deep, and the top-row and bottom-row segments.
- Room floor areas are within 5% of the dimension-derived values.
- Connectivity: closing a door separates its two rooms; opening it connects them.
  This is checked with a flood fill on the voxel grid.

**Solver tests** (Playwright with WebGPU)
1. Rest: no wind, 1000 steps. Maximum |u| < 1e-6 and mass drift < 1e-5.
2. Poiseuille flow in a duct: the velocity profile is within 5% of the
   analytic solution.
3. Stability: 3 m/s wind with all openings open for 60 simulated seconds
   produces no NaN or Inf values.
4. Flux balance: at steady state, net flow through all exterior openings is
   within 5% of zero.

**Visual check**
- Screenshot the SW and NE presets.
- With the SW preset, flow should enter through the south and west openings
  and leave through the north ones.

**Performance**
- The target is at least 1× real time at 10 cm resolution on Apple Silicon.
- If performance is not met, fall back to 12.5 cm cells.

## Suggested build order

1. Plan tracing + voxelizer + tests + 2D overlay.
2. LBM core + solver tests (headless, no UI).
3. 3D scene, slice overlay, wind controls, opening toggles, room stats.
4. Fans, particles, glyphs, URL/A-B scenarios.
