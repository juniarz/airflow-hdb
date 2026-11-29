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

Mean over the last 2 simulated seconds, after 20 simulated seconds of the preset. Speed is the mean over the 1.1 m slice.

| Room | SW m/s | SW ACH | NE m/s | NE ACH |
|---|---|---|---|---|
| Main bedroom | 1.54 | 897 | 2.47 | 1018 |
| Bedroom 2 | 0.96 | 459 | 0.53 | 148 |
| Bedroom 3 | 0.87 | 513 | 0.70 | 198 |
| Corridor | 1.50 | 1817 | 1.87 | 1336 |
| Living / dining | 1.89 | 1197 | 1.80 | 783 |
| Kitchen | 1.86 | 1212 | 3.10 | 1520 |
| Service yard | 2.21 | 3338 | 2.29 | 4166 |
| Bath 1 | 0.02 | 5.8 | 0.01 | 1.7 |
| Bath 2 | 0.01 | 4.8 | 0.02 | 2.8 |
| Household shelter | 0 | 0 | 0 | 0 |

SW is 2.5 m/s from 225 degrees, NE is 3 m/s from 45 degrees. Both baths and the shelter have closed doors; their small vent windows give only a few ACH.

## Exterior opening flows

m3/s, positive = into the flat, mean over the last 2 simulated seconds (4 samples).

| Opening | SW | NE |
|---|---|---|
| W-MB-S (main bed, south) | +4.83 | -6.38 |
| W-B2-S (bed 2, south) | +3.50 | -1.13 |
| W-B3-S (bed 3, south) | +3.78 | -1.50 |
| W-MB-E (main bed, east) | -10.45 | +11.84 |
| W-LD-S (living, south) | +6.90 | -1.50 |
| W-LD-W (living, west) | +11.43 | -11.39 |
| W-BATH1 | +0.01 | 0.00 |
| W-BATH2 | -0.01 | 0.00 |
| G-YARD (service yard grille) | -8.05 | +10.05 |
| D-MAIN (main door) | -12.03 | +0.28 |

SW: air enters through the south and west windows and leaves through the main door, yard grille and east window. NE: reversed, with the yard grille the main inlet and the main door close to neutral.

## Known limitations

- The domain is only one storey tall, so wind cannot pass over the building. Outdoor speeds near the building reach about 2 to 2.4x the wind speed, and indoor jets are exaggerated (the flows above are larger than a real flat would see).
- ACH values are in the hundreds (up to thousands), so the 5 and 20 ACH thresholds rarely discriminate: nearly every ventilated room rates "breezy".
- Real time is just under 1x on this machine (0.94x at 0.125 m), so the simulation runs slightly slower than the clock. It dropped to about 0.4x when another GPU process was active.
- No thermal effects (no buoyancy, no sun) and no furniture.
