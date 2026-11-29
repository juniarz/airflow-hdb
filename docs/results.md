# Results: HDB flat airflow simulator

Tested 2026-11-29 on an Apple Silicon Mac, Chrome (WebGPU, headless), outdoor margin 6 m, all openings at their initial state, no fans.

## Performance

| dx | MLUPS | Real-time factor |
|---|---|---|
| 0.100 m | 297 | 0.41x |
| 0.125 m | 292 | 0.94x (0.91 to 0.95) |

The app tries 0.1 m first and falls back to 0.125 m when it cannot keep up. **Chosen dx: 0.125 m**, which is what the app picked in the visual tests (it ran at 0.93 to 0.95x). Readings are the HUD values after 8 simulated seconds; the 0.4x at 0.1 m is why the fallback exists.

## Fan force

`FAN_FORCE` (lattice units, levels 0 to 3): `[0, 4.5e-4, 1.25e-3, 2.45e-3]`. Standing fan in still air, speed 0.5 m ahead after 10 s: level 1 1.23 m/s, level 2 2.03 m/s, level 3 2.87 m/s.

## Per-room results

Mean over the last 2 simulated seconds, after 20 simulated seconds of the preset, at the app configuration (dx 0.125 m, margin 6 m). Speed is the mean over the 1.1 m slice. Re-measured after the owner's floorplan corrections: W-MB-E and W-LD-W removed (solid wall), the south windows and the yard opening split into panels, and G-YARD a window (sill 1.2 m) instead of a full-height grille. D-MB carries the main bedroom's flow from the corridor in both presets (SW 1.20 m3/s, NE 1.71 m3/s), which leaves through the bedroom's south windows.

> **ACH is exaggerated.** The model has no space above the building, so wind is forced through the flat. Compare rooms relative to each other, not with the 5 and 20 ACH rating thresholds.

| Room | SW m/s | SW ACH | NE m/s | NE ACH |
|---|---|---|---|---|
| Main bedroom | 0.40 | 109 | 0.50 | 147 |
| Bedroom 2 | 0.70 | 307 | 0.32 | 94 |
| Bedroom 3 | 0.99 | 601 | 0.31 | 52 |
| Corridor | 1.74 | 1679 | 1.02 | 700 |
| Living / dining | 2.49 | 985 | 1.42 | 457 |
| Kitchen | 1.40 | 805 | 2.42 | 1163 |
| Service yard | 2.41 | 2188 | 2.07 | 3181 |
| Bath 1 | 0.01 | 3.6 | 0.02 | 1.3 |
| Bath 2 | 0.04 | 6.0 | 0.03 | 1.9 |
| Household shelter | 0 | 0 | 0 | 0 |

SW is 2.5 m/s from 225 degrees, NE is 3 m/s from 45 degrees. Both baths and the shelter have closed doors; their small vent windows give only a few ACH. The main bedroom lost most of its through-flow with W-MB-E gone: it now has only its south windows and the door.

## Exterior opening flows

m3/s, positive = into the flat, mean over the last 2 simulated seconds (6 samples). Panelled windows show the sum of their panels, with the per-panel values after it (panel 1 is at the wall's `a` end).

| Opening | SW | NE |
|---|---|---|
| W-MB-S (main bed, south; 4 panels) | -1.21 (-1.01, -0.15, -0.00, -0.05) | -1.67 (-0.53, -0.45, -0.32, -0.38) |
| W-B2-S (bed 2, south; 3 panels) | +2.33 (+0.92, +0.91, +0.51) | -0.71 (-0.32, -0.23, -0.16) |
| W-B3-S (bed 3, south; 3 panels) | +4.44 (+1.71, +1.30, +1.43) | -0.38 (-0.20, -0.12, -0.07) |
| W-LD-S (living, south; 4 panels) | +10.91 (+2.96, +2.90, +2.84, +2.21) | -4.91 (-1.24, -1.07, -1.43, -1.17) |
| W-BATH1 | +0.00 | 0.00 |
| W-BATH2 | +0.00 | 0.00 |
| G-YARD (service yard window; 3 panels) | -5.28 (-1.43, -2.37, -1.48) | +7.68 (+2.38, +2.61, +2.69) |
| D-MAIN (main door) | -11.20 | -0.14 |

SW: air enters through the south windows of bedrooms 2 and 3 and the living room and leaves through the main door and the yard window. The main bedroom's south windows are a weak outlet, fed from the corridor through D-MB. NE: reversed, with the yard window the only real inlet and every south window an outlet; the main door is close to neutral.

## Cool air (aircon tracer)

Each running aircon holds its outlet cells at c = 1; a semi-Lagrangian GPU pass (trilinear, SOLID corners read as the cell's own value) carries c with the LBM velocity after every solver batch, in ceil(0.15 · steps) substeps, with an explicit diffusion of D = 0.02 m²/s. Boundary cells hold 0 and the sponge relaxes c by c·(1 − σ) per substep, so outdoor air is clean. Cool % is the mean c × 100 over a room's FLUID cells at 1.1 m.

Closed main bedroom, no wind, aircon High on X-MB-S, dx 0.1 m (GPU test `coolRoom`, extended to 150 s):

| Simulated time | 10 s | 20 s | 30 s | 60 s | 100 s | 110 s | 150 s |
|---|---|---|---|---|---|---|---|
| main_bed Cool % | 5.1 | 11.1 | 16.8 | 31.4 | 47.0 | 50.3 | 61.4 |

Bedroom 2 stays at 0. The outlet moves 0.34 m³/s into a 37.3 m³ room, so even perfectly mixed air would only reach 1 − e^(−30·0.34/37.3) ≈ 24% after 30 s; the measured 16.8% is lower because the jet re-ingests some of its own cool air. Half the room's air has passed through the aircon after about 110 s.

Real-time factor at Medium (12.5 cm / 6 m / 20k), headless Chrome: 0.93 with no aircon, 0.90 with an aircon at High (tracer running), 0.86 with the overlay on as well (sample spread about ±0.07). The tracer runs only while an aircon is on or its dye is still in the air; Reset clears it.

## 2D mode

The 2D solver (D2Q9, BGK + Smagorinsky, the same boundaries and sponge as 3D) runs on a top-down
slice of the flat at 0.5, 1.1 or 1.6 m, at 5 cm by default. Its lattice velocity is half of 3D's
(5 m/s ↔ 0.05, dt 0.5 ms at 5 cm). Measured on the same Mac (headless Chrome):

| | Result |
|---|---|
| App, 5 cm, 6 m margin, 208 184 cells | about 415 to 420 MLUPS at real-time factor 1.00 (the loop is capped at real time; it needs 416 MLUPS) |
| Solver alone (GPU test `perf2d`) | 1 042 MLUPS, real-time factor 2.50 |
| Standing fan (`fan2d`), 0.5 m ahead | 1.22 / 2.11 / 2.95 m/s (3D: 1.23 / 2.03 / 2.87) |
| Aircon (`aircon2d`), 0.5 m ahead of the hub | Low / Med / High 1.42 / 2.32 / 3.31 m/s mid-wall; 1.53 / 2.15 / 3.11 m/s (peak across the jet) near a corner |
| SW 2.5 m/s, all open (`sw2d`), inward flow per metre of height | south façade +6.97 m²/s in total: W-LD-S +6.10, W-B3-S +1.62, W-B2-S +0.86, W-MB-S −1.62 |

The 2D aircon is a 0.8 m line force 0.4 m in front of the wall: a line right against the wall
drives almost no jet in a plan slice (0.08 / 0.30 / 0.56 m/s), because it can only draw air along
the wall face.

Limitations of 2D:

- **No vertical flow.** Air cannot go over, under or around anything in height: everything that
  enters the plane must leave through the plane. Jets through openings are stronger than in 3D
  (indoor peaks near 10 m/s at 3 m/s wind), and a window that is net inflow in 3D can be net
  outflow in 2D (W-MB-S above).
- **Outdoor wake vortices are exaggerated.** Without vortex stretching, the eddies shed behind and
  beside the block stay strong: outdoor speeds reach 17 to 22 m/s at 3 m/s wind, and smoke that
  leaves the flat swirls in large loops.
- **Speed limiter at extreme wind.** A Mach limiter relaxes any cell above 20 m/s toward that
  speed. It never acts at 2.5 m/s, touches a few dozen outdoor cells at 3 m/s and is needed for
  stability at 5 m/s (up to about 400 outdoor cells), where it changes the outdoor flow.
- **ACH is hidden.** A slice gives flow per metre of height (m²/s per m), not a volume flow, so there
  is no ACH and no rating in 2D; compare speeds and Cool % between rooms instead.
- Ceiling fans are not simulated; aircons and fans act only through their horizontal direction.
- Windows and furniture count only if they reach the chosen height (see the [README](../README.md#2d-mode)).

## Known limitations

- The domain is only one storey tall, so wind cannot pass over the building. Outdoor speeds near the building reach about 2 to 2.4x the wind speed, and indoor jets are exaggerated (the flows above are larger than a real flat would see).
- ACH is exaggerated: the model has no space above the building, so wind is forced through the flat. ACH values are in the hundreds (up to thousands), so the 5 and 20 ACH thresholds rarely discriminate: nearly every ventilated room rates "breezy". Compare rooms relative to each other. The app shows the same caveat under the Rooms table.
- Real time is just under 1x on this machine (0.94x at 0.125 m), so the simulation runs slightly slower than the clock. It dropped to about 0.4x when another GPU process was active.
- No thermal effects (no buoyancy, no sun) and no furniture.
- The cool-air tracer is passive: it marks where the aircon's air goes, not temperature. Real cool air is denser and sinks to the floor, then spreads; here it follows the jet and mixes as if it had the room's temperature, so Cool % near the floor is underestimated and near the ceiling is overestimated.
