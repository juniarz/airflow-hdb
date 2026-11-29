// D2Q9 lattice in opposite pairs, as d3q19.ts: for odd i, direction i+1 is the opposite of i.
export const C: readonly [number, number][] = [
  [0, 0],
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
];

export const W: readonly number[] = C.map((_, i) => (i === 0 ? 4 / 9 : i <= 4 ? 1 / 9 : 1 / 36));

/** WGSL `const` declarations for C and W, to be prepended to lbm2d.wgsl. */
export function wgslConstants2d(): string {
  const c = C.map(([x, y]) => `vec2<i32>(${x}, ${y})`).join(',\n  ');
  const w = W.map((v) => `${v.toPrecision(9)}`).join(',\n  ');
  return `const C = array<vec2<i32>, 9>(\n  ${c}\n);\nconst W = array<f32, 9>(\n  ${w}\n);\n`;
}
