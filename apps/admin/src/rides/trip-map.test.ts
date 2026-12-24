import { expect, test } from 'vitest';
import { tripMap } from './trip-map';

const at = (lat: number, lng: number) => ({ lat, lng });
const vertices = (path: string) => [...path.matchAll(/[ML] ([\d.]+) ([\d.]+)/g)].map(([, x, y]) => ({ x: Number(x), y: Number(y) }));
// 0.01° of latitude and the longitude that covers the same ground at 11.5°
const side = 0.01;
const across = side / Math.cos((11.5 * Math.PI) / 180);
const south = 11.5 - side / 2;
const north = 11.5 + side / 2;

test('keeps one scale for both axes: a square on the ground stays square, padded on every side', () => {
  const map = tripMap({ pickup: at(south, 104.9), dropoff: at(north, 104.9 + across), points: [] });

  expect(map.viewBox).toBe('0 0 120 120');
  expect(map.pickup.x).toBeCloseTo(10, 1);
  expect(map.pickup.y).toBeCloseTo(110, 1);
  expect(map.dropoff.x).toBeCloseTo(110, 1);
  expect(map.dropoff.y).toBeCloseTo(10, 1);
});

test('puts north up, east right and centres the shorter side', () => {
  const map = tripMap({ pickup: at(11.5, 104.9), dropoff: at(11.5, 104.91), points: [at(11.501, 104.905)] });

  expect(map.dropoff.x).toBeGreaterThan(map.pickup.x);
  expect(map.pickup.x).toBeCloseTo(10, 1);
  expect(map.dropoff.x).toBeCloseTo(110, 1);
  const [point] = vertices(map.path);
  expect(point.y).toBeLessThan(map.pickup.y);
  expect((point.y + map.pickup.y) / 2).toBeCloseTo(60, 1);
});

test('draws every point in order, the first twice so that a single one shows', () => {
  const places = { pickup: at(11.5, 104.9), dropoff: at(11.51, 104.91) };

  const single = tripMap({ ...places, points: [at(11.5, 104.9)] });
  expect(vertices(single.path)).toEqual([single.pickup, single.pickup]);
  const [first, again, second] = vertices(tripMap({ ...places, points: [at(11.5, 104.9), at(11.51, 104.91)] }).path);
  expect(again).toEqual(first);
  expect(second.x).toBeGreaterThan(first.x);
  expect(second.y).toBeLessThan(first.y);
});

test('has no line without points', () => {
  expect(tripMap({ pickup: at(11.5, 104.9), dropoff: at(11.51, 104.91), points: [] }).path).toBe('');
});

test('places that are all one spot sit in the middle, with no NaN', () => {
  const spot = at(11.5, 104.9);
  const map = tripMap({ pickup: spot, dropoff: spot, points: [spot] });

  expect(map.pickup).toEqual({ x: 60, y: 60 });
  expect(map.dropoff).toEqual({ x: 60, y: 60 });
  expect(vertices(map.path)).toEqual([{ x: 60, y: 60 }, { x: 60, y: 60 }]);
  expect(JSON.stringify(map)).not.toMatch(/NaN|null/);
});
