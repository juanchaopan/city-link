/** 性能测试共用的满城：256×256 的地图上一万栋楼，有河、森林、水电和棋盘路网。 */

import type { SyncBuilding } from '@city-link/protocol';
import { rebuildRoadGridAndGraph } from './road-graph';
import { allocateObjectId, SIM_MAP_SIZE, upsertBuilding, upsertFacility } from './sim-state';
import type { CitySimState } from './sim-state';
import { encodeTerrainSurfaceByte, TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createTransitTestCity, layRoad } from './transit-test-kit';
import type { TransitTestCity } from './transit-test-kit';

/** 满城有多少栋楼。 */
export const FULL_CITY_BUILDING_COUNT = 10_000;

function addRiverAndForest(terrain: SimTerrainView): void {
  for (let y = 0; y < SIM_MAP_SIZE; y++) {
    for (let x = 248; x <= 252; x++) {
      terrain.surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.RIVER;
    }
    if (y >= 60) continue;
    for (let x = 220; x < 245; x++) {
      terrain.surface[tileIndexOf(x, y)] = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, 0);
    }
  }
}

function addUtilityPlant(
  state: CitySimState,
  subtype: 'waterPlant' | 'solarPowerPlant',
  y: number,
): void {
  upsertFacility(state, {
    id: allocateObjectId(state),
    kind: 'utility_plant',
    subtype,
    level: 3,
    anchorX: 214,
    anchorY: y,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

/** 十栋楼里六栋住宅、一栋零售、一栋商务、两栋工业。 */
function makeBuilding(id: number, x: number, y: number, order: number): SyncBuilding {
  const isHome = order < 6;
  const isShop = order === 6 || order === 7;
  const type = isHome ? 'residential' : isShop ? 'commercial' : 'industrial';
  const shopCategory = order === 6 ? 'retail' : 'businessService';
  return {
    id,
    type,
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: isHome ? 'residential' : isShop ? shopCategory : 'consumerGood',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: isHome ? [10, 4, 2, 0] : [0, 0, 0, 0],
    jobsByStars: isHome ? [0, 0, 0, 0] : [12, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function addBuildings(state: CitySimState): void {
  let count = 0;
  for (let roadY = 2; count < FULL_CITY_BUILDING_COUNT; roadY += 5) {
    for (const y of [roadY + 1, roadY + 3]) {
      for (let x = 4; x <= 210 && count < FULL_CITY_BUILDING_COUNT; x += 2) {
        upsertBuilding(state, makeBuilding(allocateObjectId(state), x, y, count % 10));
        count += 1;
      }
    }
  }
}

/** 建好满城，楼都在用。 */
export function createFullCity(): TransitTestCity {
  const city = createTransitTestCity();
  const { state, terrain } = city;
  addRiverAndForest(terrain);
  for (let y = 2; y <= 247; y += 5) {
    layRoad(city, [
      [2, y],
      [213, y],
    ]);
  }
  for (const x of [2, 213]) {
    const column = [
      [x, 2],
      [x, 247],
    ] as const;
    layRoad(city, column, 'four_lane');
  }
  for (let i = 0; i < 10; i++) {
    addUtilityPlant(state, 'waterPlant', 2 + i * 10);
    addUtilityPlant(state, 'solarPowerPlant', 102 + i * 10);
  }
  rebuildRoadGridAndGraph(state);
  addBuildings(state);
  return city;
}
