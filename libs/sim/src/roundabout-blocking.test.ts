import { describe, expect, it } from 'vitest';
import { stepBuildingGrowth } from './building-growth';
import { recomputeEnvironmentField, recomputeUtilities } from './city-utilities-env';
import { previewFacilityBrush, previewPlaceFacility } from './facility-actions';
import type { PlaceFacilityInput } from './facility-actions';
import { previewRailPlan } from './rail-planner';
import { previewRailStation } from './rail-station-planner';
import { previewRoadPlan } from './road-planner';
import type { RoadPlanInput, RoadPlanPreview } from './road-planner';
import { findRoundaboutCovering, listRoundaboutTiles } from './roundabout-footprint';
import {
  addFacility,
  addHouse,
  CENTER,
  CENTER_TILE,
  claimRoundabout,
  createCrossCity,
  createRoundaboutCity,
  planRoad,
} from './roundabout-test-kit';
import { addRoadSegment } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { planBus, planMetro, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';
import { applyZoneBrush, diagnoseEmptyZoneTile } from './zone-actions';

const BLOCKED = 'BLOCKED_BY_ROUNDABOUT';

/** 从 (30, y) 到 (50, y) 的横线；y 是 42 时压着占地最南一行，43 时刚好在外面。 */
function rowAt(y: number): readonly Point[] {
  return [
    [30, y],
    [50, y],
  ];
}

function toWaypoints(points: readonly Point[]): { x: number; y: number }[] {
  return points.map(([x, y]) => ({ x, y }));
}

function planHighway(
  { state, terrain }: TransitTestCity,
  points: readonly Point[],
  options: Pick<RoadPlanInput, 'elevated' | 'interchangeTemplate'>,
): RoadPlanPreview {
  const waypoints = toWaypoints(points);
  return previewRoadPlan(state, terrain, { grade: 'highway', waypoints, ...options });
}

function layHighway(city: TransitTestCity, elevated: boolean, from: Point, to: Point): void {
  const tiles = traceTiles(from, to);
  addRoadSegment(city.state, { grade: 'highway', elevated, tiles, status: 'active' });
}

/** 选了环岛、占地上的楼还没搬空的城市。 */
function createWaitingCity(): TransitTestCity {
  const city = createCrossCity();
  addHouse(city, [41, 41]);
  claimRoundabout(city, CENTER);
  return city;
}

describe('环岛占地的范围', () => {
  it('中心周围 5×5 格都查得到，再外面一格查不到', () => {
    const { state } = createRoundaboutCity();
    const tiles = listRoundaboutTiles(CENTER_TILE);
    expect(tiles).toHaveLength(25);
    expect(tiles.every((tile) => findRoundaboutCovering(state, tile) === CENTER_TILE)).toBe(true);
    const outside = [tileIndexOf(37, 40), tileIndexOf(43, 40), tileIndexOf(40, 37)];
    for (const tile of [...outside, tileIndexOf(43, 43)]) {
      expect(findRoundaboutCovering(state, tile)).toBeUndefined();
    }
  });
});

describe.each([
  ['建成的环岛', createRoundaboutCity],
  ['等楼搬空的环岛', createWaitingCity],
])('%s占地里不能修', (_label, createCity) => {
  it.each<readonly [string, readonly Point[]]>([
    ['横穿占地的路', rowAt(42)],
    [
      '在内圈接上已有的路',
      [
        [41, 40],
        [41, 30],
      ],
    ],
    [
      '只碰到占地一格的路',
      [
        [42, 38],
        [48, 38],
      ],
    ],
  ])('%s', (_road, points) => {
    expect(planRoad(createCity(), points).errorCodes).toEqual([BLOCKED]);
  });

  it('高速和高架，从中心上方过也不行', () => {
    const city = createCity();
    for (const elevated of [false, true]) {
      const errorsAt = (y: number) => planHighway(city, rowAt(y), { elevated }).errorCodes;
      expect(errorsAt(40)).toContain(BLOCKED);
      expect(errorsAt(42)).toContain(BLOCKED);
      expect(errorsAt(43)).not.toContain(BLOCKED);
    }
  });

  it('压到占地一角的立交；小一号的模板避得开时可以修', () => {
    const city = createCity();
    layHighway(city, false, [43, 45], [60, 45]);
    const crossing: readonly Point[] = [
      [45, 44],
      [45, 60],
    ];
    const large = planHighway(city, crossing, { interchangeTemplate: 'cloverleaf' });
    expect(large.interchanges).toMatchObject([{ status: 'invalid', errorCode: BLOCKED }]);
    expect(large.errorCodes).toContain(BLOCKED);
    const small = planHighway(city, crossing, { interchangeTemplate: 'trumpet' });
    expect(small.interchanges).toMatchObject([{ status: 'valid' }]);
  });

  it('压到占地的匝道；路本身在占地外面，照样可以只修路', () => {
    const city = createCity();
    layHighway(city, true, [41, 37], [60, 37]);
    const plan = planRoad(city, [
      [42, 28],
      [42, 36],
    ]);
    expect(plan.ramps).toMatchObject([
      { anchorX: 42, anchorY: 36, width: 3, depth: 3, status: 'invalid', errorCode: BLOCKED },
    ]);
    expect(plan).toMatchObject({ valid: true, rampCost: 0 });
  });

  it('铁路和火车站', () => {
    const { state, terrain } = createCity();
    const railErrorsAt = (y: number) =>
      previewRailPlan(state, terrain, { waypoints: toWaypoints(rowAt(y)) }).errorCodes;
    expect(railErrorsAt(42)).toContain(BLOCKED);
    expect(railErrorsAt(43)).not.toContain(BLOCKED);

    const kind = 'rail_passenger_station';
    const stationErrorsAt = (anchorX: number) =>
      previewRailStation(state, terrain, { kind, anchorX, anchorY: 41 }).errorCodes;
    expect(stationErrorsAt(42)).toContain(BLOCKED);
    expect(stationErrorsAt(43)).not.toContain(BLOCKED);
  });

  it('公交站和地铁站；地铁线从地下过可以', () => {
    const city = createCity();
    const bus = planBus(city, [
      [42, 40],
      [48, 40],
    ]);
    expect(bus.invalidStops).toEqual([{ tile: tileIndexOf(42, 40), errorCode: BLOCKED }]);
    expect(planMetro(city, rowAt(42)).valid).toBe(true);
    expect(planMetro(city, rowAt(42), [[38, 42]]).invalidStops).toEqual([
      { tile: tileIndexOf(38, 42), errorCode: BLOCKED },
    ]);
  });

  it.each<Pick<PlaceFacilityInput, 'kind' | 'subtype'>>([
    { kind: 'public_service', subtype: 'policeStation' },
    { kind: 'utility_plant', subtype: 'thermalPowerPlant' },
    { kind: 'reward_building', subtype: 'museum' },
  ])('设施 $subtype', (target) => {
    const { state, terrain } = createCity();
    const errorAt = (anchorX: number) => {
      const input = { ...target, anchorX, anchorY: 41, cityClimate: 'temperate' as const };
      return previewPlaceFacility(state, terrain, input).errorCode;
    };
    expect(errorAt(42)).toBe(BLOCKED);
    expect(errorAt(43)).toBeUndefined();
  });

  it.each(['park', 'waste_site'] as const)('用地 %s：刷子跳过占地里的格子', (kind) => {
    const { state, terrain } = createCity();
    const rect = { x0: 42, y0: 42, x1: 46, y1: 43 };
    const { validTiles, excludedTiles } = previewFacilityBrush(state, terrain, { kind, rect });
    expect(excludedTiles).toEqual([tileIndexOf(42, 42)]);
    expect(validTiles).toHaveLength(9);
  });
});

describe('环岛周围可以修', () => {
  it('朝中心直着来的路，和刚好在占地外面的路', () => {
    const city = createRoundaboutCity();
    expect(planRoad(city, [[48, 32], CENTER]).errorCodes).toEqual([]);
    expect(planRoad(city, rowAt(43)).errorCodes).toEqual([]);
  });
});

describe('分区和长楼', () => {
  function createZonedCity(): TransitTestCity {
    const city = createCrossCity();
    addFacility(city, [31, 41], { id: 901, kind: 'utility_plant', subtype: 'waterPlant' });
    addFacility(city, [34, 41], { id: 902, kind: 'utility_plant', subtype: 'thermalPowerPlant' });
    return city;
  }

  function zoneAround({ state, terrain, now }: TransitTestCity): void {
    const rect = { x0: 37, y0: 36, x1: 46, y1: 44 };
    const input = { zone: 'residential', densityCap: 'low', rect } as const;
    const zoned = applyZoneBrush(state, terrain, input, now);
    if (!zoned.ok) throw new Error(zoned.errorCode);
    recomputeUtilities(state);
    recomputeEnvironmentField(state, terrain);
  }

  /** 按 1 级城市的速度长楼，每小时只长几栋。 */
  function grow({ state, terrain, now }: TransitTestCity, hours: number): void {
    for (let hour = 1; hour <= hours; hour++) {
      state.demandBars.fill(10_000);
      const simNowMs = now + hour * 60_000;
      stepBuildingGrowth(state, { terrain, cityLevel: 1, climate: 'temperate', simNowMs });
    }
  }

  function countBuiltTiles({ state }: TransitTestCity): number {
    return listRoundaboutTiles(CENTER_TILE).filter((tile) => state.buildingGrid[tile] !== 0).length;
  }

  it('占地里可以划区，但不长楼；没有环岛时同一片地会长楼', () => {
    const open = createZonedCity();
    zoneAround(open);
    grow(open, 12);
    expect(countBuiltTiles(open)).toBeGreaterThan(0);

    const claimed = createZonedCity();
    claimRoundabout(claimed, CENTER);
    zoneAround(claimed);
    expect(claimed.state.zoneGrid[tileIndexOf(41, 41)]).not.toBe(0);
    grow(claimed, 12);
    expect(claimed.state.buildings.size).toBeGreaterThan(0);
    expect(countBuiltTiles(claimed)).toBe(0);
  });

  it('长过楼以后才占住的地，也不再长楼', () => {
    const city = createZonedCity();
    zoneAround(city);
    // 先让选址结果留在缓存里，再占地
    grow(city, 1);
    const before = countBuiltTiles(city);
    const total = city.state.buildings.size;
    claimRoundabout(city, CENTER);
    grow(city, 12);
    expect(city.state.buildings.size).toBeGreaterThan(total);
    expect(countBuiltTiles(city)).toBe(before);
  });

  it('占地里的分区格不提示还缺什么', () => {
    const city = createZonedCity();
    zoneAround(city);
    const isWaitingToGrow = () =>
      diagnoseEmptyZoneTile(city.state, city.terrain, tileIndexOf(41, 41)).isEmptyZone;
    expect(isWaitingToGrow()).toBe(true);
    claimRoundabout(city, CENTER);
    expect(isWaitingToGrow()).toBe(false);
  });
});
