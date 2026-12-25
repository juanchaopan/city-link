import { TRAFFIC_ZONES_PER_SIDE } from '../traffic-state';
import {
  asRecord,
  checkDensityValues,
  checkIntFields,
  checkIntTuple,
  checkKeyedObjects,
  checkSubRecord,
  checkUniformIntRecord,
  getOwn,
  joinPath,
  type IntBounds,
  type ValidationCollector,
} from './validate-helpers';

const WIDE_BPS_BOUNDS: IntBounds = [0, 100_000];

const ROAD_SEGMENT_KEYS = ['twoLane', 'fourLane', 'highway', 'ramp'] as const;

const INTERSECTION_KEYS = [
  'twoLaneSignal',
  'fourLaneSignal',
  'roundabout',
  'rampJunction',
  'interchange',
] as const;

function checkRoadsAndIntersections(
  traffic: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkKeyedObjects(
    getOwn(traffic, 'roadSegments'),
    ROAD_SEGMENT_KEYS,
    'traffic.roadSegments',
    (item, itemPath, col) => {
      const rec = asRecord(item, itemPath, col);
      if (rec) {
        checkIntFields(
          rec,
          [
            ['lanes', 1, 16],
            ['laneDailyCapacityPcu', 1, 100_000],
            ['baseTravelTimeCentiMinPerTile', 1, 10_000],
          ],
          itemPath,
          col,
        );
      }
    },
    collector,
  );
  checkKeyedObjects(
    getOwn(traffic, 'intersections'),
    INTERSECTION_KEYS,
    'traffic.intersections',
    (item, itemPath, col) => {
      const rec = asRecord(item, itemPath, col);
      if (rec) {
        checkIntFields(
          rec,
          [
            ['baseCapacityPcu', 1, 1_000_000],
            ['baseDelayCentiMin', 0, 10_000],
          ],
          itemPath,
          col,
        );
      }
    },
    collector,
  );
}

function checkTransit(traffic: Record<string, unknown>, collector: ValidationCollector): void {
  const transit = checkSubRecord(traffic, 'transit', 'traffic', collector);
  if (!transit) {
    return;
  }
  checkIntFields(
    transit,
    [
      ['busWalkRadiusTiles', 1, 128],
      ['metroWalkRadiusTiles', 1, 128],
      ['walkTimeCentiMinPerTile', 0, 10_000],
      ['busWaitTimeCentiMin', 0, 10_000],
      ['metroWaitTimeCentiMin', 0, 10_000],
      ['transferPenaltyCentiMin', 0, 10_000],
      ['metroTravelTimeCentiMinPerTile', 1, 10_000],
      ['dailyModeShareStepBps', 1, 10_000],
    ],
    'traffic.transit',
    collector,
  );
  const vCost = checkSubRecord(transit, 'virtualCost', 'traffic.transit', collector);
  if (vCost) {
    checkUniformIntRecord(
      vCost,
      ['fuelPerTile', 'busFare', 'metroFare'],
      [0, 10_000],
      'traffic.transit.virtualCost',
      collector,
    );
    checkDensityValues(
      getOwn(vCost, 'parkingFeeByDensity'),
      'traffic.transit.virtualCost.parkingFeeByDensity',
      [0, 10_000],
      collector,
    );
  }
  checkIntTuple(
    getOwn(transit, 'costToTimeByIncomeStarBps'),
    4,
    WIDE_BPS_BOUNDS,
    'traffic.transit.costToTimeByIncomeStarBps',
    collector,
  );
}

function checkPcuConversion(
  traffic: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  const pcu = checkSubRecord(traffic, 'pcuConversion', 'traffic', collector);
  if (!pcu) {
    return;
  }
  checkIntFields(
    pcu,
    [
      ['commuteCarTripsPerWorker', 1, 100],
      ['visitorsPerCarTrip', 1, 100],
      ['cargoUnitsPerTruck', 1, 1_000],
      ['truckPcu', 1, 100],
      ['busPassengerCapacity', 1, 1_000],
      ['busPcu', 1, 100],
    ],
    'traffic.pcuConversion',
    collector,
  );
  checkIntTuple(
    getOwn(pcu, 'shoppingCarTripsPerResidentByStarBps'),
    4,
    WIDE_BPS_BOUNDS,
    'traffic.pcuConversion.shoppingCarTripsPerResidentByStarBps',
    collector,
  );
}

function getOwnOf(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? getOwn(value as Record<string, unknown>, key)
    : undefined;
}

/**
 * 列出副作用里带车流的奖励建筑编号。
 *
 * 奖励建筑表本身为空或有坏条目时返回 undefined：地图分组的校验已经报告过，不再重复报车次对不上。
 */
function collectTrafficRewardIds(root: Record<string, unknown>): string[] | undefined {
  const buildings = getOwnOf(getOwn(root, 'map'), 'rewardBuildings');
  if (!Array.isArray(buildings) || buildings.length === 0) {
    return undefined;
  }
  const ids: string[] = [];
  for (const item of buildings as unknown[]) {
    const id = getOwnOf(item, 'id');
    const effects = getOwnOf(item, 'sideEffects');
    if (typeof id !== 'string' || !Array.isArray(effects)) {
      return undefined;
    }
    if (effects.includes('traffic')) ids.push(id);
  }
  return ids;
}

function checkRewardBuildingDailyTrips(
  root: Record<string, unknown>,
  traffic: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  const path = 'traffic.rewardBuildingDailyTrips';
  const trips = checkSubRecord(traffic, 'rewardBuildingDailyTrips', 'traffic', collector);
  const expectedIds = collectTrafficRewardIds(root);
  if (!trips || !expectedIds) {
    return;
  }
  checkUniformIntRecord(trips, expectedIds, [1, 100_000], path, collector);
  for (const id of Object.keys(trips)) {
    if (!expectedIds.includes(id)) {
      collector.add(joinPath(path, id), 'CONSTRAINT', '只有副作用带车流的奖励建筑才有附加车次');
    }
  }
}

/** 存档里的跨区时间表按固定的大区数定长保存，所以大区边长必须正好把地图每边分成那么多份。 */
function checkZoneSize(
  root: Record<string, unknown>,
  traffic: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  const mapSize = getOwnOf(getOwnOf(getOwn(root, 'map'), 'terrain'), 'mapSize');
  const zoneSize = getOwn(traffic, 'trafficZoneSize');
  if (typeof mapSize !== 'number' || typeof zoneSize !== 'number') {
    return;
  }
  if (zoneSize * TRAFFIC_ZONES_PER_SIDE !== mapSize) {
    collector.add(
      'traffic.trafficZoneSize',
      'CONSTRAINT',
      `大区边长必须把地图每边分成 ${String(TRAFFIC_ZONES_PER_SIDE)} 份`,
    );
  }
}

/** 校验交通分组；奖励建筑的附加车次要和地图分组里的奖励建筑表对得上，所以传入整份配置。 */
export function validateTrafficGroup(
  root: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  const traffic = checkSubRecord(root, 'traffic', '', collector);
  if (!traffic) {
    return;
  }
  checkIntFields(
    traffic,
    [
      ['trafficZoneSize', 1, 256],
      ['doorToDoorMaxOrigins', 0, 65_536],
      ['dailyAssignmentIterations', 1, 100],
    ],
    'traffic',
    collector,
  );
  checkZoneSize(root, traffic, collector);
  checkPcuConversion(traffic, collector);
  checkRewardBuildingDailyTrips(root, traffic, collector);
  checkUniformIntRecord(
    getOwn(traffic, 'congestion'),
    ['minBps', 'maxBps', 'loadSquareFactorBps', 'clientTransitMinBps', 'clientTransitMaxBps'],
    [1, 500_000],
    'traffic.congestion',
    collector,
  );
  checkRoadsAndIntersections(traffic, collector);
  checkTransit(traffic, collector);
}
