import { describe, expect, it } from 'vitest';
import { rebuildRoadGridAndGraph } from './road-graph';
import { previewRoundaboutSite } from './road-intersections';
import type { RoundaboutSite, RoundaboutSiteReason } from './roundabout-site';
import {
  addFacility,
  addHouse,
  CENTER,
  CENTER_TILE,
  claimRoundabout,
  createCrossCity,
  createRoundaboutCity,
  HOUSE_ID,
  layCross,
} from './roundabout-test-kit';
import { addRoadSegment, SIM_MAP_SIZE, upsertRailSegment } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { createTransitTestCity, layRoad, openLine, planBus, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

type Obstacle = (city: TransitTestCity) => void;

const VERTEX_ROW = SIM_MAP_SIZE + 1;

function siteAt(city: TransitTestCity, [x, y]: Point): RoundaboutSite | undefined {
  rebuildRoadGridAndGraph(city.state);
  return previewRoundaboutSite(city.state, city.terrain, tileIndexOf(x, y));
}

/** 离左边或右边很近的十字路口。 */
function createEdgeCity(x: number): TransitTestCity {
  const city = createTransitTestCity();
  layRoad(city, [
    [Math.max(0, x - 5), 40],
    [Math.min(SIM_MAP_SIZE - 1, x + 5), 40],
  ]);
  layRoad(city, [
    [x, 30],
    [x, 50],
  ]);
  return city;
}

function roadThrough(...points: readonly Point[]): Obstacle {
  return (city) => {
    layRoad(city, points);
  };
}

function highway(elevated: boolean): Obstacle {
  return ({ state }) => {
    const tiles = traceTiles([42, 42], [42, 48]);
    addRoadSegment(state, { grade: 'highway', elevated, tiles, status: 'active' });
  };
}

function roundaboutAt(center: Point): Obstacle {
  return (city) => {
    layCross(city, center);
    claimRoundabout(city, center);
  };
}

/** 抬高占地里的一个顶点，周围四格成为坡。 */
const slope: Obstacle = ({ terrain }) => {
  terrain.heights[42 * VERTEX_ROW + 42] = 2;
};

const water: Obstacle = ({ terrain }) => {
  terrain.surface[tileIndexOf(38, 38)] = TERRAIN_SURFACE.LAKE;
};

const ramp: Obstacle = (city) => {
  addFacility(city, [41, 41], { id: 801, kind: 'transport_facility', subtype: 'ramp' });
};

const rail: Obstacle = ({ state }) => {
  upsertRailSegment(state, { id: 700, tiles: traceTiles([38, 42], [38, 48]), length: 7 });
};

const park: Obstacle = (city) => {
  addFacility(city, [41, 37], { id: 800, kind: 'park', subtype: 'park' });
};

const busStop: Obstacle = (city) => {
  const plan = planBus(city, [
    [42, 40],
    [49, 40],
  ]);
  openLine(city, plan);
};

const neighborJunction: Obstacle = (city) => {
  layCross(city, [42, 40]);
};

describe('环岛占地', () => {
  it('平地上只有从中心直着出去的路时放得下，斜着出去的也算；出了内圈可以转弯', () => {
    const city = createCrossCity();
    expect(siteAt(city, CENTER)).toEqual({ valid: true, buildingIds: [] });
    layRoad(city, [CENTER, [48, 48]]);
    layRoad(city, [CENTER, [42, 38], [42, 30]]);
    expect(siteAt(city, CENTER)).toEqual({ valid: true, buildingIds: [] });
  });

  it('不在路口上的格子没有结果', () => {
    expect(siteAt(createCrossCity(), [45, 40])).toBeUndefined();
  });

  it('列出占地上要先搬走的楼，占地外面的不算', () => {
    const city = createCrossCity();
    addHouse(city, [42, 42]);
    expect(siteAt(city, CENTER)).toEqual({ valid: true, buildingIds: [HOUSE_ID] });
    const outside = createCrossCity();
    addHouse(outside, [43, 42]);
    expect(siteAt(outside, CENTER)).toEqual({ valid: true, buildingIds: [] });
  });

  it('中心离四边至少要有 2 格', () => {
    for (const x of [1, SIM_MAP_SIZE - 2]) {
      expect(siteAt(createEdgeCity(x), [x, 40])?.reason).toBe('NEAR_MAP_EDGE');
    }
    for (const x of [2, SIM_MAP_SIZE - 3]) {
      expect(siteAt(createEdgeCity(x), [x, 40])?.valid).toBe(true);
    }
  });

  it.each<readonly [string, RoundaboutSiteReason, Obstacle]>([
    ['坡', 'NOT_FLAT', slope],
    ['水', 'HAS_WATER', water],
    ['不通向中心的路', 'HAS_OTHER_ROAD', roadThrough([42, 42], [48, 42])],
    ['在内圈转弯的路', 'HAS_OTHER_ROAD', roadThrough(CENTER, [41, 41], [41, 48])],
    ['地面高速', 'HAS_OTHER_ROAD', highway(false)],
    ['高架', 'HAS_OTHER_ROAD', highway(true)],
    ['匝道', 'HAS_OTHER_ROAD', ramp],
    ['铁路', 'HAS_RAIL', rail],
    ['公园', 'HAS_PUBLIC_BUILDING', park],
    ['公交站', 'HAS_PUBLIC_BUILDING', busStop],
    ['相隔 4 格的环岛', 'OVERLAPS_ROUNDABOUT', roundaboutAt([44, 40])],
    ['隔 1 格的另一个路口', 'JUNCTIONS_TOO_CLOSE', neighborJunction],
  ])('占地上有%s时放不下，原因是 %s', (_label, reason, addObstacle) => {
    const city = createCrossCity();
    addObstacle(city);
    expect(siteAt(city, CENTER)).toEqual({ valid: false, reason, buildingIds: [] });
  });

  it('两条斜路在格角交叉的路口不在格子中间，放不下', () => {
    const city = createTransitTestCity();
    roadThrough([30, 30], [34, 34])(city);
    roadThrough([31, 34], [35, 30])(city);
    expect(siteAt(city, [32, 32])?.reason).toBe('OFF_TILE_CENTER');
  });

  it('相隔 5 格的环岛互不影响', () => {
    const city = createCrossCity();
    roundaboutAt([45, 40])(city);
    expect(siteAt(city, CENTER)?.valid).toBe(true);
  });

  it('有几个原因时按固定次序取第一个', () => {
    const city = createCrossCity();
    // 从次序最后的原因开始，一个个加上更靠前的
    const steps: readonly (readonly [RoundaboutSiteReason, Obstacle])[] = [
      ['JUNCTIONS_TOO_CLOSE', neighborJunction],
      ['OVERLAPS_ROUNDABOUT', roundaboutAt([36, 40])],
      ['HAS_PUBLIC_BUILDING', park],
      ['HAS_RAIL', rail],
      ['HAS_OTHER_ROAD', highway(true)],
      ['HAS_WATER', water],
      ['NOT_FLAT', slope],
    ];
    for (const [reason, addObstacle] of steps) {
      addObstacle(city);
      expect(siteAt(city, CENTER)?.reason).toBe(reason);
    }

    const edge = createEdgeCity(1);
    edge.terrain.surface[tileIndexOf(2, 41)] = TERRAIN_SURFACE.LAKE;
    expect(siteAt(edge, [1, 40])?.reason).toBe('NEAR_MAP_EDGE');
  });

  it('已经是环岛的路口不和自己冲突', () => {
    const { state, terrain } = createRoundaboutCity();
    expect(previewRoundaboutSite(state, terrain, CENTER_TILE)?.valid).toBe(true);
  });
});
