import { describe, expect, it } from 'vitest';
import { cutPath, rotateClosedPath } from './line-path';
import { listRailSegments, listRoadSegments, upsertRailSegment } from './sim-state';
import { demolish, undo } from './sync-ops-test-kit';
import { tileIndexOf } from './terrain-view';
import { advance, createTransitTestCity, layRoad, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const RING = traceTiles([10, 10], [20, 10], [20, 20], [10, 20], [10, 10]);
const CROSSING: readonly [Point, Point] = [
  [15, 5],
  [15, 25],
];
const BOX = { rect: { x0: 9, y0: 9, x1: 21, y1: 21 } };
/** 起头的格子分别在左上角、上边、路口、右边和下边。 */
const START_INDEXES = [0, 3, 5, 14, 27];

const ringTilesOf = (lines: readonly { readonly tiles: ArrayLike<number> }[]): number[] => {
  const ring = new Set(RING);
  const crossing = new Set(traceTiles(...CROSSING));
  return lines
    .flatMap(({ tiles }) => Array.from(tiles))
    .filter((tile) => ring.has(tile) && !crossing.has(tile));
};

function addRailRing(city: TransitTestCity, startIndex: number): void {
  const ring = rotateClosedPath(RING, startIndex);
  const crossing = traceTiles(...CROSSING);
  upsertRailSegment(city.state, { id: 1, tiles: ring, length: ring.length });
  upsertRailSegment(city.state, { id: 2, tiles: crossing, length: crossing.length });
}

function layRoadRing(city: TransitTestCity, startIndex: number): void {
  const ring = rotateClosedPath(RING, startIndex);
  layRoad(
    city,
    ring.map((tile): Point => [tile & 255, tile >> 8]),
  );
  layRoad(city, CROSSING);
}

describe('整圈全选时整圈拆掉', () => {
  it.each(START_INDEXES)('道路，圈从第 %i 格起头', (startIndex) => {
    const city = createTransitTestCity();
    layRoadRing(city, startIndex);
    demolish(city, { tiles: RING });
    advance(city, 11);
    expect(ringTilesOf(listRoadSegments(city.state))).toEqual([]);
  });

  it.each(START_INDEXES)('铁轨，圈从第 %i 格起头', (startIndex) => {
    const city = createTransitTestCity();
    addRailRing(city, startIndex);
    demolish(city, { railTiles: RING });
    advance(city, 11);
    expect(ringTilesOf(listRailSegments(city.state))).toEqual([]);
  });

  it('撤销以后整圈还在', () => {
    const city = createTransitTestCity();
    addRailRing(city, 3);
    const before = listRailSegments(city.state);
    undo(city, demolish(city, { railTiles: RING }));
    expect(listRailSegments(city.state)).toEqual(before);
  });
});

describe('切一圈线', () => {
  const upper = traceTiles([15, 10], [20, 10], [20, 20], [15, 20]);
  const lower = traceTiles([15, 20], [10, 20], [10, 10], [15, 10]);
  const side = traceTiles([20, 12], [20, 16]);

  it.each(START_INDEXES)('只切一段或几段，圈从第 %i 格起头都一样', (startIndex) => {
    const ring = rotateClosedPath(RING, startIndex);
    const removedOf = (parts: readonly (readonly number[])[]): number[] =>
      cutPath(ring, parts)
        .filter(({ removed }) => removed)
        .flatMap(({ tiles }) => tiles)
        .sort((a, b) => a - b);
    const sorted = (tiles: readonly number[]): number[] => [...tiles].sort((a, b) => a - b);
    expect(removedOf([upper])).toEqual(sorted(upper));
    expect(removedOf([[...lower].reverse()])).toEqual(sorted(lower));
    expect(removedOf([side, lower])).toEqual(sorted([...side, ...lower]));
    expect(cutPath(ring, [upper, lower])).toHaveLength(1);
    expect(cutPath(ring, [lower, upper])[0]?.tiles).toHaveLength(ring.length);
  });
});
