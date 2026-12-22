import { describe, expect, it } from 'vitest';
import { removeRoadSegment } from './sim-state';
import { tileIndexOf } from './terrain-view';
import {
  advance,
  createTransitTestCity,
  layRoad,
  lineOf,
  openLine,
  planBus,
  traceTiles,
} from './transit-test-kit';
import type { Point } from './transit-test-kit';

/** 从 (30,20) 往东绕一圈，回到西边挨着起点的 (29,20)。 */
const RING: readonly Point[] = [
  [30, 20],
  [40, 20],
  [40, 30],
  [20, 30],
  [20, 20],
  [29, 20],
];
const STOPS: readonly Point[] = [
  [25, 20],
  [35, 20],
];

describe('公交走向和路段怎么分段无关', () => {
  it('一圈路存成一段时，挨着的两头照样相通', () => {
    const city = createTransitTestCity();
    layRoad(city, RING);
    expect(planBus(city, STOPS).pathTiles).toEqual(traceTiles([25, 20], [35, 20]));
  });

  it('两段路换成格子相同、编号不同的一段后，线路原样照开', () => {
    const city = createTransitTestCity();
    const west = layRoad(city, [
      [20, 20],
      [29, 20],
    ]);
    const east = layRoad(city, [
      [30, 20],
      [40, 20],
    ]);
    const lineId = openLine(city, planBus(city, STOPS));
    const before = lineOf(city, lineId);
    expect(before.path).toContain(tileIndexOf(30, 20));

    removeRoadSegment(city.state, west);
    removeRoadSegment(city.state, east);
    layRoad(city, [
      [20, 20],
      [40, 20],
    ]);
    const events = advance(city, 1);
    expect(lineOf(city, lineId)).toEqual(before);
    expect(events.map(({ type }) => type)).not.toContain('transit_lines_changed');
  });
});
