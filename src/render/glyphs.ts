import { Color, ConeGeometry, InstancedMesh, Matrix4, MeshBasicMaterial, Quaternion, Vector3, type Scene } from 'three/webgpu';
import { CellType, type Grid } from '../plan/voxelize';
import { sliceRow } from '../sim/stats';
import { planToWorld, type Vec3 } from './coords';
import { speedColor } from './slice';

/** Glyphs are hidden below this speed (m/s). */
export const GLYPH_MIN_SPEED = 0.05;
/** Longest glyph (m). */
export const GLYPH_MAX_LENGTH = 0.4;
/** Glyph length per m/s (s): 0.3 m at 2 m/s, like the smoke streaks. */
const GLYPH_S = 0.15;
const RADIUS = 0.045;

/** Column indices (i + nx·j) of the glyph sites: every `spacing` m over the domain, at cell-centre columns. */
export function glyphSites(g: Grid, spacing = 0.5): Uint32Array {
  const step = spacing / g.dx;
  const cx = Math.floor((g.nx * g.dx) / spacing), cy = Math.floor((g.ny * g.dx) / spacing);
  const out = new Uint32Array(cx * cy);
  let n = 0;
  for (let b = 0; b < cy; b++)
    for (let a = 0; a < cx; a++) {
      const i = Math.min(g.nx - 1, Math.floor((a + 0.5) * step));
      const j = Math.min(g.ny - 1, Math.floor((b + 0.5) * step));
      out[n++] = i + g.nx * j;
    }
  return out;
}

/** Arrow for lattice velocity u (plan axes): world unit direction, length (m) and speed (m/s); null if too slow. */
export function glyphArrow(ux: number, uy: number, uz: number, uScale: number): { dir: Vec3; length: number; speed: number } | null {
  const lat = Math.hypot(ux, uy, uz);
  const speed = lat * uScale;
  if (!(speed >= GLYPH_MIN_SPEED)) return null;
  const [x, y, z] = planToWorld([ux / lat, uy / lat, uz / lat]);
  return { dir: [x + 0, y + 0, z + 0], length: Math.min(GLYPH_MAX_LENGTH, speed * GLYPH_S), speed };
}

export interface Glyphs {
  /** Re-orients the glyphs from slice data (nx·ny vec4 of the row at height z). */
  update(slice: Float32Array, z: number, uScale: number): void;
  setVisible(v: boolean): void;
  readonly visible: boolean;
  /** Number of glyphs drawn (0 while hidden). */
  readonly count: number;
  /** Removes the glyphs from the scene and frees their geometry and material. */
  dispose(): void;
}

/** Instanced cones every `spacing` m on the slice plane, pointing along the flow, coloured by speed (2D: on the plan plane). */
export function createGlyphs(scene: Scene, g: Grid, spacing = 0.5): Glyphs {
  const sites = glyphSites(g, spacing);
  const geo = new ConeGeometry(RADIUS, 1, 8); // along +y, centred on the origin
  const mat = new MeshBasicMaterial();
  const mesh = new InstancedMesh(geo, mat, Math.max(1, sites.length));
  mesh.name = 'glyphs';
  mesh.count = 0;
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  mesh.setColorAt(0, new Color()); // allocate instanceColor
  scene.add(mesh);

  const up = new Vector3(0, 1, 0), d = new Vector3(), q = new Quaternion(), s = new Vector3(), p = new Vector3();
  const m = new Matrix4(), col = new Color();
  const plane = g.nx * g.ny;

  return {
    get visible() {
      return mesh.visible;
    },
    get count() {
      return mesh.visible ? mesh.count : 0;
    },
    update(slice, z, uScale) {
      if (!mesh.visible) return;
      if (slice.length < plane * 4) throw new RangeError(`glyph update: ${slice.length} floats, need ${plane * 4}`);
      const k = sliceRow(g, z);
      // cell-centre height of row k; a 2D grid's one layer is at z (the grid height), under the fans
      const y = g.nz === 1 ? z + 0.03 : (k - 0.5) * g.dx;
      let n = 0;
      for (const c of sites) {
        if (g.cellType[c + k * plane] === CellType.SOLID) continue;
        const a = glyphArrow(slice[4 * c], slice[4 * c + 1], slice[4 * c + 2], uScale);
        if (!a) continue;
        const i = c % g.nx, j = (c - i) / g.nx;
        const [wx, , wz] = planToWorld([(i + 0.5) * g.dx - g.margin, (j + 0.5) * g.dx - g.margin, 0]);
        q.setFromUnitVectors(up, d.set(...a.dir));
        s.set(1, a.length, 1);
        m.compose(p.set(wx, y + 0.02, wz), q, s);
        mesh.setMatrixAt(n, m);
        const [r, gg, b] = speedColor(a.speed);
        mesh.setColorAt(n, col.setRGB(r, gg, b, 'srgb'));
        n++;
      }
      mesh.count = n;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    },
    setVisible(v) {
      mesh.visible = v;
    },
    dispose() {
      scene.remove(mesh);
      mesh.dispose(); // instance matrix and colour buffers
      geo.dispose();
      mat.dispose();
    },
  };
}
