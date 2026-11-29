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

## 5. Furniture blocks

The user can add solid boxes that represent furniture. Air flows around them, and around underneath raised blocks.

- **Data.** `Scenario.furniture: Block[]`, at most 40 blocks.
  ```ts
  interface Block {
    id: string;
    preset?: string;
    x: number; y: number;      // plan metres, centre
    length: number;            // along the rotated local x
    width: number;             // along the rotated local y
    height: number;
    bottom: number;            // 0 = on the floor
    rotationDeg: number;       // 0–360
  }
  ```
- **Limits.** Length and width are 0.05–5 m. Height is 0.02–2.6 m. bottom + height must be ≤ 2.6 m. The centre must be inside the flat (a room polygon).
- **Voxelisation.**
  - A cell is a furniture cell when its centre lies inside the rotated rectangle and its height is in [bottom, bottom + height).
  - Blocks thinner than one cell in any dimension still get one cell layer, using the same thin-wall rule.
  - Furniture only turns FLUID indoor cells (roomId ≠ 0) into SOLID. It never changes walls, outdoor cells or boundary cells.
  - A block over an open doorway does block it.
  - Final cell types come from one composition: base geometry, then opening states, then furniture. Toggling an opening or a block re-composes and uploads only the cells that changed (`setCellTypes`), without a rebuild.
- **Presets.** Each preset adds a block with these defaults, which the user can then edit:

  | Preset | L × W × H (m) | Bottom (m) |
  |---|---|---|
  | Bed (queen) | 2.0 × 1.5 × 0.5 | 0 |
  | Single bed | 2.0 × 0.9 × 0.5 | 0 |
  | Wardrobe | 1.8 × 0.6 × 2.1 | 0 |
  | Sofa | 2.0 × 0.9 × 0.85 | 0 |
  | Dining table (top) | 1.4 × 0.8 × 0.05 | 0.70 |
  | Desk (top) | 1.2 × 0.6 × 0.05 | 0.70 |
  | Fridge | 0.7 × 0.7 × 1.8 | 0 |
  | Cabinet / TV console | 1.6 × 0.45 × 0.5 | 0 |
  | Wall cabinet | 1.2 × 0.35 × 0.7 | 1.5 |
  | Custom box | 1.0 × 0.5 × 1.0 | 0 |

- **UI.** A "Furniture" panel section:
  - A preset select and an "Add" button, then click the floor to place the block.
  - A list row per block with numeric inputs for x, y, length, width, height, bottom and rotation, plus Delete.
  - In the 3D view:
    - Blocks are drawn as semi-transparent wood-coloured boxes.
    - Dragging a block on the floor moves it.
    - A rotate handle turns it, snapping to 15° (hold Shift for free rotation).
    - The selected block is highlighted.
- **Persistence.** Blocks are saved in the URL scenario and validated on decode, like fans: invalid blocks are dropped.
- **Everything else.** Particles, the tracer, stats and fan placement treat furniture cells as SOLID automatically. The 2D solver rasterises furniture at its height.

## 6. Live wind from public APIs

The Wind panel gains a "Live wind" subsection. It sets the wind direction and speed from real observations.

- **Sources.** A dropdown chooses between two sources. Neither needs an API key.
  - **data.gov.sg (default).** NEA real-time wind direction and wind speed for all stations. The user picks a station from the list, with names from the API's station metadata, and the choice is remembered in localStorage. All stations are downloaded and the chosen one is used locally, so no location is sent.
    - Speed is reported in knots; convert with × 0.5144 to get m/s.
    - Direction is degrees the wind comes FROM, which matches `windFromDeg`.
  - **Open-Meteo.** The user types a latitude and longitude. The app requests current `wind_speed_10m` (in m/s) and `wind_direction_10m` for those coordinates. A visible note says the coordinates are sent to Open-Meteo. Coordinates are stored only in localStorage, never in the URL hash.
- **Applying values.**
  - A "Fetch live wind" button applies one reading.
  - An "Auto-refresh" toggle re-fetches every 5 minutes.
  - When the user changes the wind by hand, auto-refresh turns off.
  - Readings above 5 m/s are clamped to 5, and the panel shows a note with the real value.
  - The panel shows the source, the station or coordinates, the observation timestamp and the raw values.
- **Errors.** Network, CORS and HTTP errors, malformed payloads, and a station that is missing from a reading each show a short message and leave the wind unchanged. Nothing throws.
- **Wind height.** Station and model wind is measured at about 10 m in open terrain, so wind at a 2nd-storey façade is usually weaker. Add an optional "scale to façade" factor, default 0.6 and adjustable from 0.3 to 1.0, with the reason given in a tooltip.

## Testing additions

- **Floorplan:** the removed windows have no cells; every panel has cells at every resolution; panel widths sum to the parent width.
- **Aircon:** a jet test (speed 0.5 m ahead in range); a tracer test (aircon running in a closed room gives that room Cool % > 50 after 30 s simulated, with neighbouring closed rooms at about 0); tracer mass stays in [0, 1].
- **2D:** rest stays at rest; Poiseuille in 2D within 5%; SW wind enters the south openings at 1.1 m.
- **Performance:** each preset builds and runs; a rebuild keeps the scenario (e2e).
