# HDB flat airflow simulator

A browser 3D airflow simulator for a typical HDB flat. A WebGPU lattice-Boltzmann
(D3Q19) solver runs live on the floor plan; you change the wind, open or close windows
and doors, add fans, and watch the flow and per-room ventilation update.

## Requirements

- Node 22
- Chrome with WebGPU, on Apple Silicon (the only setup it has been tested on)

## Run

```sh
npm install
npm run dev
```

Open the URL Vite prints.

### Opening it from another computer

Browsers only enable WebGPU on https or localhost, so `http://192.168.x.x:5173` shows a
"not available" error. Run `npm run dev:lan` instead and open the `https://` network address Vite
prints. Accept the one-time self-signed certificate warning (Advanced, then proceed).

## Controls

- **Mode**: **2D** or **3D** at the top of the panel. See [2D mode](#2d-mode).
- **Simulation**: pause/play, reset, simulation speed.
- **Wind**: drag the compass dial for direction, slider for speed (0 to 5 m/s), or the SW / NE / Calm presets.
- **Openings**: tick windows and doors open or closed, or use All open / All closed / Night. Clicking an opening in the 3D view toggles it too.
- **Fans**: add standing or ceiling fans (then click the floor), window fans on an open window, or a wall-mounted aircon (click the floor next to a wall inside a room). Each row sets speed, tilt (standing) or In/Out (window); drag a standing fan's arrow tip to aim it.
- **Furniture**: pick a preset (bed, wardrobe, dining table, …), press "Add, then click the floor"
  and click inside a room. See [Furniture](#furniture).
- **Scenarios**: save the current setup into slot A or B, load or swap them.
- **Slice height**, **Smoke** (particles from everywhere or from one opening) and **Arrows** on the slice.
- **Cool air**: tints the slice blue by the share of the air that came out of a running aircon.
- **Rooms**: mean speed, air changes per hour (ACH), a rating and **Cool %** at 1.1 m. While an aircon
  is on, the room labels also show "· N% cool".
- Drag to orbit the camera, scroll to zoom.

The URL hash holds the current scenario (wind, openings, fans, furniture, and the A/B slots) and the
performance settings, so a reload or a shared link restores them.

## Performance

The **Performance** section trades accuracy for speed:

| Preset | Resolution | Margin | Particles |
|---|---|---|---|
| Low | 20 cm | 3 m | 5 000 |
| Medium | 12.5 cm | 6 m | 20 000 |
| High | 10 cm | 6 m | 40 000 |

- Each field can also be set on its own; the preset then shows **Custom**.
- **Resolution** *Auto* (the default) runs a quick GPU benchmark once and picks 10 cm if the GPU
  keeps up with real time, else 12.5 cm.
- Changing resolution or margin rebuilds the grid and solver in place (a few seconds at 10 cm).
  The scenario is kept and the simulation restarts from rest. Changing the particle count only
  re-allocates the smoke particles.
- The HUD shows the grid spacing, margin and particle count in effect.
- `?dx=0.1`, `0.125`, `0.15` or `0.2` in the URL query overrides the resolution at start-up.
- The **2D resolution** (2.5, 5 or 10 cm; default 5 cm) is used in 2D mode and is disabled in 3D.

## 2D mode

**2D** at the top of the panel swaps the 3D solver for a fast 2D one (D2Q9) on a top-down plan of
the flat at one height. Only one solver runs at a time; switching rebuilds it (a second or two) and
keeps the scenario and the performance settings. The mode and the height are saved in the URL with
the performance settings (`p=a.6.20.50.2.11` is Auto / 6 m / 20k / 5 cm, 2D at 1.1 m), so a reload comes back in 2D.

- **Height**: 0.5, 1.1 (default) or 1.6 m, chosen next to the switch; changing it rebuilds the 2D
  grid. A window is open in 2D only when the height is inside its sill-to-head band: at 1.1 m the
  yard windows (sill 1.2 m) and the bathroom windows (sill 1.6 m) are solid. Such an opening is
  drawn grey, and hovering it says why ("closed at this height (sill 1.2 m)"); clicking it still
  toggles its open state for 3D.
- **View**: an orthographic top-down camera. Drag to pan, scroll to zoom; there is no orbit. Walls
  are dark cells, openings are green (open) or red (closed) strips that toggle on click, and the
  speed slice fills the plane.
- **Fans and furniture**: standing and window fans and aircons push air along a line across their
  horizontal direction; ceiling fans are not simulated in 2D (their row is greyed). Furniture that
  reaches the chosen height is solid and drawn as a wood rectangle; lower or higher pieces are
  faint and do not block air. Both can be dragged as in 3D.
- **Smoke, arrows and cool air** work as in 3D, flat on the plane.
- **Rooms** shows mean speed and Cool % at the 2D height only: a plan slice has no volume flow, so
  ACH and the rating are hidden ("ACH needs 3D").
- At 5 cm and a 6 m margin the 2D solver needs about 420 MLUPS for real time; the app ran at real
  time on an Apple Silicon Mac (the solver alone reached about 1 040 MLUPS, 2.5x real time).
- See [docs/results.md](docs/results.md#2d-mode) for what 2D cannot show.

## Furniture

Furniture is drawn as solid boxes (semi-transparent wood colour). Air flows around them, and
under raised ones such as table tops and wall cabinets.

- Each row in the **Furniture** section sets x, y, length, width, height, bottom (height above
  the floor) and rotation, or deletes the block. Out-of-range sizes are clamped to the limits
  (sides 0.05–5 m, height 0.02–2.6 m, bottom + height at most 2.6 m). A centre outside the flat
  is refused.
- In the 3D view, drag a block to move it. Click a block to select it, then drag the blue
  handle on its corner to rotate it. Rotation snaps to 15°; hold Shift to rotate freely.
- A cell is solid when its centre is inside the box. A block thinner than one cell still gets
  one layer of cells. Blocks only fill indoor air cells, so they never change walls or the
  outdoors. A block in front of an open door blocks it.
- Up to 40 blocks are kept in the URL with the rest of the scenario.

## Cool air

Each running aircon releases a passive "cool air" dye: its outlet cells are held at c = 1, the
simulated airflow carries the dye (a semi-Lagrangian GPU pass after every batch of solver steps,
plus a small diffusion of 0.02 m²/s) and outdoor air is clean (boundaries and the sponge remove
it). **Cool %** is the mean of c over a room's air at 1.1 m, so it says what share of the room's
air passed through an aircon, not how cold the room is. Temperature and buoyancy are not modelled,
so the dye does not sink the way real cool air does. Reset clears it.

## Tests

```sh
npm test           # unit tests (Vitest)
npm run test:gpu   # solver tests in headless Chrome with WebGPU
npm run test:e2e   # app tests in headless Chrome
```

The GPU and e2e suites take several minutes and start a Vite server on port 5179
(an already running one on that port is reused).

## Debug overlay

`debug/overlay.html` (open it through the dev server) draws the traced plan over a
reference image of the floor plan. It needs `debug/plan-ref.png`, which is deliberately
not in the repository because the source drawing is copyrighted. Supply your own.

## Floor plan data

`src/plan/floorplan.json` describes walls, openings and rooms. Wall ids are named by
their position on the drawing, whose top edge faces south, so `X-N-TOP` is the south facade.

## Results and limitations

See [docs/results.md](docs/results.md) for measured performance, per-room results and
known limitations (notably, ACH is exaggerated because the model is one storey tall).
