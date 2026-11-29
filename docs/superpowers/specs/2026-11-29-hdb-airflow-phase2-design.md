# HDB Airflow Simulator: Phase 2 Design

Date: 2026-11-29
Status: Approved by the user in chat.
Builds on: `2026-11-29-hdb-airflow-design.md`. Everything in that spec still holds unless this document changes it.

## 1. Floorplan corrections (from the owner's knowledge of the flat)

- **Removed windows.** W-MB-E (main bedroom east side) and W-LD-W (living/dining west wall) do not exist. Those wall spans become solid.
- **G-YARD.** This is a window, not a full-height grille: `kind: window`, sill 1.2 m, head 2.1 m, `openFraction` 0.9.
- **Window panels.** These windows are made of separate panels:

  | Window | Panels |
  |---|---|
  | W-MB-S | 4 |
  | W-LD-S | 4 |
  | W-B2-S | 3 |
  | W-B3-S | 3 |
  | G-YARD | 3 |

  - Panels are equal-width slices of the original opening, laid out in order along the wall.
  - Panel ids add a suffix: `W-MB-S-1` … `W-MB-S-4`, numbered from the wall's `a` end.
  - Each panel is its own Opening and can be opened or closed separately. It keeps the parent's sill, head, openFraction and rooms.
- **D-MB** (main-bedroom door between WC1 and WC2) is already traced. It vanished at 12.5 cm only because of the thin-wall voxel bug, which the final-review fix resolves. After that fix, confirm it is visible and can be toggled at every resolution.
- **UI.**
  - The openings checklist groups panels under their window, with a whole-window tick box that is checked, unchecked or indeterminate.
  - The Night preset treats "bedroom windows" as all panels of W-MB-S, W-B2-S and W-B3-S.
  - All open and All closed cover every panel.
- **Saved links.** URL scenarios that use the removed or old ids ignore them; this is already the decode rule.

## 2. Aircon: airflow jet plus a cool-air tracer

- **New fan kind `aircon`.** This is a wall-mounted split unit.
  - Placement: click a wall face inside a room, with the hub 0.15 m off the wall into the room.
  - Hub height is 2.2 m and the outlet is 0.8 m wide.
  - Direction is the wall's inward normal, tilted 30° downward.
  - Forcing reuses the fan actuator disc, as a 0.8 × 0.15 m rectangle that is one cell thick. Levels are Low, Med and High, giving about 1.5, 2.5 and 3.5 m/s at 0.5 m.
- **Cool-air tracer.** A passive scalar `c ∈ [0, 1]` per cell:
  - It is advected by the LBM velocity with a GPU semi-Lagrangian step, plus a small fixed diffusion.
  - Source: cells in each running aircon's outlet are set to c = 1.
  - Sinks: inlet and outlet boundary cells and the sponge relax c to 0, so outdoor air is clean. SOLID cells hold 0.
  - The tracer is updated once per batch, not every LBM step. Its time step is the batch's simulated time, limited so it moves at most 1 cell per substep.
- **Display.**
  - A "Cool air" overlay on the slice, blended blue by c.
  - A per-room "Cool %" column: the mean c over the room's FLUID cells at the 1.1 m slice, × 100.
- **Not modelled:** temperature and buoyancy. The UI and results.md say so.

## 3. Fast 2D solver

- **Model.** A separate D2Q9 LBM (BGK + Smagorinsky, Guo forcing, the same esoteric-pull scheme reduced to 2D, sponge, and INLET/OUTLET boundaries) on a top-down plan at one height.
  - Default height is 1.1 m; the user can choose 0.5, 1.1 or 1.6 m.
  - Default resolution is 5 cm. The outdoor margin follows the Performance setting.
- **Geometry.**
  - A 2D cell is SOLID if the 3D voxelisation at the same plan position and height is SOLID.
  - Do this with a 2D rasterisation of walls and openings, using the same rules as `voxelize` but at a single z.
  - Openings whose sill/head range does not contain the height are solid.
- **Physics.** The same wind presets and units mapping (5 m/s ↔ 0.1 lattice).
  - Standing fans and aircon jets become line or segment forces at their horizontal projection.
  - Ceiling fans are ignored in 2D, with a small note.
- **UI.**
  - A 2D / 3D switch.
  - 2D uses an orthographic top-down camera with the same slice colouring, smoke and arrows.
  - The stats table shows mean speed and Cool % per room. ACH is hidden.
- **Switching modes.** Switching rebuilds the active solver and keeps the scenario. Only one solver runs at a time.

## 4. Performance controls

A new "Performance" panel section.

- **Presets:**

  | Preset | Resolution | Margin | Particles |
  |---|---|---|---|
  | Low | 20 cm | 3 m | 5 000 |
  | Medium | 12.5 cm | 6 m | 20 000 |
  | High | 10 cm | 6 m | 40 000 |

- **Individual controls:**
  - Resolution: Auto (today's benchmark), 10, 12.5, 15 or 20 cm.
  - Margin: 3 or 6 m.
  - Particles: 0–50 000, step 1 000.
  - 2D resolution: 2.5, 5 or 10 cm.
- **Applying changes.**
  - Changing resolution or margin rebuilds the grid and solver: destroy the old one, keep the scenario, re-apply openings, wind and fans.
  - Changing the particle count re-allocates only the particles.
- **Persistence.** Settings are stored in the URL hash as `p=`, then loaded and validated like the scenario.
- **Low preset at 20 cm.** Thin walls must still exist. The final-review voxel fix guarantees at least one layer.

## Testing additions

- **Floorplan:** the removed windows have no cells; every panel has cells at every resolution; panel widths sum to the parent width.
- **Aircon:** a jet test (speed 0.5 m ahead in range); a tracer test (aircon running in a closed room gives that room Cool % > 50 after 30 s simulated, with neighbouring closed rooms at about 0); tracer mass stays in [0, 1].
- **2D:** rest stays at rest; Poiseuille in 2D within 5%; SW wind enters the south openings at 1.1 m.
- **Performance:** each preset builds and runs; a rebuild keeps the scenario (e2e).
