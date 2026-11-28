// D3Q19 lattice, FluidX3D ordering: for odd i, direction i+1 is the opposite of i.
export const C: readonly [number, number, number][] = [
  [0, 0, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
  [1, 1, 0],
  [-1, -1, 0],
  [1, 0, 1],
  [-1, 0, -1],
  [0, 1, 1],
  [0, -1, -1],
  [1, -1, 0],
  [-1, 1, 0],
  [1, 0, -1],
  [-1, 0, 1],
  [0, 1, -1],
  [0, -1, 1],
];

export const W: readonly number[] = C.map((_, i) => (i === 0 ? 1 / 3 : i <= 6 ? 1 / 18 : 1 / 36));

/** WGSL `const` declarations for C and W, to be prepended to shaders. */
export function wgslConstants(): string {
  const c = C.map(([x, y, z]) => `vec3<i32>(${x}, ${y}, ${z})`).join(',\n  ');
  const w = W.map((v) => `${v.toPrecision(9)}`).join(',\n  ');
  return `const C = array<vec3<i32>, 19>(\n  ${c}\n);\nconst W = array<f32, 19>(\n  ${w}\n);\n`;
}
