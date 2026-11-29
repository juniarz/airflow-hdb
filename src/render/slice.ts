import {
  DataTexture, DoubleSide, Mesh, MeshBasicMaterial, NearestFilter, PlaneGeometry, RGBAFormat, SRGBColorSpace,
  UnsignedByteType, type Scene,
} from 'three/webgpu';
import { CellType, type Grid } from '../plan/voxelize';
import { sliceRow } from '../sim/stats';

type RGB = [number, number, number];

/** Colour ramp stops (m/s, RGB): blue, cyan, green, yellow, orange, red; flat above SPEED_MAX. */
export const STOPS: [number, RGB][] = [
  [0.0, [0.05, 0.15, 0.85]],
  [0.8, [0.0, 0.65, 0.95]],
  [1.6, [0.1, 0.8, 0.3]],
  [2.4, [0.95, 0.8, 0.05]],
  [3.2, [0.95, 0.45, 0.05]],
  [4.0, [0.85, 0.1, 0.05]],
];
export const SPEED_MAX = 4; // m/s at the top of the ramp
const SOLID_RGB: RGB = [0.45, 0.45, 0.48];
/** Cool-air overlay: colour at c = 1 (sRGB), and the pale base the speed colours are washed toward. */
export const COOL_RGB: RGB = [0.05, 0.3, 1.0];
const COOL_BASE: RGB = [0.93, 0.93, 0.9];
const COOL_WASH = 0.75;

/** `base` blended toward COOL_RGB by c (clamped to [0, 1]; non-finite c counts as 0). */
export function coolBlend(base: RGB, c: number): RGB {
  const f = Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 0;
  if (f === 0) return base;
  if (f === 1) return COOL_RGB;
  return [base[0] + f * (COOL_RGB[0] - base[0]), base[1] + f * (COOL_RGB[1] - base[1]), base[2] + f * (COOL_RGB[2] - base[2])];
}

/** Speed (m/s) to display (sRGB) RGB in [0, 1]: 0 -> blue, >= 4 m/s -> red. */
export function speedColor(ms: number): RGB {
  const s = Math.min(SPEED_MAX, Math.max(0, Number.isFinite(ms) ? ms : 0));
  let i = 0;
  while (i < STOPS.length - 2 && s > STOPS[i + 1][0]) i++;
  const [s0, a] = STOPS[i], [s1, b] = STOPS[i + 1];
  const f = (s - s0) / (s1 - s0);
  return [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2])];
}

export interface Slice {
  setHeight(z: number): void;
  /**
   * Repaints from a solver slice (4 floats per cell). With `cool` (Tracer.readSlice, nx·ny floats) the
   * cool-air overlay is drawn: speed colours washed pale, then blended toward blue by c.
   */
  update(data: Float32Array, uScale: number, cool?: Float32Array | null): void;
  mesh: Mesh;
  /** Grid row the slice shows; read this row with solver.readSlice(k). */
  readonly k: number;
  /** Removes the slice from the scene and frees its geometry, material and texture. */
  dispose(): void;
}

/**
 * Horizontal speed slice over the whole domain, one texel per cell column. World mapping (coords.ts):
 * plan x -> three x, plan y -> three +z, height -> three y. SOLID cells are drawn grey. On a 2D grid
 * (nz = 1) it is the whole plane: row 0, drawn at the grid's height, and setHeight does nothing.
 */
export function createSlice(scene: Scene, g: Grid): Slice {
  const { nx, ny, dx, margin } = g;
  const pixels = new Uint8Array(nx * ny * 4);
  const tex = new DataTexture(pixels, nx, ny, RGBAFormat, UnsignedByteType);
  tex.magFilter = NearestFilter;
  tex.minFilter = NearestFilter;
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  // PlaneGeometry lies in local xy; rotating +90 deg about x maps local (x, y) to world (x, 0, +y),
  // so local y = plan y and texel row j (v increasing) runs along plan +y.
  const geo = new PlaneGeometry(nx * dx, ny * dx);
  const mat = new MeshBasicMaterial({ map: tex, side: DoubleSide, transparent: true, opacity: 0.9, depthWrite: false });
  const mesh = new Mesh(geo, mat);
  mesh.name = 'speed-slice';
  mesh.rotation.x = Math.PI / 2;
  mesh.position.set((nx * dx) / 2 - margin, 0, (ny * dx) / 2 - margin);
  mesh.renderOrder = 1;
  scene.add(mesh);

  const planeZ = g.nz === 1 ? (g as Grid & { z?: number }).z ?? 1.1 : null;
  let k = sliceRow(g, 1.1);
  const plane = nx * ny;
  const paint = (c: number, rgb: RGB) => {
    pixels[4 * c] = Math.round(rgb[0] * 255);
    pixels[4 * c + 1] = Math.round(rgb[1] * 255);
    pixels[4 * c + 2] = Math.round(rgb[2] * 255);
    pixels[4 * c + 3] = 255;
  };
  const place = () => {
    mesh.position.y = planeZ ?? (k - 0.5) * dx; // cell-centre height of row k
  };
  place();
  for (let c = 0; c < plane; c++) paint(c, g.cellType[c + k * plane] === CellType.SOLID ? SOLID_RGB : speedColor(0));

  return {
    mesh,
    get k() {
      return k;
    },
    dispose() {
      scene.remove(mesh);
      geo.dispose();
      mat.dispose();
      tex.dispose();
    },
    setHeight(z: number) {
      k = sliceRow(g, z);
      place();
    },
    update(data: Float32Array, uScale: number, cool?: Float32Array | null) {
      if (data.length < plane * 4) throw new RangeError(`slice update: ${data.length} floats, need ${plane * 4}`);
      if (cool && cool.length < plane) throw new RangeError(`slice update: ${cool.length} tracer values, need ${plane}`);
      const base = k * plane;
      for (let c = 0; c < plane; c++) {
        if (g.cellType[base + c] === CellType.SOLID) { paint(c, SOLID_RGB); continue; }
        const rgb = speedColor(Math.hypot(data[4 * c], data[4 * c + 1], data[4 * c + 2]) * uScale);
        if (!cool) { paint(c, rgb); continue; }
        const washed: RGB = [
          rgb[0] + COOL_WASH * (COOL_BASE[0] - rgb[0]), rgb[1] + COOL_WASH * (COOL_BASE[1] - rgb[1]), rgb[2] + COOL_WASH * (COOL_BASE[2] - rgb[2]),
        ];
        paint(c, coolBlend(washed, cool[c]));
      }
      tex.needsUpdate = true;
    },
  };
}
