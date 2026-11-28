import { expect, test } from 'vitest';
import { polygonArea, pointInPolygon, wallPoint, wallLength } from '../../src/plan/geometry';
import type { Wall } from '../../src/plan/schema';

test('polygonArea of a 2x3 rectangle', () => {
  expect(polygonArea([[0, 0], [2, 0], [2, 3], [0, 3]])).toBeCloseTo(6);
});

test('polygonArea is absolute (clockwise winding)', () => {
  expect(polygonArea([[0, 0], [0, 3], [2, 3], [2, 0]])).toBeCloseTo(6);
});

test('pointInPolygon inside and outside', () => {
  const sq: [number, number][] = [[0, 0], [2, 0], [2, 2], [0, 2]];
  expect(pointInPolygon([1, 1], sq)).toBe(true);
  expect(pointInPolygon([3, 1], sq)).toBe(false);
});

test('wallPoint and wallLength', () => {
  const w = { a: [0, 0], b: [0, 4] } as Wall;
  expect(wallPoint(w, 1)).toEqual([0, 1]);
  expect(wallLength(w)).toBeCloseTo(4);
});
