import type { Floorplan } from './schema';
import { pointInPolygon } from './geometry';
import { idx, type Grid } from './voxelize';

/** A solid box standing in for furniture. Plan metres; (x, y) is the centre of the footprint. */
export interface Block {
  id: string;
  preset?: string;
  x: number;
  y: number;
  /** Along the rotated local x. */
  length: number;
  /** Along the rotated local y. */
  width: number;
  height: number;
  /** 0 = on the floor. */
  bottom: number;
  /** 0–360, from plan +x toward plan +y. */
  rotationDeg: number;
}

export const MAX_BLOCKS = 40;

/** Size limits (m), spec §5. */
export const BLOCK_LIMITS = {
  side: [0.05, 5],
  height: [0.02, 2.6],
  top: 2.6, // bottom + height
} as const;

type Size = Pick<Block, 'length' | 'width' | 'height' | 'bottom'>;

/** Preset label and default size (spec §5). */
export const FURNITURE_PRESETS: Record<string, Size & { label: string }> = {
  bed: { label: 'Bed (queen)', length: 2.0, width: 1.5, height: 0.5, bottom: 0 },
  single_bed: { label: 'Single bed', length: 2.0, width: 0.9, height: 0.5, bottom: 0 },
  wardrobe: { label: 'Wardrobe', length: 1.8, width: 0.6, height: 2.1, bottom: 0 },
  sofa: { label: 'Sofa', length: 2.0, width: 0.9, height: 0.85, bottom: 0 },
  dining_table: { label: 'Dining table (top)', length: 1.4, width: 0.8, height: 0.05, bottom: 0.7 },
  desk: { label: 'Desk (top)', length: 1.2, width: 0.6, height: 0.05, bottom: 0.7 },
  fridge: { label: 'Fridge', length: 0.7, width: 0.7, height: 1.8, bottom: 0 },
  cabinet: { label: 'Cabinet / TV console', length: 1.6, width: 0.45, height: 0.5, bottom: 0 },
  wall_cabinet: { label: 'Wall cabinet', length: 1.2, width: 0.35, height: 0.7, bottom: 1.5 },
  custom: { label: 'Custom box', length: 1.0, width: 0.5, height: 1.0, bottom: 0 },
};

export const presetLabel = (b: Block): string => (b.preset && FURNITURE_PRESETS[b.preset]?.label) || 'Box';

export function blockFromPreset(preset: string, at: [number, number], id: string): Block {
  const p = FURNITURE_PRESETS[preset] ?? FURNITURE_PRESETS.custom;
  const key = FURNITURE_PRESETS[preset] ? preset : 'custom';
  return { id, preset: key, x: at[0], y: at[1], length: p.length, width: p.width, height: p.height, bottom: p.bottom, rotationDeg: 0 };
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const inRange = (v: number, [lo, hi]: readonly [number, number]) => v >= lo && v <= hi;

/** Whether plan point (x, y) is inside some room polygon. */
export function insideFlat(x: number, y: number, plan: Floorplan): boolean {
  return plan.rooms.some((r) => pointInPolygon([x, y], r.polygon));
}

/** Why `b` is not allowed, or null when it is: centre in a room, sizes within BLOCK_LIMITS. */
export function blockProblem(b: Block, plan: Floorplan): string | null {
  const nums = [b.x, b.y, b.length, b.width, b.height, b.bottom, b.rotationDeg];
  if (!nums.every(fin)) return 'Enter a number.';
  if (!inRange(b.length, BLOCK_LIMITS.side) || !inRange(b.width, BLOCK_LIMITS.side)) return 'Length and width must be 0.05–5 m.';
  if (!inRange(b.height, BLOCK_LIMITS.height)) return 'Height must be 0.02–2.6 m.';
  if (b.bottom < 0 || b.bottom + b.height > BLOCK_LIMITS.top + 1e-9) return 'Bottom + height must be at most 2.6 m.';
  if (!insideFlat(b.x, b.y, plan)) return 'Keep the block’s centre inside the flat.';
  return null;
}

export function canPlaceBlock(b: Block, plan: Floorplan): boolean {
  return blockProblem(b, plan) === null;
}

export type BlockField = 'x' | 'y' | 'length' | 'width' | 'height' | 'bottom' | 'rotationDeg';
export type EditResult = { ok: true; block: Block } | { ok: false; reason: string };

const mm = (v: number) => Math.round(v * 1000) / 1000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * `b` with `field` set to `value`: sizes are clamped to the limits (height and bottom so that
 * bottom + height <= 2.6 m), rotation wraps to [0, 360), and values round to the millimetre.
 * A non-number, or a centre outside the flat, is rejected.
 */
export function editBlock(b: Block, field: BlockField, value: number, plan: Floorplan): EditResult {
  if (!fin(value)) return { ok: false, reason: 'Enter a number.' };
  let v = value;
  if (field === 'length' || field === 'width') v = clamp(v, ...BLOCK_LIMITS.side);
  else if (field === 'height') v = clamp(v, BLOCK_LIMITS.height[0], Math.max(BLOCK_LIMITS.height[0], BLOCK_LIMITS.top - b.bottom));
  else if (field === 'bottom') v = clamp(v, 0, BLOCK_LIMITS.top - b.height);
  else if (field === 'rotationDeg') v = ((v % 360) + 360) % 360;
  const block = { ...b, [field]: mm(v) };
  if (block.rotationDeg >= 360) block.rotationDeg = 0;
  const why = blockProblem(block, plan);
  return why ? { ok: false, reason: why } : { ok: true, block };
}

let nextBlockNumber = 1;
/** Short incrementing id: b1, b2, ... Skips ids already taken. */
export function newBlockId(existing: readonly Block[]): string {
  for (;;) {
    const id = `b${nextBlockNumber++}`;
    if (!existing.some((b) => b.id === id)) return id;
  }
}

/**
 * Whether local offset `u` lies in a block side of half-size `half`. Sides of at least one cell
 * use the closed |u| <= half; thinner ones the half-open [-dx/2, dx/2), so they get exactly one
 * layer of cells wherever they sit (voxelize's inWallBand rule).
 */
function inSide(half: number, dx: number, u: number): boolean {
  if (half >= dx / 2) return Math.abs(u) <= half + 1e-9;
  return u >= -dx / 2 && u < dx / 2;
}

/**
 * Plan columns (i + nx j) whose cell centre lies inside block `b`'s rotated footprint, using the
 * thin-side rule of inSide. Shared by furnitureCells and the 2D furnitureCells2d.
 */
export function blockColumns(g: Grid, b: Block): number[] {
  const th = (b.rotationDeg * Math.PI) / 180;
  const c = Math.cos(th), s = Math.sin(th);
  const hl = b.length / 2, hw = b.width / 2;
  const el = Math.max(hl, g.dx / 2), ew = Math.max(hw, g.dx / 2);
  const rx = Math.abs(c) * el + Math.abs(s) * ew, ry = Math.abs(s) * el + Math.abs(c) * ew;
  const i0 = Math.max(0, Math.floor((b.x - rx + g.margin) / g.dx) - 1);
  const i1 = Math.min(g.nx - 1, Math.ceil((b.x + rx + g.margin) / g.dx) + 1);
  const j0 = Math.max(0, Math.floor((b.y - ry + g.margin) / g.dx) - 1);
  const j1 = Math.min(g.ny - 1, Math.ceil((b.y + ry + g.margin) / g.dx) + 1);
  const cols: number[] = [];
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const px = (i + 0.5) * g.dx - g.margin - b.x, py = (j + 0.5) * g.dx - g.margin - b.y;
      const u = px * c + py * s, v = -px * s + py * c;
      if (inSide(hl, g.dx, u) && inSide(hw, g.dx, v)) cols.push(i + g.nx * j);
    }
  }
  return cols;
}

/**
 * Whether a layer of cells `dx` tall centred at height `z` belongs to block `b`: its centre z in
 * [bottom, bottom + height), or, for a block thinner than dx, the layer [z - dx/2, z + dx/2)
 * contains the block's mid-height (the same rule furnitureCells applies per cell row).
 */
export function blockCoversHeight(b: Block, dx: number, z: number): boolean {
  if (b.height < dx) {
    const mid = b.bottom + b.height / 2;
    return mid >= z - dx / 2 - 1e-9 && mid < z + dx / 2 - 1e-9;
  }
  return z >= b.bottom - 1e-9 && z < b.bottom + b.height - 1e-9;
}

/**
 * Indoor cells (roomId != 0, so never walls, outdoor or boundary cells) of block `b`: centre inside
 * the rotated rectangle, height in [bottom, bottom + height). A block thinner than one cell in z
 * takes the single layer containing its mid-height. Ascending cell order.
 */
export function furnitureCells(g: Grid, b: Block): Uint32Array {
  // cell k spans heights [(k - 1) dx, k dx), centre (k - 0.5) dx
  let k0: number, k1: number;
  if (b.height < g.dx) {
    k0 = k1 = Math.floor((b.bottom + b.height / 2) / g.dx) + 1;
  } else {
    k0 = Math.ceil(b.bottom / g.dx + 0.5 - 1e-9); // first centre >= bottom
    k1 = Math.ceil((b.bottom + b.height) / g.dx + 0.5 - 1e-9) - 1; // last centre < top
  }
  k0 = Math.max(1, k0);
  k1 = Math.min(g.nz - 2, k1);

  const cols = blockColumns(g, b);
  const out: number[] = [];
  for (let k = k0; k <= k1; k++) {
    for (const col of cols) {
      const cell = idx(g, col % g.nx, Math.floor(col / g.nx), k);
      if (g.roomId[cell] !== 0) out.push(cell);
    }
  }
  return Uint32Array.from(out);
}

/**
 * The 2D counterpart of furnitureCells for a one-layer grid (nz = 1) at height `z`: the indoor
 * columns of `b` when blockCoversHeight(b, dx, z), else none. Ascending cell order.
 */
export function furnitureCells2d(g: Grid, b: Block, z: number): Uint32Array {
  if (!blockCoversHeight(b, g.dx, z)) return new Uint32Array(0);
  return Uint32Array.from(blockColumns(g, b).filter((c) => g.roomId[c] !== 0));
}
