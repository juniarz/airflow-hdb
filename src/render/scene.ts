import {
  BoxGeometry, Color, ConeGeometry, CylinderGeometry, Group, HemisphereLight, DirectionalLight, InstancedMesh, Matrix4, Mesh,
  MeshBasicMaterial, MeshLambertMaterial, PerspectiveCamera, Plane, PlaneGeometry, Quaternion, Raycaster, Scene, SphereGeometry,
  Vector2, Vector3, WebGPURenderer, type Material, type OrthographicCamera,
} from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Floorplan } from '../plan/schema';
import { CellType, cellCenter, idx, type Grid } from '../plan/voxelize';
import { windVectorPlan } from '../sim/boundaries';
import type { Fan } from '../sim/fans';
import type { Block } from '../plan/furniture';
import { planToWorld, worldToPlan } from './coords';
import type { SimMode } from '../config';
import { gridMode } from '../sim/active';
import type { Grid2D } from '../sim2d/rasterize2d';
import { buildBlock2d, buildGrid2d, createFans2d, createTopCamera, solidAtHeight, solidTooltip, type Grid2dMeshes, type OpeningLook } from './view2d';

export type View = 'top' | 'isoNE' | 'isoSW' | 'front';

export interface SceneHandles {
  renderer: WebGPURenderer;
  device: GPUDevice;
  scene: Scene;
  /** The active camera: perspective (orbit) in 3D, orthographic top-down (pan and zoom) in 2D. */
  readonly camera: PerspectiveCamera | OrthographicCamera;
  /** The active camera's controls. */
  readonly controls: OrbitControls;
  /** 2D when the last setGrid grid has one layer. */
  readonly mode: SimMode;
  /** 3D camera presets; ignored in 2D (the plan view has no orbit). */
  setView(v: View): void;
  /** How opening `o` is drawn: open (green), closed (red), or solid at the 2D height (grey; 3D: never). */
  openingLook(o: number): OpeningLook;
  /** In 2D, the tooltip for a solid-at-this-height opening under the pointer ("closed at this height (sill 1.2 m)"), else null. */
  openingTooltip(ev: PointerEvent): string | null;
  /** Dev/test: which camera is active and how many wall cells are drawn. */
  info(): { camera: 'perspective' | 'orthographic'; wallCells: number };
  /** 3D camera state: `px,py,pz;tx,ty,tz` (position then target), or empty string for preset view. */
  getCam3dState(): string;
  /** 2D camera state: `zoom;panX,panZ`, or empty string for default frame. */
  getCam2dState(): string;
  setOpeningVisual(o: number, open: boolean): void;
  /** Index into plan.openings of the opening under the pointer, or null. */
  pickOpening(ev: PointerEvent): number | null;
  /** Plan metres [x, y] where the pointer ray meets the floor (height 0), or null. */
  pickFloor(ev: PointerEvent): [number, number] | null;
  /** Rebuilds the fan meshes (a disc, or an aircon's white box, and a direction arrow each); the selected fan is highlighted. */
  setFans(fans: readonly Fan[], selectedId: string | null): void;
  /** Id of the standing fan whose arrow tip is under the pointer, or null. */
  pickFanTip(ev: PointerEvent): string | null;
  /** Rebuilds the furniture meshes (one box each, plus a rotate handle on the selected one). */
  setBlocks(blocks: readonly Block[], selectedId: string | null): void;
  /** The block under the pointer: its rotate handle (nearest first) or its body; null if none. */
  pickBlock(ev: PointerEvent): { id: string; part: 'body' | 'rotate' } | null;
  /** Plan [x, y] where the pointer ray meets the horizontal plane at height `z`, or null. */
  pickPlane(ev: PointerEvent, z: number): [number, number] | null;
  /** Dev/test: world-space size and centre height of a block's box mesh, or null. */
  blockMesh(id: string): { length: number; width: number; height: number; centreZ: number } | null;
  /** Renders one frame (call from the animation loop). */
  render(): void;
  /**
   * Rebuilds the ground, wall and opening meshes for a new grid (renderer and fans are kept). A one-layer
   * grid switches to the 2D view (flat cells, opening strips, top camera), a 3D grid back to the 3D view.
   * Opening colours restart at each opening's initiallyOpen; re-apply the scenario (fans and furniture
   * too: their meshes depend on the mode) afterwards.
   */
  setGrid(g: Grid): void;
}

const WALL = new Color(0xc9ccd4);
const WALL_STRUCTURAL = new Color(0x4a4f5c);
const OPEN = new Color(0x22c55e);
const CLOSED = new Color(0xef4444);
const FAN_COLOR = new Color(0x1d4ed8);
const FAN_SELECTED = new Color(0xf59e0b);
const AIRCON_COLOR = new Color(0xf8fafc);
/** Aircon indoor unit box (m): width along the wall, height, depth off the wall; its arrow is this much shorter. */
const AIRCON_BOX = { w: 0.8, h: 0.25, d: 0.2 } as const;
const AIRCON_ARROW = 0.6;
const Z_AXIS = new Vector3(0, 0, 1);
/** Length (m) of the direction arrow beyond the hub. */
const ARROW_LEN = 0.7;
const Y_AXIS = new Vector3(0, 1, 0);
const WOOD = new Color(0xa0703c);
const WOOD_SELECTED = new Color(0xf59e0b);
const HANDLE = new Color(0x1d4ed8);
/** Radius (m) of a block's rotate handle. */
const HANDLE_R = 0.09;

/** Plan position of a block's rotate handle: its (+length, +width) corner. */
export function blockHandlePlan(b: Block): [number, number] {
  const t = (b.rotationDeg * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t);
  const u = b.length / 2, v = b.width / 2;
  return [b.x + u * c - v * s, b.y + u * s + v * c];
}

/** Plan (x, y, height) as a three.js world Vector3 (coords.ts: plan x -> x, plan y -> +z, height -> y). */
const worldVec = (x: number, y: number, z: number): Vector3 => new Vector3(...planToWorld([x, y, z]));

function planBounds(plan: Floorplan) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const w of plan.walls) for (const p of [w.a, w.b]) {
    x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
    y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
  }
  return { x0, x1, y0, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, size: Math.hypot(x1 - x0, y1 - y0) };
}

/**
 * Three.js view of the flat. Pass the solver's `device` so the renderer and the LBM share one
 * GPUDevice (three 0.187's WebGPUBackend takes a `device` parameter and then skips its own
 * adapter/device request); without one, the renderer creates its own and `device` is read back
 * from `renderer.backend.device` after init.
 */
export async function createScene(canvas: HTMLCanvasElement, plan: Floorplan, g0: Grid, device?: GPUDevice): Promise<SceneHandles> {
  const renderer = new WebGPURenderer({ canvas, antialias: true, ...(device ? { device } : {}) } as ConstructorParameters<typeof WebGPURenderer>[0]);
  await renderer.init();
  const dev = (renderer.backend as unknown as { device: GPUDevice | null }).device;
  if (!dev) throw new Error('WebGPURenderer initialised without a WebGPU device (WebGL fallback is not supported).');
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  renderer.setClearColor(0xeef1f5);

  const scene = new Scene();
  scene.add(new HemisphereLight(0xffffff, 0x8890a0, 2.2));
  const sun = new DirectionalLight(0xffffff, 1.4);
  sun.position.set(-8, 20, 6);
  scene.add(sun);

  const b = planBounds(plan);
  const target = worldVec(b.cx, b.cy, 0);

  /** Ground under the whole domain, just below the floor so the slice and walls sit on it. */
  const makeGround = (g: Grid) => {
    const ground = new Mesh(
      new PlaneGeometry(g.nx * g.dx, g.ny * g.dx),
      new MeshBasicMaterial({ color: 0xd9dde4 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set((g.nx * g.dx) / 2 - g.margin, -0.01, (g.ny * g.dx) / 2 - g.margin);
    scene.add(ground);
    return ground;
  };
  /** 3D ground, wall and opening meshes for grid `g` (everything in the scene that depends on the grid). */
  const buildGrid = (g: Grid) => {
    const ground = makeGround(g);

    // Wall cells: SOLID, 1 <= k <= nz-2, not part of an opening (openings get their own mesh, so a
    // toggle only recolours). The flat's interior rows have no other SOLID cells, so this excludes the
    // floor/ceiling slabs and leaves the margin (INLET/OUTLET/FLUID there) empty.
    const wallCells: number[] = [];
    const openingCellsList: number[] = [];
    const openingOf: number[] = []; // instance -> opening index
    for (let k = 1; k <= g.nz - 2; k++)
      for (let j = 0; j < g.ny; j++)
        for (let i = 0; i < g.nx; i++) {
          const c = idx(g, i, j, k);
          if (g.openingId[c] > 0) { openingCellsList.push(c); openingOf.push(g.openingId[c] - 1); }
          else if (g.cellType[c] === CellType.SOLID) wallCells.push(c);
        }
    const cube = new BoxGeometry(g.dx, g.dx, g.dx);
    const m = new Matrix4();
    const placeCell = (mesh: InstancedMesh, n: number, c: number) => {
      const i = c % g.nx, j = Math.floor(c / g.nx) % g.ny, k = Math.floor(c / (g.nx * g.ny));
      const [x, y, z] = cellCenter(g, i, j, k);
      const p = worldVec(x, y, z);
      m.makeTranslation(p.x, p.y, p.z);
      mesh.setMatrixAt(n, m);
    };

    const walls = new InstancedMesh(
      cube,
      new MeshLambertMaterial({ transparent: true, opacity: 0.35, depthWrite: false }),
      Math.max(1, wallCells.length),
    );
    walls.name = 'walls';
    walls.count = wallCells.length;
    wallCells.forEach((c, n) => {
      placeCell(walls, n, c);
      walls.setColorAt(n, g.structural[c] ? WALL_STRUCTURAL : WALL);
    });
    walls.renderOrder = 2;
    scene.add(walls);

    const openings = new InstancedMesh(
      cube,
      new MeshLambertMaterial({ transparent: true, opacity: 0.55, depthWrite: false }),
      Math.max(1, openingCellsList.length),
    );
    openings.name = 'openings';
    openings.count = openingCellsList.length;
    const instancesOf: number[][] = plan.openings.map(() => []);
    openingCellsList.forEach((c, n) => {
      placeCell(openings, n, c);
      instancesOf[openingOf[n]].push(n);
      openings.setColorAt(n, plan.openings[openingOf[n]].initiallyOpen ? OPEN : CLOSED);
    });
    openings.renderOrder = 3;
    scene.add(openings);
    for (const mesh of [walls, openings]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
    const openState = plan.openings.map((op) => op.initiallyOpen);
    return { kind: '3d' as const, ground, walls, openings, cube, instancesOf, openingOf, wallCount: wallCells.length, openState };
  };
  type GridMeshes = ReturnType<typeof buildGrid> | { kind: '2d'; ground: Mesh; m2: Grid2dMeshes; z: number };
  const build = (g: Grid): GridMeshes => {
    if (gridMode(g) === '3d') return buildGrid(g);
    const z = (g as Grid2D).z;
    return { kind: '2d', ground: makeGround(g), m2: buildGrid2d(scene, plan, g, z), z };
  };
  let grid: GridMeshes = build(g0);
  let curGrid: Grid = g0;
  /** Replaces the grid meshes with ones for `g`; opening colours start at each opening's initiallyOpen. */
  const setGrid = (g: Grid) => {
    scene.remove(grid.ground);
    (grid.ground.material as Material).dispose();
    grid.ground.geometry.dispose();
    if (grid.kind === '3d') {
      for (const mesh of [grid.walls, grid.openings]) {
        scene.remove(mesh);
        (mesh.material as Material).dispose();
      }
      grid.walls.dispose();
      grid.openings.dispose();
      grid.cube.dispose();
    } else {
      grid.m2.dispose();
    }
    const was = grid.kind;
    grid = build(g);
    curGrid = g;
    if (grid.kind !== was) useCamera(grid.kind);
    if (grid.kind === '2d') top.frame(g, aspect());
  };

  const camera3d = new PerspectiveCamera(45, 1, 0.1, 500);
  const controls3d = new OrbitControls(camera3d, canvas);
  controls3d.enableDamping = true;
  controls3d.target.copy(target);
  const top = createTopCamera(canvas);
  let camera: PerspectiveCamera | OrthographicCamera = camera3d;
  let controls: OrbitControls = controls3d;
  const useCamera = (mode: SimMode) => {
    camera = mode === '2d' ? top.camera : camera3d;
    controls = mode === '2d' ? top.controls : controls3d;
    controls3d.enabled = mode === '3d';
    top.controls.enabled = mode === '2d';
  };
  const aspect = () => (canvas.clientWidth || window.innerWidth) / (canvas.clientHeight || window.innerHeight);

  const resize = () => {
    const w = canvas.clientWidth || window.innerWidth, h = canvas.clientHeight || window.innerHeight;
    renderer.setSize(w, h, false);
    camera3d.aspect = w / h;
    camera3d.updateProjectionMatrix();
    top.resize(w / h);
  };
  resize();
  window.addEventListener('resize', resize);
  useCamera(grid.kind);
  if (grid.kind === '2d') top.frame(g0, aspect());

  /** Horizontal unit vector (world x, z) pointing toward compass bearing `deg`. */
  const toward = (deg: number) => {
    const [px, py] = windVectorPlan(deg + 180, plan.northAngleDeg);
    return worldVec(px, py, 0);
  };
  const dist = b.size * 1.25;
  const place3d = (v: View) => {
    const t = controls3d.target;
    const camera = camera3d;
    if (v === 'top') {
      // tiny offset toward three +z (plan +y), so screen-up is three -z = plan -y: the drawing's top edge
      camera.position.set(t.x, t.y + dist * 1.1, t.z + 0.001);
    } else if (v === 'front') {
      const d = toward(180).multiplyScalar(dist);
      camera.position.set(t.x + d.x, t.y + dist * 0.35, t.z + d.z);
    } else {
      const d = toward(v === 'isoNE' ? 45 : 225).multiplyScalar(dist * 0.75);
      camera.position.set(t.x + d.x, t.y + dist * 0.75, t.z + d.z);
    }
    camera.lookAt(t);
    controls3d.update();
  };
  const setView = (v: View) => {
    if (grid.kind === '3d') place3d(v); // the plan view has no orbit presets
  };
  // the 3D camera starts at isoSW even when the first grid is 2D, so switching to 3D shows the usual view
  place3d('isoSW');

  const setOpeningVisual = (o: number, open: boolean) => {
    if (grid.kind === '2d') {
      if (!plan.openings[o]) throw new RangeError(`setOpeningVisual: no opening ${o}`);
      grid.m2.setLook(o, open);
      return;
    }
    grid.openState[o] = open;
    const { instancesOf, openings } = grid;
    const list = instancesOf[o];
    if (!list) throw new RangeError(`setOpeningVisual: no opening ${o}`);
    for (const n of list) openings.setColorAt(n, open ? OPEN : CLOSED);
    if (openings.instanceColor) openings.instanceColor.needsUpdate = true;
  };

  const raycaster = new Raycaster();
  const ndc = new Vector2();
  const aim = (ev: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
  };
  const floor = new Plane(new Vector3(0, 1, 0), 0);
  const hit = new Vector3();

  // Fans: rebuilt wholesale on every change (at most 16).
  const fanGroup = new Group();
  scene.add(fanGroup);
  const discGeo = new CylinderGeometry(0.5, 0.5, 0.04, 32);
  const shaftGeo = new CylinderGeometry(0.02, 0.02, ARROW_LEN - 0.15, 8);
  const tipGeo = new ConeGeometry(0.06, 0.15, 12);
  const hitGeo = new SphereGeometry(0.22, 8, 6);
  const boxGeo = new BoxGeometry(1, 1, 1);
  const hitMat = new MeshBasicMaterial({ visible: false });
  // Shared by every fan mesh and never recreated, so rebuilding while aiming allocates no materials.
  const fanMat = new MeshLambertMaterial({ color: FAN_COLOR, transparent: true, opacity: 1 });
  const fanSelectedMat = new MeshLambertMaterial({ color: FAN_SELECTED, transparent: true, opacity: 1 });
  const airconMat = new MeshLambertMaterial({ color: AIRCON_COLOR, transparent: true, opacity: 1 });
  let tipHits: Mesh[] = [];
  const fans2d = createFans2d(fanGroup);
  const setFans = (fans: readonly Fan[], selectedId: string | null) => {
    for (const c of [...fanGroup.children]) fanGroup.remove(c);
    tipHits = [];
    if (grid.kind === '2d') {
      tipHits = fans2d.build(fans, selectedId, grid.z);
      return;
    }
    for (const f of fans) {
      const mat = f.id === selectedId ? fanSelectedMat : fanMat;
      const d = new Vector3(f.dir[0], f.dir[2], f.dir[1]).normalize(); // plan dir -> world
      const q = new Quaternion().setFromUnitVectors(Y_AXIS, d);
      const hub = worldVec(...f.pos);
      if (f.kind === 'aircon') {
        // White box with its back on the wall face (the hub is 0.15 m off the face), plus a short arrow.
        const nh = new Vector3(d.x, 0, d.z).normalize();
        const box = new Mesh(boxGeo, f.id === selectedId ? fanSelectedMat : airconMat);
        box.scale.set(AIRCON_BOX.w, AIRCON_BOX.h, AIRCON_BOX.d);
        box.quaternion.setFromUnitVectors(Z_AXIS, nh);
        box.position.copy(hub).addScaledVector(nh, AIRCON_BOX.d / 2 - 0.15);
        const len = (ARROW_LEN - 0.15) * AIRCON_ARROW;
        const shaft = new Mesh(shaftGeo, mat);
        shaft.scale.set(1, AIRCON_ARROW, 1);
        shaft.quaternion.copy(q);
        shaft.position.copy(hub).addScaledVector(d, len / 2 + 0.02);
        const tip = new Mesh(tipGeo, mat);
        tip.quaternion.copy(q);
        tip.position.copy(hub).addScaledVector(d, len + 0.02 + 0.075);
        fanGroup.add(box, shaft, tip);
        continue;
      }
      const diameter = f.diameter ?? (f.kind === 'ceiling' ? 1.2 : 0.4);
      const disc = new Mesh(discGeo, mat);
      disc.scale.set(diameter, 1, diameter);
      disc.quaternion.copy(q);
      disc.position.copy(hub);
      const shaft = new Mesh(shaftGeo, mat);
      shaft.quaternion.copy(q);
      shaft.position.copy(hub).addScaledVector(d, (ARROW_LEN - 0.15) / 2 + 0.02);
      const tipPos = hub.clone().addScaledVector(d, ARROW_LEN - 0.075);
      const tip = new Mesh(tipGeo, mat);
      tip.quaternion.copy(q);
      tip.position.copy(tipPos);
      fanGroup.add(disc, shaft, tip);
      if (f.kind === 'standing') {
        const hit = new Mesh(hitGeo, hitMat);
        hit.position.copy(tipPos);
        hit.userData.fanId = f.id;
        fanGroup.add(hit);
        tipHits.push(hit);
      }
    }
    fanGroup.updateMatrixWorld(true);
  };

  // Furniture: one box per block (at most 40), shared materials, rebuilt wholesale on every change.
  const blockGroup = new Group();
  scene.add(blockGroup);
  const blockMat = new MeshLambertMaterial({ color: WOOD, transparent: true, opacity: 0.6, depthWrite: false });
  const blockSelectedMat = new MeshLambertMaterial({ color: WOOD_SELECTED, transparent: true, opacity: 0.6, depthWrite: false });
  const handleMat = new MeshLambertMaterial({ color: HANDLE });
  const handleGeo = new SphereGeometry(HANDLE_R, 12, 8);
  // 2D: opaque wood where a block is SOLID at the plane height, faint where it is above or below it
  const block2dMat = new MeshBasicMaterial({ color: WOOD });
  const block2dFaint = new MeshBasicMaterial({ color: WOOD, transparent: true, opacity: 0.25, depthWrite: false });
  let blockBodies: Mesh[] = [];
  let blockHandles: Mesh[] = [];
  const setBlocks = (blocks: readonly Block[], selectedId: string | null) => {
    for (const c of [...blockGroup.children]) blockGroup.remove(c);
    blockBodies = [];
    blockHandles = [];
    if (grid.kind === '2d') {
      const z = grid.z;
      for (const b of blocks) {
        const body = buildBlock2d(b, curGrid, z, b.id === selectedId ? blockSelectedMat : block2dMat, block2dFaint, boxGeo);
        blockGroup.add(body);
        blockBodies.push(body);
        if (b.id === selectedId) {
          const [hx, hy] = blockHandlePlan(b);
          const handle = new Mesh(handleGeo, handleMat);
          handle.position.copy(worldVec(hx, hy, z + 0.08));
          handle.userData.blockId = b.id;
          blockGroup.add(handle);
          blockHandles.push(handle);
        }
      }
      blockGroup.updateMatrixWorld(true);
      return;
    }
    for (const b of blocks) {
      const body = new Mesh(boxGeo, b.id === selectedId ? blockSelectedMat : blockMat);
      // local x = length, y = height, z = width; world yaw is minus the plan rotation (plan y -> world +z)
      body.scale.set(b.length, b.height, b.width);
      body.rotation.y = (-b.rotationDeg * Math.PI) / 180;
      body.position.copy(worldVec(b.x, b.y, b.bottom + b.height / 2));
      body.userData.blockId = b.id;
      body.renderOrder = 4;
      blockGroup.add(body);
      blockBodies.push(body);
      if (b.id === selectedId) {
        const [hx, hy] = blockHandlePlan(b);
        const handle = new Mesh(handleGeo, handleMat);
        handle.position.copy(worldVec(hx, hy, b.bottom + b.height + HANDLE_R));
        handle.userData.blockId = b.id;
        blockGroup.add(handle);
        blockHandles.push(handle);
      }
    }
    blockGroup.updateMatrixWorld(true);
  };
  const plane = new Plane(new Vector3(0, 1, 0), 0);

  return {
    renderer, device: dev, setFans, setGrid, setBlocks,
    get camera() { return camera; },
    get controls() { return controls; },
    get mode() { return grid.kind; },
    openingLook(o) {
      if (grid.kind === '2d') return grid.m2.look(o);
      return grid.openState[o] ? 'open' : 'closed';
    },
    openingTooltip(ev) {
      if (grid.kind !== '2d') return null;
      aim(ev);
      const h = raycaster.intersectObjects(grid.m2.strips, false)[0];
      if (!h) return null;
      const op = plan.openings[h.object.userData.opening as number];
      return solidAtHeight(op, grid.z) ? solidTooltip(op, grid.z) : null;
    },
    info() {
      return { camera: grid.kind === '2d' ? 'orthographic' : 'perspective', wallCells: grid.kind === '2d' ? grid.m2.wallCount : grid.wallCount };
    },
    getCam3dState(): string {
      const p = camera3d.position, t = controls3d.target;
      return `${p.x},${p.y},${p.z};${t.x},${t.y},${t.z}`;
    },
    getCam2dState(): string {
      const z = top.camera.zoom;
      const t = top.controls.target;
      return `${z};${t.x},${t.z}`;
    },
    pickBlock(ev) {
      aim(ev);
      const hh = raycaster.intersectObjects(blockHandles, false)[0];
      if (hh) return { id: hh.object.userData.blockId as string, part: 'rotate' };
      const hb = raycaster.intersectObjects(blockBodies, false)[0];
      return hb ? { id: hb.object.userData.blockId as string, part: 'body' } : null;
    },
    pickPlane(ev, z) {
      aim(ev);
      plane.constant = -z; // world y = height
      if (!raycaster.ray.intersectPlane(plane, hit)) return null;
      const [px, py] = worldToPlan([hit.x, hit.y, hit.z]);
      return [px, py];
    },
    blockMesh(id) {
      const m = blockBodies.find((x) => x.userData.blockId === id);
      return m ? { length: m.scale.x, width: m.scale.z, height: m.scale.y, centreZ: m.position.y } : null;
    },
    pickFanTip(ev) {
      aim(ev);
      const h = raycaster.intersectObjects(tipHits, false)[0];
      return h ? (h.object.userData.fanId as string) : null;
    },
    scene, setView, setOpeningVisual,
    pickOpening(ev) {
      aim(ev);
      if (grid.kind === '2d') {
        const h2 = raycaster.intersectObjects(grid.m2.strips, false)[0];
        return h2 ? (h2.object.userData.opening as number) : null;
      }
      const h = raycaster.intersectObject(grid.openings, false)[0];
      return h && h.instanceId !== undefined ? grid.openingOf[h.instanceId] : null;
    },
    pickFloor(ev) {
      aim(ev);
      if (!raycaster.ray.intersectPlane(floor, hit)) return null;
      const [px, py] = worldToPlan([hit.x, hit.y, hit.z]);
      return [px, py];
    },
    render() {
      controls.update();
      renderer.render(scene, camera);
    },
  };
}
