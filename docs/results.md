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

Mean over the last 2 simulated seconds, after 20 simulated seconds of the preset, at the app configuration (dx 0.125 m, margin 6 m). Speed is the mean over the 1.1 m slice. Re-measured after the thin-wall voxelization fix, so the main bedroom's door wall (I-MB-DOOR) now exists at 0.125 m and D-MB carries the bedroom's corridor flow (SW 4.93 m3/s from the corridor into the bedroom, NE 4.47 m3/s from the bedroom into the corridor).

> **ACH is exaggerated.** The model has no space above the building, so wind is forced through the flat. Compare rooms relative to each other, not with the 5 and 20 ACH rating thresholds.

| Room | SW m/s | SW ACH | NE m/s | NE ACH |
|---|---|---|---|---|
| Main bedroom | 1.68 | 861 | 2.26 | 1003 |
| Bedroom 2 | 0.86 | 420 | 0.54 | 97 |
| Bedroom 3 | 0.86 | 500 | 0.57 | 105 |
| Corridor | 1.55 | 1715 | 2.20 | 1111 |
| Living / dining | 1.74 | 1193 | 1.90 | 795 |
| Kitchen | 1.82 | 1201 | 3.18 | 1517 |
| Service yard | 2.13 | 3290 | 2.28 | 4143 |
| Bath 1 | 0.02 | 11.9 | 0.01 | 1.3 |
| Bath 2 | 0.02 | 7.5 | 0.02 | 2.2 |
| Household shelter | 0 | 0 | 0 | 0 |

SW is 2.5 m/s from 225 degrees, NE is 3 m/s from 45 degrees. Both baths and the shelter have closed doors; their small vent windows give only a few ACH.

## Exterior opening flows

m3/s, positive = into the flat, mean over the last 2 simulated seconds (4 samples).

| Opening | SW | NE |
|---|---|---|
| W-MB-S (main bed, south) | +5.09 | -6.98 |
| W-B2-S (bed 2, south) | +3.19 | -0.80 |
| W-B3-S (bed 3, south) | +3.69 | -0.76 |
| W-MB-E (main bed, east) | -10.03 | +11.66 |
| W-LD-S (living, south) | +6.85 | -1.82 |
| W-LD-W (living, west) | +11.17 | -11.51 |
| W-BATH1 | +0.01 | 0.00 |
| W-BATH2 | -0.01 | 0.00 |
| G-YARD (service yard grille) | -7.93 | +10.00 |
| D-MAIN (main door) | -12.01 | +0.29 |

SW: air enters through the south and west windows and leaves through the main door, yard grille and east window. NE: reversed, with the yard grille the main inlet and the main door close to neutral.

## Known limitations

- The domain is only one storey tall, so wind cannot pass over the building. Outdoor speeds near the building reach about 2 to 2.4x the wind speed, and indoor jets are exaggerated (the flows above are larger than a real flat would see).
- ACH is exaggerated: the model has no space above the building, so wind is forced through the flat. ACH values are in the hundreds (up to thousands), so the 5 and 20 ACH thresholds rarely discriminate: nearly every ventilated room rates "breezy". Compare rooms relative to each other. The app shows the same caveat under the Rooms table.
- Real time is just under 1x on this machine (0.94x at 0.125 m), so the simulation runs slightly slower than the clock. It dropped to about 0.4x when another GPU process was active.
- No thermal effects (no buoyancy, no sun) and no furniture.
