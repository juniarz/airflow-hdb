import raw from './plan/floorplan.json';
import { validateFloorplan } from './plan/schema';
import { CellType, idx, openingCells, voxelize, type Grid } from './plan/voxelize';
import { cellTypeDiff } from './plan/compose';
import { MAX_BLOCKS, blockFromPreset, blockProblem, newBlockId, type Block } from './plan/furniture';
import { Vector3 } from 'three/webgpu';
import { planToWorld } from './render/coords';
import { assignWindBoundaries, windVectorPlan } from './sim/boundaries';
import { LbmSolver } from './sim/lbm';
import {
  buildFluxSamples, buildInterfaceSamples, interfaceFlows, interfaceIndices, openingFlows, roomCool, roomStats, sampleIndices, sliceRow,
} from './sim/stats';
import { makeUnits, type Units } from './sim/units';
import { createActiveSim, gridMode } from './sim/active';
import { rasterize2d, type Grid2D } from './sim2d/rasterize2d';
import { modeLabel, openingStrip2d } from './render/view2d';
import { checkGpuSupport, chooseDx, gpuUnavailableReason, parseDxOverride } from './gpu';
import { createScene } from './render/scene';
import { createSlice } from './render/slice';
import { GpuPacer, StepClock } from './loop';
import { createLabels } from './render/labels';
import { createParticles } from './render/particles';
import { createGlyphs } from './render/glyphs';
import { makeFan, type FanKind } from './sim/fans';
import { canPlaceFan, canPlaceWindowFan, dirToYawTilt, newFanId, showToast, yawToDir } from './ui/fans';
import { createPanel, type SmokeMode } from './ui/panel';
import {
  buildHash, createSlots, decodePerf, decodeScenario, defaultScenario, parseHash, type Scenario, type SlotName,
} from './ui/scenario';
import { createPerfPanel } from './ui/perfPanel';
import './ui/panel.css';
import {
  BENCH_STEPS, MAX_BATCHES_IN_FLIGHT, MAX_STEPS_PER_FRAME, SLICE_HEIGHT, SLICE_READ_MS, STATS_HEIGHT, STATS_READ_MS, dxLabel,
  type PerfSettings, type Resolution3d,
} from './config';

const $ = (id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`index.html is missing #${id}`);
  return el;
};

function showError(message: string): void {
  $('status').hidden = true;
  $('error-msg').textContent = message;
  $('error').hidden = false;
}

function status(text: string): Promise<void> {
  $('status').textContent = text;
  // let the browser paint the message before the next blocking step
  return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

const cellsOf = (g: Grid) => g.nx * g.ny * g.nz;

/** Real-time factor (simulated s per wall s) of BENCH_STEPS steps on `g`, timed with onSubmittedWorkDone. */
async function benchmark(device: GPUDevice, g: Grid, units: Units): Promise<number> {
  // No wind ramp, so step() submits in one go as it does in steady running.
  const solver = await LbmSolver.create(device, g, { units, windRampS: 0 });
  try {
    solver.step(10); // warm-up: pipeline compile and first-touch costs
    await device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    solver.step(BENCH_STEPS);
    await device.queue.onSubmittedWorkDone();
    const wallS = (performance.now() - t0) / 1000;
    return (BENCH_STEPS * units.dt) / wallS;
  } finally {
    solver.destroy();
  }
}

async function main(): Promise<void> {
  const plan = validateFloorplan(raw);
  const override = parseDxOverride(location.search);

  await status('Checking WebGPU…');
  const adapter = navigator.gpu ? await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }) : null;
  if (!adapter) {
    throw new UserFacingError(gpuUnavailableReason({ secure: window.isSecureContext, hasGpu: !!navigator.gpu }));
  }
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
    },
  });

  // Performance settings come from `p=` in the hash, before the first build; `?dx=` overrides the resolution (tests).
  const urlState = parseHash(location.hash);
  let perf: PerfSettings = decodePerf(urlState.p ?? '');
  if (override !== undefined) perf = { ...perf, resolution: override };

  // Auto resolution: benchmarked at 10 cm on the first Auto build, or when the user picks Auto again; cached otherwise.
  let autoDx: Resolution3d | null = null;
  let rebench = false;
  const fitOrThrow = (grid: Grid): Grid => {
    const c = checkGpuSupport(adapter, cellsOf(grid));
    if (!c.ok) throw new UserFacingError(c.reason);
    return grid;
  };
  /**
   * Grid for settings `s`, without benchmarking (null when 3D Auto still has to be measured): in 2D the plan
   * slice at s.z2d with spacing s.res2d. Throws a UserFacingError if it does not fit.
   */
  const plannedGrid = (s: PerfSettings): Grid | null => {
    if (s.mode === '2d') return fitOrThrow(rasterize2d(plan, s.res2d, s.margin, s.z2d));
    const dx = s.resolution === 'auto' ? (rebench ? null : autoDx) : s.resolution;
    return dx === null ? null : fitOrThrow(voxelize(plan, dx, s.margin));
  };
  /** Measures Auto at margin `margin`: 10 cm if the GPU runs it in real time, else 12.5 cm; 12.5 cm if 10 cm does not fit. */
  const measureAuto = async (margin: number): Promise<Grid> => {
    rebench = false;
    const g10 = voxelize(plan, 0.1, margin);
    if (!checkGpuSupport(adapter, cellsOf(g10)).ok) {
      autoDx = 0.125;
      const g125 = voxelize(plan, 0.125, margin);
      if (!checkGpuSupport(adapter, cellsOf(g125)).ok) fitOrThrow(g10); // report the 10 cm reason, as before
      return g125;
    }
    await status('Measuring GPU speed…');
    const rt = await benchmark(device, g10, makeUnits(0.1));
    console.info(`benchmark at dx 0.1, margin ${margin}: real-time factor ${rt.toFixed(2)}`);
    autoDx = chooseDx(rt);
    if (autoDx === 0.1) return g10;
    await status('Building the 12.5 cm grid…');
    return fitOrThrow(voxelize(plan, autoDx, margin));
  };

  // Everything below that depends on the grid is rebuilt by rebuild(); the device, renderer, camera and panel are kept.
  let g = plannedGrid(perf) ?? (await measureAuto(perf.margin));
  // the one running simulation (3D, or 2D on a one-layer grid); units, solver and tracer are its parts
  let active = await createActiveSim(device, plan, g);
  let { units, solver, tracer } = active;
  /** Height (m) the slice, glyphs and stats show: the slice height in 3D, the plan height in 2D. */
  const viewZ = (): number => (gridMode(g) === '2d' ? (g as Grid2D).z : sliceZ);

  const canvas = $('view') as HTMLCanvasElement;
  const view = await createScene(canvas, plan, g, device);

  // Restore saved camera state from the URL hash.
  if (perf.mode === '3d' && perf.cam3d) {
    try {
      const [ps, ts] = perf.cam3d.split(';');
      const p = ps.split(',').map(Number), t = ts.split(',').map(Number);
      if (p.length === 3 && t.length === 3 && p.every(Number.isFinite) && t.every(Number.isFinite)) {
        view.camera.position.set(p[0], p[1], p[2]);
        view.controls.target.set(t[0], t[1], t[2]);
        view.controls.update();
      }
    } catch { /* ignore malformed camera state */ }
  } else if (perf.mode === '2d' && perf.cam2d) {
    try {
      const [z, tz] = perf.cam2d.split(';');
      const zoom = Number(z);
      const tp = tz.split(',').map(Number);
      if (Number.isFinite(zoom) && tp.length === 2 && tp.every(Number.isFinite)) {
        view.camera.zoom = zoom;
        view.camera.updateProjectionMatrix();
        view.controls.target.set(tp[0], view.controls.target.y, tp[1]);
        view.controls.update();
      }
    } catch { /* ignore malformed camera state */ }
  }

  let sliceZ = SLICE_HEIGHT;
  let slice = createSlice(view.scene, g);
  slice.setHeight(sliceZ);
  let particles = createParticles(view, solver, perf.particles);
  let glyphs = createGlyphs(view.scene, g);
  let lastSlice: { data: Float32Array; z: number } | null = null;

  // Scenario: wind, openings, fans, furniture. applyScenario diffs against the previous one.
  let selectedFan: string | null = null;
  let selectedBlock: string | null = null;
  let appliedFans: Scenario['fans'] | null = null;
  let appliedOpen: Scenario['open'] | null = null;
  let appliedFurniture: Scenario['furniture'] | null = null;
  let shownFurniture: Scenario['furniture'] | null = null;
  const visualOpen = new Map<string, boolean>(plan.openings.map((o) => [o.id, o.initiallyOpen]));

  // Cell types come from one composition (base geometry, then openings, then furniture); only the
  // cells that differ from g.cellType are uploaded. While a block is dragged this runs at most once
  // per COMPOSE_MS, and once more on release.
  const COMPOSE_MS = 100;
  let composeWant: Scenario | null = null;
  let composeTimer: ReturnType<typeof setTimeout> | undefined;
  let lastCompose = -Infinity;
  let blockDrag: { id: string; part: 'body' | 'rotate'; offset: [number, number] } | null = null;
  const composeNow = (): void => {
    clearTimeout(composeTimer);
    composeTimer = undefined;
    const want = composeWant;
    composeWant = null;
    if (!want) return;
    lastCompose = performance.now();
    const next = active.compose(want.open, want.furniture);
    const { indices, types } = cellTypeDiff(g.cellType, next);
    if (indices.length === 0) return;
    g.cellType.set(next);
    solver.setCellTypes(indices, types);
  };
  const requestCompose = (now: boolean): void => {
    if (now || !blockDrag) { composeNow(); return; }
    if (composeTimer !== undefined) return;
    const wait = COMPOSE_MS - (performance.now() - lastCompose);
    if (wait <= 0) { composeNow(); return; }
    composeTimer = setTimeout(() => {
      composeTimer = undefined;
      if (!rebuilding) composeNow(); // a rebuild composes the latest scenario itself
    }, wait);
  };
  /**
   * Applies `next` on top of `prev` (null: re-apply direction and boundaries). `force` also forgets
   * what was applied before (opening states, furniture and fans), for a freshly voxelized grid and a new solver.
   */
  const applyScenario = (next: Scenario, prev: Scenario | null, force = false): void => {
    if (force) {
      for (const op of plan.openings) visualOpen.set(op.id, op.initiallyOpen); // voxelize's state
      appliedFans = appliedOpen = appliedFurniture = shownFurniture = null;
    }
    plan.openings.forEach((op, o) => {
      const want = next.open[op.id] ?? op.initiallyOpen;
      if (visualOpen.get(op.id) === want) return;
      view.setOpeningVisual(o, want);
      visualOpen.set(op.id, want);
    });
    if (next.open !== appliedOpen || next.furniture !== appliedFurniture) {
      appliedOpen = next.open;
      appliedFurniture = next.furniture;
      composeWant = next;
      requestCompose(force);
    }
    if (next.furniture !== shownFurniture) {
      shownFurniture = next.furniture;
      if (selectedBlock !== null && !next.furniture.some((b) => b.id === selectedBlock)) selectedBlock = null;
      view.setBlocks(next.furniture, selectedBlock);
    }
    if (next.fans !== appliedFans) {
      appliedFans = next.fans;
      active.setFans(next.fans); // forcing, and running aircon outlets release cool air
      if (selectedFan !== null && !next.fans.some((f) => f.id === selectedFan)) selectedFan = null;
      view.setFans(next.fans, selectedFan);
    }
    const dirChanged = !prev || prev.windFromDeg !== next.windFromDeg;
    const dir = windVectorPlan(next.windFromDeg, plan.northAngleDeg);
    if (dirChanged) {
      const changed = assignWindBoundaries(g, dir);
      const types = new Uint8Array(changed.length);
      for (let n = 0; n < changed.length; n++) types[n] = g.cellType[changed[n]];
      if (changed.length) solver.setCellTypes(changed, types);
    }
    if (force || dirChanged || !prev || prev.windSpeed !== next.windSpeed) {
      const s = next.windSpeed / units.uScale;
      solver.setWind([s * dir[0], s * dir[1], 0]);
    }
  };
  // URL state: `#s=<current>&a=<slot A>&b=<slot B>&p=<perf>`, decoded on top of the defaults.
  let scenario = urlState.s ? decodeScenario(urlState.s, plan) : defaultScenario(plan);
  applyScenario(scenario, null, true);
  const slots = createSlots();
  for (const [name, enc] of [['A', urlState.a], ['B', urlState.b]] as const) {
    if (enc) slots.save(name, decodeScenario(enc, plan));
  }
  // Slot last loaded or saved; Swap loads the other one. After a reload there is none, so Swap loads A.
  let lastSlot: SlotName | null = null;
  let hashTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleHash = (): void => {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      // Capture the current camera state alongside other settings.
      if (gridMode(g) === '3d') perf.cam3d = view.getCam3dState();
      else perf.cam2d = view.getCam2dState();
      history.replaceState(null, '', buildHash(scenario, slots.load('A'), slots.load('B'), perf));
    }, 300);
  };

  // Smoke: re-seeded when the mode changes, and when the seeding opening opens or closes.
  const smoke = { mode: perf.smoke as SmokeMode, opening: perf.smokeOpening, seededOpen: false };
  const applySmoke = (): void => {
    if (rebuilding) return; // the rebuild re-applies smoke with the new particles
    particles.setVisible(smoke.mode !== 'off');
    let note = '';
    if (smoke.mode === 'everywhere') particles.seedEverywhere();
    else if (smoke.mode === 'opening') {
      const op = plan.openings[smoke.opening];
      smoke.seededOpen = op !== undefined && particles.seedFromOpening(smoke.opening);
      if (!op) particles.seedEverywhere();
      if (!smoke.seededOpen) note = `${op ? op.id : 'No opening'} is closed: smoke from everywhere.`;
    }
    panel.setSmokeNote(note);
  };

  const sim = { playing: true, speed: 1 };
  let arrowsOn = false;
  let coolOn = perf.coolOn;
  /** Latest Cool % per room (null while the tracer is inactive). */
  let lastCool: Record<string, number> | null = null;
  const airconOn = (): boolean => scenario.fans.some((f) => f.kind === 'aircon' && f.level > 0);
  let rebuilding = false;
  let simBase = 0; // completed steps at the last reset
  let inFlightSteps = 0;
  const labels = createLabels($('labels'), plan, view);
  const setScenario = (next: Scenario, fromLiveWind?: boolean): void => {
    // during a rebuild the solver is being replaced: the rebuild applies the latest scenario when it finishes
    if (!rebuilding) applyScenario(next, scenario);
    scenario = next;
    panel.sync(next);
    scheduleHash();
    // A manual wind change turns auto-refresh off.
    if (!fromLiveWind) panel.setLiveWindAutoRefresh(false);
    if (smoke.mode === 'opening') {
      const op = plan.openings[smoke.opening];
      if (op && (next.open[op.id] ?? op.initiallyOpen) !== smoke.seededOpen) applySmoke();
    }
  };
  const panel = createPanel($('panel'), plan, scenario, SLICE_HEIGHT, {
    onScenario: setScenario,
    onSliceHeight: (z) => { sliceZ = z; slice.setHeight(z); },
    onPlay: (p) => { sim.playing = p; },
    onSimSpeed: (f) => { sim.speed = f; },
    onReset: () => {
      if (rebuilding) return; // a rebuild starts from rest anyway
      solver.reset();
      tracer.reset();
      lastCool = null;
      simBase = pacer.completedSteps + inFlightSteps;
      applyScenario(scenario, null, true);
      if (smoke.mode !== 'off') applySmoke(); // particles from the old flow would otherwise linger
      devHistory.length = 0; // __app.averaged() must not mix pre-reset samples in
    },
    onSmoke: (mode, opening) => {
      smoke.mode = mode;
      smoke.opening = opening;
      perf.smoke = mode as 'off' | 'everywhere' | 'opening';
      perf.smokeOpening = opening;
      scheduleHash();
      applySmoke();
    },
    onArrows: (on) => {
      arrowsOn = on;
      glyphs.setVisible(on);
      if (on && lastSlice && !rebuilding) glyphs.update(lastSlice.data, lastSlice.z, units.uScale);
    },
    onCoolAir: (on) => { coolOn = on; perf.coolOn = on; scheduleHash(); },
    onMode: (m) => {
      if (perf.mode === m) return;
      setPerf({ ...perf, mode: m }, 'mode');
    },
    onZ2d: (z) => {
      if (perf.z2d === z) return;
      setPerf({ ...perf, z2d: z }, 'height');
    },
    onPlaceMode: (kind) => setPlacing(kind),
    onAddWindowFan: (openingId) => {
      const r = canPlaceWindowFan(openingId, plan, scenario.open, scenario.fans);
      if (!r.ok) { showToast(r.reason); return; }
      const fan = { ...makeFan('window', [0, 0], plan, openingId), id: newFanId(scenario.fans) };
      setScenario({ ...scenario, fans: [...scenario.fans, fan] });
      selectFan(fan.id);
    },
    onSelectFan: (id) => selectFan(id),
    onPlaceBlockMode: (preset) => setPlacingBlock(preset),
    onSelectBlock: (id) => selectBlock(id),
    onSaveSlot: (slot) => {
      slots.save(slot, scenario);
      lastSlot = slot;
      panel.setSlots({ A: slots.load('A') !== null, B: slots.load('B') !== null });
      scheduleHash();
    },
    onLoadSlot: (slot) => loadSlot(slot),
    onSwapSlots: () => loadSlot(slots.swap(lastSlot ?? 'B')),
  });
  panel.setSlots({ A: slots.load('A') !== null, B: slots.load('B') !== null });
  // Restore smoke and cool-air UI state from the URL hash.
  panel.setSmoke(perf.smoke as SmokeMode, perf.smokeOpening);
  if (smoke.mode !== 'off') applySmoke();
  panel.setCoolAir(perf.coolOn);
  const loadSlot = (slot: SlotName): void => {
    const s = slots.load(slot);
    if (!s) return;
    lastSlot = slot;
    setScenario(s); // a fresh object with a fresh fans array: openings, wind boundaries and fans all re-diff
  };
  const selectFan = (id: string | null): void => {
    selectedFan = id;
    panel.setSelectedFan(id);
    view.setFans(scenario.fans, id);
  };
  const selectBlock = (id: string | null): void => {
    selectedBlock = id;
    panel.setSelectedBlock(id);
    view.setBlocks(scenario.furniture, id);
  };
  // Floor-placement mode: a fan kind or a furniture preset, never both.
  let placing: Exclude<FanKind, 'window'> | null = null;
  let placingBlock: string | null = null;
  const setPlacing = (kind: Exclude<FanKind, 'window'> | null): void => {
    if (kind && placingBlock) setPlacingBlock(null);
    placing = kind;
    panel.setPlacing(kind);
    canvas.style.cursor = kind || placingBlock ? 'crosshair' : '';
  };
  const setPlacingBlock = (preset: string | null): void => {
    if (preset && placing) setPlacing(null);
    placingBlock = preset;
    panel.setPlacingBlock(preset);
    canvas.style.cursor = preset || placing ? 'crosshair' : '';
  };
  window.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (placing) setPlacing(null);
    if (placingBlock) setPlacingBlock(null);
  });
  if (import.meta.env.DEV) {
    (window as unknown as { __app: unknown }).__app = {
      getScenario: () => scenario,
      applyScenario: (s: Scenario) => setScenario(s),
      setView: (v: 'top' | 'isoNE' | 'isoSW' | 'front') => view.setView(v),
      /**
       * Mean over the last `windowS` simulated seconds of exterior-opening flows (+ = into the flat; m³/s in 3D,
       * m²/s per metre of height in 2D) and room stats.
       */
      averaged: (windowS: number) => {
        if (devHistory.length === 0) return null;
        const tEnd = devHistory[devHistory.length - 1].t;
        const h = devHistory.filter((e) => e.t >= tEnd - windowS);
        const flows: Record<string, number> = {};
        for (const id of Object.keys(h[0].flows)) flows[id] = h.reduce((a, e) => a + e.flows[id], 0) / h.length;
        const rooms = h[0].rooms.map((r, i) => ({
          roomId: r.roomId,
          meanSpeed: h.reduce((a, e) => a + e.rooms[i].meanSpeed, 0) / h.length,
          ach: h.reduce((a, e) => a + e.rooms[i].ach, 0) / h.length,
        }));
        return { tEnd, samples: h.length, flows, rooms };
      },
      isOpeningVisualOpen: (id: string) => visualOpen.get(id),
      /** How opening `id` is drawn: 'open', 'closed', or 'solid' (2D: closed at this height). */
      openingVisual: (id: string) => view.openingLook(plan.openings.findIndex((op) => op.id === id)),
      /** Plan [x, y] of opening `id`'s middle on its wall line. */
      openingCenter: (id: string) => {
        const op = plan.openings.find((o) => o.id === id);
        return op ? openingStrip2d(plan, op).center : null;
      },
      /** Active camera kind and drawn wall cells. */
      sceneInfo: () => view.info(),
      /** Client (CSS px) coordinates of a plan point (x, y, height), for driving real clicks. */
      planToClient: (x: number, y: number, z = 0) => {
        const r = canvas.getBoundingClientRect();
        const v = new Vector3(...planToWorld([x, y, z])).project(view.camera);
        return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height };
      },
      /** Speed (m/s) in the cell containing plan point (x, y, height). */
      speedAt: async (x: number, y: number, z: number) => {
        await rebuildChain; // never read a solver that is being replaced
        const i = Math.floor((x + g.margin) / g.dx), j = Math.floor((y + g.margin) / g.dx), k = g.nz === 1 ? 0 : Math.floor(z / g.dx) + 1;
        const c = await track(solver.readCells(new Uint32Array([idx(g, i, j, k)])));
        return Math.hypot(c[0], c[1], c[2]) * units.uScale;
      },
      /** Whether the cell containing plan point [x, y, height] is SOLID in the current cell types (what the solver has). */
      isCellSolid: ([x, y, z]: [number, number, number]) => {
        const i = Math.floor((x + g.margin) / g.dx), j = Math.floor((y + g.margin) / g.dx), k = g.nz === 1 ? 0 : Math.floor(z / g.dx) + 1;
        if (i < 0 || j < 0 || k < 0 || i >= g.nx || j >= g.ny || k >= g.nz) return false;
        return g.cellType[idx(g, i, j, k)] === CellType.SOLID;
      },
      furnitureCount: () => scenario.furniture.length,
      /** Whether every cell of opening `id` is SOLID in the current grid (closed). */
      openingIsSolid: (id: string) => {
        const o = plan.openings.findIndex((op) => op.id === id);
        return o >= 0 && openingCells(g, o).every((c) => g.cellType[c] === CellType.SOLID);
      },
      /** Requested and effective performance settings, whether a rebuild is running, and grid rebuilds so far. */
      perf: () => ({ settings: perf, effective: effective(), rebuilding: rebuildBusy, rebuilds: gridRebuilds }),
      /** Latest Cool % per room id at 1.1 m (null while the tracer is inactive), and whether it is running. */
      cool: () => ({ rooms: lastCool, active: tracer.active, sources: tracer.sourceCount }),
    };
    (window as unknown as { __debug: unknown }).__debug = {
      particleStats: async () => {
        await rebuildChain;
        return track(particles.stats());
      },
      glyphCount: () => glyphs.count,
      blockMesh: (id: string) => view.blockMesh(id),
    };
  }

  // Pointer handling on the canvas: aim-drag a standing fan's arrow tip, drag or rotate a furniture
  // block, place a fan or a block, or toggle an opening. A drag past 5 px is an orbit, not a click.
  // The aim and block drags disable OrbitControls and re-enable it on release.
  let down: { x: number; y: number } | null = null;
  let aiming: string | null = null;
  const aimTo = (ev: PointerEvent): void => {
    const fan = scenario.fans.find((f) => f.id === aiming);
    const at = view.pickFloor(ev);
    if (!fan || !at) return;
    const yaw = (Math.atan2(at[1] - fan.pos[1], at[0] - fan.pos[0]) * 180) / Math.PI;
    setScenario({ ...scenario, fans: scenario.fans.map((f) => (f.id === fan.id ? { ...f, dir: yawToDir(yaw, dirToYawTilt(f.dir).tilt) } : f)) });
  };
  /** Rounds to the millimetre, as editBlock does. */
  const mm = (v: number) => Math.round(v * 1000) / 1000;
  const dragBlock = (ev: PointerEvent): void => {
    const drag = blockDrag;
    const b = drag && scenario.furniture.find((x) => x.id === drag.id);
    if (!drag || !b) return;
    let moved: Block;
    if (drag.part === 'body') {
      const at = view.pickFloor(ev);
      if (!at) return;
      moved = { ...b, x: mm(at[0] + drag.offset[0]), y: mm(at[1] + drag.offset[1]) };
    } else {
      const at = view.pickPlane(ev, b.bottom + b.height);
      if (!at) return;
      // the handle sits at the (+length, +width) corner, atan2(width, length) off the block's axis
      const deg = ((Math.atan2(at[1] - b.y, at[0] - b.x) - Math.atan2(b.width, b.length)) * 180) / Math.PI;
      const snapped = ev.shiftKey ? deg : Math.round(deg / 15) * 15;
      moved = { ...b, rotationDeg: mm(((snapped % 360) + 360) % 360) % 360 };
    }
    if (moved.x === b.x && moved.y === b.y && moved.rotationDeg === b.rotationDeg) return;
    if (blockProblem(moved, plan) !== null) return; // e.g. the centre left the flat: stay at the last good spot
    setScenario({ ...scenario, furniture: scenario.furniture.map((x) => (x.id === b.id ? moved : x)) });
  };
  // Capture on the parent so this runs before OrbitControls' own pointerdown on the canvas, and so the
  // canvas never sees the press (no opening toggle, no placement).
  canvas.parentElement?.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || placing || placingBlock) return;
    const id = view.pickFanTip(ev);
    if (id !== null) {
      aiming = id;
      view.controls.enabled = false;
      ev.stopPropagation();
      selectFan(id);
      return;
    }
    const hitB = view.pickBlock(ev);
    const b = hitB && scenario.furniture.find((x) => x.id === hitB.id);
    if (!hitB || !b) return;
    const at = view.pickFloor(ev);
    blockDrag = { id: b.id, part: hitB.part, offset: at ? [b.x - at[0], b.y - at[1]] : [0, 0] };
    view.controls.enabled = false;
    ev.stopPropagation();
    if (selectedBlock !== b.id) selectBlock(b.id);
  }, true);
  window.addEventListener('pointermove', (ev) => {
    if (aiming) aimTo(ev);
    else if (blockDrag) dragBlock(ev);
  });
  // 2D: hovering an opening that is solid at the plan height explains why ("closed at this height (sill 1.2 m)")
  canvas.addEventListener('pointermove', (ev) => {
    if (ev.buttons !== 0) return;
    const tip = view.mode === '2d' ? view.openingTooltip(ev) ?? '' : '';
    if (canvas.title !== tip) canvas.title = tip;
  });
  const endAim = (): void => {
    if (blockDrag) {
      blockDrag = null;
      view.controls.enabled = true;
      if (composeWant && !rebuilding) composeNow(); // the throttled compose catches up on release
      return;
    }
    if (!aiming) return;
    aiming = null;
    view.controls.enabled = true;
  };
  window.addEventListener('pointerup', endAim);
  window.addEventListener('pointercancel', endAim);
  // Capture camera when the user leaves the tab — ensures state is saved even if nothing else triggers a hash update.
  window.addEventListener('blur', () => { scheduleHash(); });
  canvas.addEventListener('pointerdown', (ev) => { down = { x: ev.clientX, y: ev.clientY }; });
  canvas.addEventListener('pointerup', (ev) => {
    const d = down;
    down = null;
    if (!d || ev.button !== 0 || Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 5) return;
    if (placingBlock) {
      const at = view.pickFloor(ev);
      if (!at) return;
      if (scenario.furniture.length >= MAX_BLOCKS) { showToast(`At most ${MAX_BLOCKS} furniture blocks.`); return; }
      const candidate = blockFromPreset(placingBlock, [mm(at[0]), mm(at[1])], '');
      const why = blockProblem(candidate, plan);
      if (why) { showToast(why); return; }
      const block = { ...candidate, id: newBlockId(scenario.furniture) }; // ids are only used up by placed blocks
      setPlacingBlock(null);
      setScenario({ ...scenario, furniture: [...scenario.furniture, block] });
      selectBlock(block.id);
      return;
    }
    if (placing) {
      const at = view.pickFloor(ev);
      if (!at) return;
      const r = canPlaceFan(placing, at, plan, g, scenario.fans.length);
      if (!r.ok) { showToast(r.reason); return; }
      const fan = { ...makeFan(placing, at, plan), id: newFanId(scenario.fans) };
      setPlacing(null);
      setScenario({ ...scenario, fans: [...scenario.fans, fan] });
      selectFan(fan.id);
      return;
    }
    const o = view.pickOpening(ev);
    if (o === null) return;
    const id = plan.openings[o].id;
    setScenario({ ...scenario, open: { ...scenario.open, [id]: !(scenario.open[id] ?? plan.openings[o].initiallyOpen) } });
  });

  // Room stats: opening and interface samples gathered in one read, plus the 1.1 m slice, every STATS_READ_MS.
  // The sample lists depend on the grid, so rebuild() makes new ones.
  const makeSamples = (grid: Grid) => {
    const flux = buildFluxSamples(plan, grid);
    const face = buildInterfaceSamples(plan, grid);
    const fluxIdx = sampleIndices(flux), faceIdx = interfaceIndices(face);
    const gather = new Uint32Array(fluxIdx.length + faceIdx.length);
    gather.set(fluxIdx, 0);
    gather.set(faceIdx, fluxIdx.length);
    return { flux, face, nFlux: fluxIdx.length, gather, k: sliceRow(grid, STATS_HEIGHT) };
  };
  let samples = makeSamples(g);
  const devHistory: { t: number; flows: Record<string, number>; rooms: ReturnType<typeof roomStats> }[] = [];
  let statsBusy = false, lastStats = -Infinity;
  const refreshStats = async (): Promise<void> => {
    const sm = samples, tr = tracer, grid = g;
    // all copies are queued synchronously, right behind the latest steps
    const [cellsData, sliceData, coolData] = await Promise.all([
      solver.readCells(sm.gather), solver.readSlice(sm.k), tr.active ? tr.readSlice(sm.k) : null,
    ]);
    const flows = openingFlows(sm.flux, cellsData.subarray(0, 4 * sm.nFlux), units, grid);
    const mode2d = gridMode(grid) === '2d';
    // 2D: one layer, so a "flow" is m²/s per metre of height (ACH is hidden)
    if (mode2d) for (let n = 0; n < flows.length; n++) flows[n] /= grid.dx;
    const faceFlow = interfaceFlows(sm.face, cellsData.subarray(4 * sm.nFlux), units);
    const st = roomStats(plan, grid, flows, sliceData, sm.k, units, sm.face, faceFlow);
    const cool = coolData ? roomCool(plan, grid, coolData, sm.k) : null;
    lastCool = cool;
    panel.setStats(st, cool);
    labels.update(st, airconOn() ? cool : null, mode2d);
    if (import.meta.env.DEV) {
      // dev hook history: flows by opening id, positive = INTO the flat for exterior openings
      const byId: Record<string, number> = {};
      plan.openings.forEach((op, n) => { byId[op.id] = op.rooms[1] === 'outside' ? -flows[n] : flows[n]; });
      devHistory.push({ t: Math.max(0, pacer.completedSteps - simBase) * units.dt, flows: byId, rooms: st });
      if (devHistory.length > 400) devHistory.shift();
    }
  };

  let cells = cellsOf(g);
  let clock = new StepClock(MAX_STEPS_PER_FRAME);
  let pacer = new GpuPacer(MAX_BATCHES_IN_FLIGHT);

  let last = performance.now();
  let lastRead = -Infinity, reading = false;
  let failed = false;
  const fail = (e: unknown) => {
    if (failed) return;
    failed = true;
    view.renderer.setAnimationLoop(null);
    showError(`The simulation stopped: ${e instanceof Error ? e.message : String(e)}`);
    console.error(e);
  };
  device.lost.then((info) => {
    if (info.reason !== 'destroyed') fail(new Error(`the GPU device was lost (${info.message || 'no reason given'}). Reload the page to restart.`));
  });

  // Every promise that waits on GPU work using the grid objects (batches, readbacks) is tracked,
  // so rebuild() can wait for all of them before destroying anything.
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inFlight.add(p);
    const done = () => { inFlight.delete(p); };
    p.then(done, done);
    return p;
  };
  const idle = async (): Promise<void> => {
    do {
      await device.queue.onSubmittedWorkDone();
      await Promise.allSettled([...inFlight]);
    } while (inFlight.size > 0);
  };

  // ---------------------------------------------------------------------------------------------
  // Performance settings and the single rebuild path (also used by the 2D/3D switch later).
  // ---------------------------------------------------------------------------------------------
  const effective = () => ({
    dx: g.dx, margin: g.margin, particles: particles.count, mode: gridMode(g), z: gridMode(g) === '2d' ? (g as Grid2D).z : null,
  });
  const showEffective = (): void => {
    const mode = gridMode(g);
    $('mode').textContent = modeLabel(mode, g.dx, mode === '2d' ? (g as Grid2D).z : 0);
    panel.setMode(mode, mode === '2d' ? (g as Grid2D).z : perf.z2d);
    perfPanel.setMode(mode);
    $('dx').textContent = dxLabel(g.dx);
    $('margin').textContent = `${g.margin} m`;
    $('nparticles').textContent = String(particles.count);
  };
  let gridRebuilds = 0;
  let rebuildBusy = false;
  let rebuildQueued = false;
  let rebuildChain: Promise<void> = Promise.resolve();

  /** Re-applies smoke and arrows to freshly made particles and glyphs. */
  const restoreViz = (): void => {
    lastSlice = null; // a slice of the old grid does not fit the new glyphs
    glyphs.setVisible(arrowsOn);
    if (smoke.mode !== 'off') applySmoke();
    else particles.setVisible(false);
  };

  /**
   * One rebuild pass for the current `perf`: pause, wait until no batch or readback is in flight,
   * then either rebuild the grid (destroy the solver, particles, slice, glyphs, stats samples and
   * scene grid meshes; voxelize; recreate; re-apply the scenario with force) or only re-allocate
   * the particles, then resume. Nothing happens if the effective settings already match.
   */
  const rebuildOnce = async (reason: string): Promise<void> => {
    const want = perf;
    const mode = gridMode(g);
    const gridChange = want.mode !== mode || want.margin !== g.margin || (want.mode === '2d'
      ? want.res2d !== g.dx || want.z2d !== (g as Grid2D).z
      : want.resolution === 'auto' ? rebench || autoDx !== g.dx : want.resolution !== g.dx);
    const particleChange = want.particles !== particles.count;
    if (!gridChange && !particleChange) return;

    // Check the new grid fits before touching anything (Auto with a pending benchmark is checked as it runs).
    let next: Grid | null = null;
    if (gridChange) {
      try {
        next = plannedGrid(want);
      } catch (e) {
        if (!(e instanceof UserFacingError)) throw e;
        showToast(e.message);
        // back to what is in effect (Auto stays Auto if the current grid came from it)
        perf = { ...want, margin: g.margin as PerfSettings['margin'], mode };
        if (mode === '2d') perf = { ...perf, res2d: g.dx as PerfSettings['res2d'], z2d: (g as Grid2D).z as PerfSettings['z2d'] };
        else perf = { ...perf, resolution: want.resolution === 'auto' && autoDx === g.dx ? 'auto' : (g.dx as Resolution3d) };
        perfPanel.sync(perf);
        scheduleHash();
        return;
      }
    }

    // 1. pause
    rebuilding = true;
    const gridText = want.mode === '2d' ? `2D ${want.res2d} / z ${want.z2d}` : `${String(want.resolution)}`;
    console.info(`rebuild (${reason}): ${gridChange ? `grid ${gridText} / ${want.margin} m, ` : ''}${want.particles} particles`);
    // 2. wait until no batches or readbacks are in flight
    await idle();
    if (!gridChange) {
      particles.dispose();
      particles = createParticles(view, solver, want.particles);
      showEffective();
      rebuilding = false;
      restoreViz();
      return;
    }

    $('mlups').textContent = '–';
    $('rtf').textContent = '–';
    $('status').hidden = false;
    // 3. destroy the solver, particles, slice, glyphs and stats samples (scene grid meshes are swapped in 5)
    particles.dispose();
    glyphs.dispose();
    slice.dispose();
    active.destroy(); // tracer and solver
    // 4. voxelize at the new dx and margin (benchmarking Auto if it has to be measured), or rasterize the 2D plan
    if (!next) next = await measureAuto(want.margin);
    else await status(`Building the ${want.mode === '2d' ? '2D ' : ''}${dxLabel(next.dx)} grid…`);
    g = next;
    // 5. new solver and tracer (both start clean) and scene geometry; the view switches camera with the mode
    active = await createActiveSim(device, plan, g);
    ({ units, solver, tracer } = active);
    lastCool = null;
    view.setGrid(g);
    slice = createSlice(view.scene, g);
    slice.setHeight(sliceZ);
    particles = createParticles(view, solver, want.particles);
    glyphs = createGlyphs(view.scene, g);
    samples = makeSamples(g);
    cells = cellsOf(g);
    // 6. re-apply the scenario on the fresh grid
    applyScenario(scenario, null, true);
    // the clock restarts: a new solver is at rest at t = 0
    pacer = new GpuPacer(MAX_BATCHES_IN_FLIGHT);
    clock = new StepClock(MAX_STEPS_PER_FRAME);
    simBase = 0;
    inFlightSteps = 0;
    devHistory.length = 0;
    lastRead = lastStats = -Infinity;
    gridRebuilds++;
    perfPanel.setAutoDx(autoDx);
    showEffective();
    $('status').hidden = true;
    // 7. resume (smoke and arrows go back on in the same task, before any frame runs)
    rebuilding = false;
    restoreViz();
  };

  /**
   * Rebuilds for the current `perf`. A request made while one is running is queued, and runs once
   * after it with the latest settings. Resolves when no rebuild is left to run.
   */
  const rebuild = (reason: string): Promise<void> => {
    if (rebuildBusy) {
      rebuildQueued = true;
      return rebuildChain;
    }
    rebuildBusy = true;
    perfPanel.setBusy(true);
    rebuildChain = (async () => {
      try {
        let r = reason;
        do {
          rebuildQueued = false;
          await rebuildOnce(r);
          r = 'queued';
        } while (rebuildQueued);
      } catch (e) {
        fail(e);
      } finally {
        rebuildBusy = false;
        perfPanel.setBusy(false);
      }
    })();
    return rebuildChain;
  };

  /** New requested settings from the perf panel or the mode switch: stored in `p=`, then rebuilt as needed. */
  function setPerf(next: PerfSettings, reason: string): void {
    // picking Auto again re-measures; any other resolution cancels a pending measurement
    if (next.resolution !== 'auto') rebench = false;
    else if (perf.resolution !== 'auto') rebench = true;
    perf = next;
    perfPanel.sync(perf);
    scheduleHash();
    void rebuild(reason);
  }
  const perfPanel = createPerfPanel(perf, (next) => setPerf(next, 'settings'));
  // after the Simulation section
  const panelRoot = $('panel');
  panelRoot.insertBefore(perfPanel.el, $('sim-sec').nextSibling);
  perfPanel.setAutoDx(autoDx);
  perfPanel.sync(perf);
  showEffective();
  $('status').hidden = true;

  view.renderer.setAnimationLoop(() => {
    try {
      const now = performance.now();
      const frameDt = Math.min(0.25, (now - last) / 1000);
      last = now;
      if (rebuilding) {
        // paused: no steps or readbacks while the grid objects are replaced; the scene still draws
        view.render();
        labels.frame();
        return;
      }
      // Submit only while fewer than MAX_BATCHES_IN_FLIGHT batches are outstanding. A blocked frame
      // still adds its time to the clock, whose budget is capped at one batch (64 steps), so the
      // next batch catches up within that cap and a slow GPU shows real time < 1, not a backlog.
      if (sim.playing) clock.advance(sim.speed, units.stepsPerSecond, frameDt);
      if (sim.playing && pacer.canSubmit()) {
        const steps = clock.take();
        if (steps > 0) {
          solver.step(steps);
          particles.advance(steps);
          tracer.advance(steps);
          pacer.submitted(steps);
          inFlightSteps += steps;
          const p = pacer;
          track(device.queue.onSubmittedWorkDone().then(() => { p.completed(steps); inFlightSteps -= steps; }, fail));
        }
      }

      const sample = pacer.sample(now, cells, units.dt);
      if (sample) {
        $('mlups').textContent = sample.mlups.toFixed(0);
        $('rtf').textContent = sample.realTime.toFixed(2);
      }
      $('simt').textContent = (Math.max(0, pacer.completedSteps - simBase) * units.dt).toFixed(1);

      if (!statsBusy && now - lastStats >= STATS_READ_MS) {
        statsBusy = true;
        lastStats = now;
        track(refreshStats().catch(fail).finally(() => { statsBusy = false; }));
      }

      // Slice readback: the copy is queued right behind this frame's steps; the result lands
      // in a later frame. Never more than one in flight.
      if (!reading && now - lastRead >= SLICE_READ_MS) {
        reading = true;
        lastRead = now;
        const sl = slice, gl = glyphs, k = sl.k, z = viewZ(), uScale = units.uScale;
        track(Promise.all([solver.readSlice(k), coolOn ? tracer.readSlice(k) : null])
          .then(([data, cool]) => {
            if (sl.k !== k) return;
            sl.update(data, uScale, cool);
            lastSlice = { data, z };
            gl.update(data, z, uScale);
          })
          .catch(fail)
          .finally(() => { reading = false; }));
      }

      view.render();
      labels.frame();
    } catch (e) {
      fail(e);
    }
  });
}

class UserFacingError extends Error {}

main().catch((e: unknown) => {
  if (e instanceof UserFacingError) { showError(e.message); return; }
  console.error(e);
  showError(`Start-up failed: ${e instanceof Error ? e.message : String(e)}`);
});
