import {
  BoxGeometry, Color, ConeGeometry, CylinderGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, OrthographicCamera,
  Quaternion, SphereGeometry, Vector3, type Material, type Scene,
} from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { MOUSE } from 'three/webgpu';
import type { SimMode } from '../config';
import { dxLabel } from '../config';
import { wallLength, wallPoint } from '../plan/geometry';
import { blockCoversHeight, type Block } from '../plan/furniture';
import type { Floorplan, Opening } from '../plan/schema';
import { CellType, cellCenter, type Grid } from '../plan/voxelize';
import type { Fan } from '../sim/fans';
import { AIRCON } from '../sim/fans';
import { planToWorld } from './coords';

/**
 * The 2D (plan) view: an orthographic camera straight down with pan and zoom only, and flat geometry at
 * the 2D grid's height. Everything here sits a little above the plane height `z` so it draws over the
 * speed slice, in this order: slice (z), walls, opening strips, furniture, smoke, arrows, fans.
 */

/** Heights above the plane (m) of each 2D layer; the slice is at the plane itself. */
export const LAYER_2D = { walls: 0.01, openings: 0.02, blocks: 0.03, smoke: 0.04, glyphs: 0.05, fans: 0.06 } as const;

/** Whether opening `op` is solid at plan height z: outside its sill-to-head band (open band: sill <= z < head). */
export function solidAtHeight(op: Opening, z: number): boolean {
  return z < op.sill || z >= op.head;
}

/** Tooltip for an opening that is solid at height z, e.g. "closed at this height (sill 1.2 m)". */
export function solidTooltip(op: Opening, z: number): string {
  return z < op.sill ? `${op.id}: closed at this height (sill ${op.sill} m)` : `${op.id}: closed at this height (head ${op.head} m)`;
}

/** HUD mode line: "2D · 5 cm · z 1.1 m", or "3D". */
export function modeLabel(mode: SimMode, dx: number, z: number): string {
  return mode === '2d' ? `2D · ${dxLabel(dx)} · z ${z} m` : '3D';
}

/** Plan rectangle of an opening's strip: centre on the wall line at the opening's middle, unit direction along the wall. */
export function openingStrip2d(plan: Floorplan, op: Opening): { center: [number, number]; along: [number, number]; length: number; thickness: number } {
  const w = plan.walls.find((x) => x.id === op.wallId);
  if (!w) throw new Error(`openingStrip2d: opening '${op.id}' has no wall '${op.wallId}'`);
  const len = wallLength(w);
  const along: [number, number] = len === 0 ? [1, 0] : [(w.b[0] - w.a[0]) / len, (w.b[1] - w.a[1]) / len];
  const c = wallPoint(w, op.offset + op.width / 2);
  return { center: [c[0], c[1]], along, length: op.width, thickness: w.thickness };
}

const worldVec = (x: number, y: number, z: number): Vector3 => new Vector3(...planToWorld([x, y, z]));
/** World yaw (about +y) that turns local +x onto plan direction (ux, uy) (plan y -> world +z). */
const yawOf = (ux: number, uy: number) => -Math.atan2(uy, ux);

const WALL_2D = new Color(0x2b2f38);
export type OpeningLook = 'open' | 'closed' | 'solid';
const LOOK_COLOR: Record<OpeningLook, number> = { open: 0x22c55e, closed: 0xef4444, solid: 0x9aa0aa };

/** Orthographic top-down camera with pan (left drag) and zoom; no orbit. */
export function createTopCamera(canvas: HTMLCanvasElement): { camera: OrthographicCamera; controls: OrbitControls; frame(g: Grid, aspect: number): void; resize(aspect: number): void } {
  const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 200);
  camera.up.set(0, 0, -1); // screen-up = world -z = plan -y: the plan as drawn, as the 3D top view
  const controls = new OrbitControls(camera, canvas);
  controls.enableRotate = false;
  controls.screenSpacePanning = true;
  controls.enableDamping = false;
  controls.mouseButtons = { LEFT: MOUSE.PAN, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN };
  controls.enabled = false;
  let half = { w: 10, h: 10 };
  const apply = (aspect: number) => {
    // fit the domain (half.w x half.h) inside the viewport at zoom 1
    const hh = Math.max(half.h, half.w / aspect);
    camera.left = -hh * aspect; camera.right = hh * aspect; camera.top = hh; camera.bottom = -hh;
    camera.updateProjectionMatrix();
  };
  return {
    camera, controls,
    frame(g, aspect) {
      const w = g.nx * g.dx, h = g.ny * g.dx;
      half = { w: (w / 2) * 1.02, h: (h / 2) * 1.02 };
      const c = worldVec(w / 2 - g.margin, h / 2 - g.margin, 0);
      controls.target.copy(c);
      camera.position.set(c.x, 50, c.z);
      camera.zoom = 1;
      camera.lookAt(c);
      apply(aspect);
      controls.update();
    },
    resize: apply,
  };
}

/** Flat dark wall cells (base geometry SOLID, not an opening) and one strip per opening, at height z. */
export function buildGrid2d(scene: Scene, plan: Floorplan, g: Grid, z: number) {
  const base = g.baseCellType ?? g.cellType;
  const wallCells: number[] = [];
  for (let c = 0; c < g.nx * g.ny; c++) if (base[c] === CellType.SOLID && g.openingId[c] === 0) wallCells.push(c);
  const cube = new BoxGeometry(g.dx, 0.005, g.dx);
  const wallMat = new MeshBasicMaterial({ color: WALL_2D });
  const walls = new InstancedMesh(cube, wallMat, Math.max(1, wallCells.length));
  walls.name = 'walls';
  walls.count = wallCells.length;
  const m = new Matrix4();
  wallCells.forEach((c, n) => {
    const i = c % g.nx, j = (c - i) / g.nx;
    const [x, y] = cellCenter(g, i, j, 0);
    const p = worldVec(x, y, z + LAYER_2D.walls);
    m.makeTranslation(p.x, p.y, p.z);
    walls.setMatrixAt(n, m);
  });
  walls.instanceMatrix.needsUpdate = true;
  walls.computeBoundingSphere();
  walls.renderOrder = 2;
  scene.add(walls);

  const stripGeo = new BoxGeometry(1, 0.005, 1);
  const mats: Record<OpeningLook, MeshBasicMaterial> = {
    open: new MeshBasicMaterial({ color: LOOK_COLOR.open }),
    closed: new MeshBasicMaterial({ color: LOOK_COLOR.closed }),
    solid: new MeshBasicMaterial({ color: LOOK_COLOR.solid }),
  };
  const looks: OpeningLook[] = [];
  const strips = plan.openings.map((op, o) => {
    const s = openingStrip2d(plan, op);
    const mesh = new Mesh(stripGeo, mats.open);
    // a little thicker than the wall so the strip reads over the wall cells
    mesh.scale.set(s.length, 1, Math.max(s.thickness, g.dx) + 0.04);
    mesh.rotation.y = yawOf(s.along[0], s.along[1]);
    mesh.position.copy(worldVec(s.center[0], s.center[1], z + LAYER_2D.openings));
    mesh.userData.opening = o;
    mesh.renderOrder = 3;
    scene.add(mesh);
    looks.push('open');
    return mesh;
  });
  const setLook = (o: number, open: boolean) => {
    const look: OpeningLook = solidAtHeight(plan.openings[o], z) ? 'solid' : open ? 'open' : 'closed';
    looks[o] = look;
    strips[o].material = mats[look];
  };
  plan.openings.forEach((op, o) => setLook(o, op.initiallyOpen));
  for (const s of strips) s.updateMatrixWorld(true);
  return {
    walls, strips, wallCount: wallCells.length, setLook, look: (o: number) => looks[o],
    dispose() {
      scene.remove(walls);
      for (const s of strips) scene.remove(s);
      walls.dispose();
      cube.dispose();
      stripGeo.dispose();
      wallMat.dispose();
      for (const k of Object.keys(mats) as OpeningLook[]) mats[k].dispose();
    },
  };
}
export type Grid2dMeshes = ReturnType<typeof buildGrid2d>;

const FAN_2D = new Color(0x1d4ed8);
const FAN_2D_SELECTED = new Color(0xf59e0b);
const FAN_2D_OFF = new Color(0x9aa0aa);
/** Length (m) of a 2D fan's flat arrow. */
const ARROW_2D = 0.6;

/** Flat 2D fan icons. `tipHits` are the standing fans' invisible aim handles (as in 3D). */
export function createFans2d(group: Group) {
  const box = new BoxGeometry(1, 1, 1);
  const tip = new ConeGeometry(0.08, 0.18, 12);
  const disc = new CylinderGeometry(0.5, 0.5, 0.01, 32);
  const hitGeo = new SphereGeometry(0.22, 8, 6);
  const mat = new MeshBasicMaterial({ color: FAN_2D });
  const selMat = new MeshBasicMaterial({ color: FAN_2D_SELECTED });
  const airMat = new MeshBasicMaterial({ color: 0xf8fafc });
  const offMat = new MeshBasicMaterial({ color: FAN_2D_OFF, transparent: true, opacity: 0.5, depthWrite: false });
  const hitMat = new MeshBasicMaterial({ visible: false });
  const up = new Vector3(0, 1, 0);
  return {
    build(fans: readonly Fan[], selectedId: string | null, z: number): Mesh[] {
      const tipHits: Mesh[] = [];
      const y = z + LAYER_2D.fans;
      for (const f of fans) {
        const m = f.id === selectedId ? selMat : mat;
        if (f.kind === 'ceiling') {
          // not simulated in 2D: a greyed disc
          const d = new Mesh(disc, f.id === selectedId ? selMat : offMat);
          const dia = f.diameter ?? 1.2;
          d.scale.set(dia, 1, dia);
          d.position.copy(worldVec(f.pos[0], f.pos[1], y));
          group.add(d);
          continue;
        }
        const h = Math.hypot(f.dir[0], f.dir[1]);
        if (h < 1e-6) continue;
        const ux = f.dir[0] / h, uy = f.dir[1] / h;
        const yaw = yawOf(ux, uy);
        const hub = worldVec(f.pos[0], f.pos[1], y);
        const dirW = worldVec(ux, uy, 0);
        // the actuator: a bar across the flow (length along the local z axis)
        const len = f.kind === 'aircon' ? (f.width ?? AIRCON.width) : (f.diameter ?? 0.4);
        const bar = new Mesh(box, f.kind === 'aircon' && f.id !== selectedId ? airMat : m);
        bar.scale.set(f.kind === 'aircon' ? 0.2 : 0.06, 0.01, len);
        bar.rotation.y = yaw;
        bar.position.copy(hub);
        if (f.kind === 'aircon') bar.position.addScaledVector(dirW, -0.05); // the indoor unit's box, against the wall
        const shaft = new Mesh(box, m);
        shaft.scale.set(ARROW_2D - 0.18, 0.01, 0.04);
        shaft.rotation.y = yaw;
        shaft.position.copy(hub).addScaledVector(dirW, (ARROW_2D - 0.18) / 2);
        const cone = new Mesh(tip, m);
        cone.quaternion.copy(new Quaternion().setFromUnitVectors(up, dirW));
        const tipPos = hub.clone().addScaledVector(dirW, ARROW_2D - 0.09);
        cone.position.copy(tipPos);
        group.add(bar, shaft, cone);
        if (f.kind === 'standing') {
          const hit = new Mesh(hitGeo, hitMat);
          hit.position.copy(tipPos);
          hit.userData.fanId = f.id;
          group.add(hit);
          tipHits.push(hit);
        }
      }
      group.updateMatrixWorld(true);
      return tipHits;
    },
  };
}

/**
 * Flat 2D furniture: a wood rectangle per block that covers the plane height (it is SOLID there), a faint
 * one for blocks above or below it; both can be dragged. `materials` are the scene's shared wood ones.
 */
export function buildBlock2d(b: Block, g: Grid, z: number, mat: Material, faint: Material, boxGeo: BoxGeometry): Mesh {
  const covers = blockCoversHeight(b, g.dx, z);
  const body = new Mesh(boxGeo, covers ? mat : faint);
  body.scale.set(b.length, 0.01, b.width);
  body.rotation.y = (-b.rotationDeg * Math.PI) / 180;
  body.position.copy(worldVec(b.x, b.y, z + LAYER_2D.blocks));
  body.userData.blockId = b.id;
  body.userData.covers = covers;
  body.renderOrder = 4;
  return body;
}
