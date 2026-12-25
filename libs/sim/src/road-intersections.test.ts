import { describe, expect, it } from 'vitest';
import type { IntersectionKind } from './codec-sections';
import { rebuildRoadGridAndGraph } from './road-graph';
import { analyzePlannedIntersections } from './road-intersections';
import type { PlannedIntersectionItem } from './road-intersections';
import {
  addHouse,
  CENTER,
  CENTER_TILE,
  createCrossCity,
  createRoundaboutCity,
  HOUSE_ID,
} from './roundabout-test-kit';
import { getIntersectionAtTile } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { createTransitTestCity, layRoad, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

/** 从中心往东北斜着出去的第五条路。 */
const FIFTH_LEG: readonly Point[] = [CENTER, [48, 32]];

function analyze(
  city: TransitTestCity,
  points: readonly Point[],
  picks: Readonly<Record<number, IntersectionKind>> = {},
) {
  return analyzePlannedIntersections(city.state, city.terrain, traceTiles(...points), {
    kindOverrides: picks,
  });
}

function junctionAt(
  items: readonly PlannedIntersectionItem[],
  [x, y]: Point,
): PlannedIntersectionItem | undefined {
  return items.find(({ tileIndex }) => tileIndex === tileIndexOf(x, y));
}

/** 只有一条东西向的路。 */
function createStreetCity(): TransitTestCity {
  const city = createTransitTestCity();
  layRoad(city, [
    [20, 40],
    [60, 40],
  ]);
  return city;
}

describe('识别和合并路口', () => {
  it('隔 1 格的两个路口合并成一个大路口，六条路也默认红绿灯；重建路网时同样合并', () => {
    const city = createStreetCity();
    layRoad(city, [
      [40, 36],
      [40, 44],
    ]);
    const second: readonly Point[] = [
      [42, 36],
      [42, 44],
    ];
    const { valid, intersections, mergeMap } = analyze(city, second);
    expect(valid).toBe(true);
    expect(intersections).toHaveLength(1);
    expect(intersections[0]).toMatchObject({
      mergedTiles: [CENTER_TILE, tileIndexOf(42, 40)],
      legCount: 6,
      defaultKind: 'signal',
      kind: 'signal',
      roundaboutSite: { valid: false, reason: 'JUNCTIONS_TOO_CLOSE' },
    });
    expect(mergeMap[tileIndexOf(42, 40)]).toBe(CENTER_TILE);

    layRoad(city, second);
    rebuildRoadGridAndGraph(city.state);
    const merged = getIntersectionAtTile(city.state, tileIndexOf(42, 40));
    expect(merged).toMatchObject({ tileIndex: CENTER_TILE, kind: 'signal', legCount: 6 });
  });

  it('两条斜路在格角交叉时吸附成一个路口，并连通两条路', () => {
    const city = createTransitTestCity();
    const first = layRoad(city, [
      [30, 30],
      [34, 34],
    ]);
    const crossing: readonly Point[] = [
      [31, 34],
      [35, 30],
    ];
    const { valid, intersections } = analyze(city, crossing);
    expect(valid).toBe(true);
    expect(intersections[0]).toMatchObject({
      snappedFromDiagonalCross: true,
      legCount: 4,
      defaultKind: 'signal',
      roundaboutSite: { valid: false, reason: 'OFF_TILE_CENTER' },
    });

    const second = layRoad(city, crossing);
    const { segmentComponent } = rebuildRoadGridAndGraph(city.state);
    expect(segmentComponent.get(first)).toBe(segmentComponent.get(second));
  });

  it('没有路连着的两个路口隔 1 格也不合并', () => {
    const city = createTransitTestCity();
    for (const y of [10, 12]) {
      layRoad(city, [
        [8, y],
        [14, y],
      ]);
    }
    layRoad(city, [
      [11, 12],
      [11, 15],
    ]);
    const { mergeMap } = analyze(city, [
      [11, 7],
      [11, 10],
    ]);
    expect(mergeMap[tileIndexOf(11, 10)]).toBe(tileIndexOf(11, 10));
    expect(mergeMap[tileIndexOf(11, 12)]).toBe(tileIndexOf(11, 12));
  });

  it('路口落在水上时不能修', () => {
    const city = createStreetCity();
    city.terrain.surface[CENTER_TILE] = TERRAIN_SURFACE.RIVER;
    const result = analyze(city, [
      [40, 36],
      [40, 44],
    ]);
    expect(result).toMatchObject({ valid: false, errorCodes: ['INTERSECTION_NOT_FLAT'] });
  });
});

describe('路口的类型', () => {
  const crossing: readonly Point[] = [
    [40, 30],
    [40, 50],
  ];

  it('四条路的新路口默认红绿灯，放得下时可以选成环岛', () => {
    const city = createStreetCity();
    expect(junctionAt(analyze(city, crossing).intersections, CENTER)).toMatchObject({
      isKindChoosable: true,
      defaultKind: 'signal',
      kind: 'signal',
      roundaboutSite: { valid: true, buildingIds: [] },
    });
    const picked = analyze(city, crossing, { [CENTER_TILE]: 'roundabout' });
    expect(junctionAt(picked.intersections, CENTER)?.kind).toBe('roundabout');
  });

  it('放不下时选了环岛也还是红绿灯', () => {
    const city = createStreetCity();
    city.terrain.surface[tileIndexOf(42, 42)] = TERRAIN_SURFACE.LAKE;
    const { intersections } = analyze(city, crossing, { [CENTER_TILE]: 'roundabout' });
    expect(junctionAt(intersections, CENTER)).toMatchObject({
      kind: 'signal',
      roundaboutSite: { valid: false, reason: 'HAS_WATER' },
    });
  });

  it('红绿灯接上第五条路时默认换成环岛，也可以留着红绿灯', () => {
    const city = createCrossCity();
    expect(junctionAt(analyze(city, FIFTH_LEG).intersections, CENTER)).toMatchObject({
      legCount: 5,
      isKindChoosable: true,
      defaultKind: 'roundabout',
      kind: 'roundabout',
      expropriatedBuildingIds: [],
    });
    const kept = analyze(city, FIFTH_LEG, { [CENTER_TILE]: 'signal' });
    expect(junctionAt(kept.intersections, CENTER)?.kind).toBe('signal');
  });

  it('占地上有楼时五条路也默认红绿灯，选了环岛才征收', () => {
    const city = createCrossCity();
    addHouse(city, [41, 41]);
    expect(junctionAt(analyze(city, FIFTH_LEG).intersections, CENTER)).toMatchObject({
      defaultKind: 'signal',
      kind: 'signal',
      roundaboutSite: { valid: true, buildingIds: [HOUSE_ID] },
      expropriatedBuildingIds: [],
    });
    const picked = analyze(city, FIFTH_LEG, { [CENTER_TILE]: 'roundabout' });
    expect(junctionAt(picked.intersections, CENTER)).toMatchObject({
      kind: 'roundabout',
      expropriatedBuildingIds: [HOUSE_ID],
    });
  });

  it('已有的环岛接上新路仍是环岛，修路时换不了', () => {
    const { intersections } = analyze(createRoundaboutCity(), FIFTH_LEG, {
      [CENTER_TILE]: 'signal',
    });
    expect(junctionAt(intersections, CENTER)).toMatchObject({
      isKindChoosable: false,
      kind: 'roundabout',
    });
  });

  it('三条路的红绿灯接上第四条仍是红绿灯，修路时换不了', () => {
    const city = createStreetCity();
    layRoad(city, [
      [40, 30],
      [40, 40],
    ]);
    const { intersections } = analyze(city, [CENTER, [40, 50]], { [CENTER_TILE]: 'roundabout' });
    expect(junctionAt(intersections, CENTER)).toMatchObject({
      legCount: 4,
      isKindChoosable: false,
      kind: 'signal',
    });
  });

  it('一次修出两个挨得近的路口时，玩家选成环岛的先占地', () => {
    const city = createStreetCity();
    const loop: readonly Point[] = [
      [40, 30],
      [40, 50],
      [44, 50],
      [44, 30],
    ];
    const right: Point = [44, 40];
    const picked = analyze(city, loop, { [tileIndexOf(...right)]: 'roundabout' });
    expect(junctionAt(picked.intersections, right)?.kind).toBe('roundabout');
    expect(junctionAt(picked.intersections, CENTER)).toMatchObject({
      kind: 'signal',
      roundaboutSite: { valid: false, reason: 'OVERLAPS_ROUNDABOUT' },
    });

    const both = analyze(city, loop, {
      [CENTER_TILE]: 'roundabout',
      [tileIndexOf(...right)]: 'roundabout',
    });
    expect(both.intersections.map(({ kind }) => kind)).toEqual(['roundabout', 'signal']);
  });
});
