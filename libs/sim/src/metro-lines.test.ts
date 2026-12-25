import { describe, expect, it } from 'vitest';
import { ensureEnvDynamicFresh } from './city-utilities-env';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { cancelConstruction, commitDemolish, undoLastAction } from './road-actions';
import { previewDemolish } from './road-planner';
import type { DemolishSelectionInput } from './road-planner';
import {
  computeCityMaintenanceBreakdown,
  getDisconnectedFacilityIds,
  getFacilityEffectiveDailyMaintenance,
} from './service-coverage';
import { isForestCleared, upsertBuilding } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { findMetroStationAtStop, getOperatingTransitLine } from './transit-lines';
import {
  advance,
  createTransitTestCity,
  layRoad,
  lineOf,
  openLine,
  planMetro,
  startLine,
} from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const { metroLine, metroStation } = BALANCE_CONFIG_V1.money.transportInfra;

const EAST_WEST: readonly Point[] = [
  [20, 40],
  [60, 40],
];
const NORTH_SOUTH: readonly Point[] = [
  [40, 20],
  [40, 60],
];

function stopsAt(...points: readonly Point[]): number[] {
  return points.map(([x, y]) => tileIndexOf(x, y));
}

function stationStatus(city: TransitTestCity, [x, y]: Point): string | undefined {
  return findMetroStationAtStop(city.state, tileIndexOf(x, y))?.status;
}

function demolish(city: TransitTestCity, selection: DemolishSelectionInput) {
  const preview = previewDemolish(city.state, selection);
  const result = commitDemolish(city.state, preview, city.now);
  if (!result.ok) throw new Error(result.errorCode);
  return { preview, result };
}

/** 线路西端的站会压到一栋住了 5 个人的楼，东端的站会压到一格森林。 */
function createCityWithObstacles(): TransitTestCity {
  const city = createTransitTestCity();
  city.terrain.surface[tileIndexOf(60, 41)] = TERRAIN_SURFACE.FOREST;
  upsertBuilding(city.state, {
    id: 500,
    type: 'residential',
    anchorX: 20,
    anchorY: 40,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'res_low',
    variant: 1,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [5, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  });
  return city;
}

describe('地铁线预览', () => {
  it('两端自动加站，造价按格和站，工期取线和站里长的', () => {
    const city = createTransitTestCity();
    expect(planMetro(city, EAST_WEST)).toMatchObject({
      canConfirm: true,
      loop: false,
      stops: stopsAt([20, 40], [60, 40]),
      newTileCount: 41,
      totalCost: 41 * metroLine.buildCost + 2 * metroStation.buildCost,
      durationSec: 600,
      dailyMaintenanceDelta: 41 * metroLine.dailyMaintenance + 2 * metroStation.dailyMaintenance,
    });
    const long = planMetro(city, [
      [20, 40],
      [140, 40],
    ]);
    expect(long.durationSec).toBe(16 * 60);
  });

  it('线上加的站按走向排序；不在线上或在水上的放不了，线本身能从水下过', () => {
    const city = createTransitTestCity();
    const plan = planMetro(city, EAST_WEST, [
      [50, 40],
      [30, 40],
    ]);
    expect(plan.stops).toEqual(stopsAt([20, 40], [30, 40], [50, 40], [60, 40]));

    expect(planMetro(city, EAST_WEST, [[30, 45]]).invalidStops).toEqual([
      { tile: tileIndexOf(30, 45), errorCode: 'NOT_ON_LINE' },
    ]);
    for (let y = 38; y <= 42; y++) {
      city.terrain.surface.fill(TERRAIN_SURFACE.LAKE, tileIndexOf(48, y), tileIndexOf(53, y));
    }
    const underLake = planMetro(city, EAST_WEST, [[50, 40]]);
    expect(underLake.invalidStops).toEqual([{ tile: tileIndexOf(50, 40), errorCode: 'NOT_FLAT' }]);
    expect(underLake.errorCodes).toEqual(['STOP_INVALID']);
    expect(planMetro(city, EAST_WEST).errorCodes).toEqual([]);
  });

  it('首尾相同就是环线，站不够 3 座不行；自己交叉不行', () => {
    const city = createTransitTestCity();
    const ring: readonly Point[] = [
      [20, 20],
      [40, 20],
      [40, 40],
      [20, 40],
      [20, 20],
    ];
    expect(planMetro(city, ring)).toMatchObject({ loop: true, errorCodes: ['TOO_FEW_STOPS'] });
    const enough = planMetro(city, ring, [
      [40, 30],
      [30, 40],
    ]);
    expect(enough.errorCodes).toEqual([]);
    const crossed = planMetro(city, [
      [20, 20],
      [40, 20],
      [40, 30],
      [30, 30],
      [30, 10],
    ]);
    expect(crossed.errorCodes).toEqual(['SELF_CROSSING']);
  });

  it('站落在楼上走征收并清林，正好放不下时挪到旁边一格', () => {
    const city = createCityWithObstacles();
    layRoad(city, [
      [31, 30],
      [31, 50],
    ]);
    const plan = planMetro(city, EAST_WEST, [[30, 40]]);
    expect(plan).toMatchObject({
      canConfirm: true,
      expropriatedBuildingIds: [500],
      expropriatedPopulation: 5,
      clearedForestTiles: [tileIndexOf(60, 41)],
    });
    expect(plan.stops[1]).toBe(tileIndexOf(29, 40));
    startLine(city, plan);
    expect(city.state.buildings.get(500)?.status).toBe('vacating');
    expect(isForestCleared(city.state, tileIndexOf(60, 41))).toBe(true);
  });

  it('6 级解锁，钱不够不能确认', () => {
    const city = createTransitTestCity(5);
    city.state.money = 100;
    expect(planMetro(city, EAST_WEST)).toMatchObject({
      errorCodes: ['LEVEL_LOCKED'],
      canAfford: false,
    });
  });
});

describe('地铁线交叉', () => {
  it('交叉处自动加站，完工后两条线都停', () => {
    const city = createTransitTestCity();
    const first = openLine(city, planMetro(city, EAST_WEST));
    const plan = planMetro(city, NORTH_SOUTH);
    const cross = tileIndexOf(40, 40);
    expect(plan.stations.map(({ stopTile, automatic }) => [stopTile, automatic])).toEqual([
      [tileIndexOf(40, 20), false],
      [cross, true],
      [tileIndexOf(40, 60), false],
    ]);
    const second = startLine(city, plan).lineId;
    expect(lineOf(city, first).stops).not.toContain(cross);
    const events = advance(city, plan.durationSec);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'transit_lines_changed', lineIds: [first, second] }),
    );
    expect(lineOf(city, first).stops).toEqual(stopsAt([20, 40], [40, 40], [60, 40]));
    expect(lineOf(city, second).stops).toContain(cross);
  });

  it('斜线在四格中间交叉也加站', () => {
    const city = createTransitTestCity();
    openLine(
      city,
      planMetro(city, [
        [20, 20],
        [40, 40],
      ]),
    );
    const plan = planMetro(city, [
      [40, 21],
      [21, 40],
    ]);
    const automatic = plan.stations.filter((station) => station.automatic);
    expect(automatic.map(({ stopTile }) => stopTile)).toEqual(stopsAt([30, 30]));
  });

  it('交叉处已有站就共用，不再付这一站的钱', () => {
    const city = createTransitTestCity();
    openLine(city, planMetro(city, EAST_WEST, [[40, 40]]));
    const plan = planMetro(city, NORTH_SOUTH);
    expect(plan.stops).toContain(tileIndexOf(40, 40));
    expect(plan.stationCost).toBe(2 * metroStation.buildCost);
    expect(plan.dailyMaintenanceDelta).toBe(
      41 * metroLine.dailyMaintenance + 2 * metroStation.dailyMaintenance,
    );
  });

  it('交叉处放不了站时只穿过', () => {
    const city = createTransitTestCity();
    openLine(city, planMetro(city, EAST_WEST));
    layRoad(city, [
      [35, 40],
      [45, 40],
    ]);
    const plan = planMetro(city, NORTH_SOUTH);
    expect(plan.canConfirm).toBe(true);
    expect(plan.stops).toEqual(stopsAt([40, 20], [40, 60]));
  });
});

describe('地铁线改线、取消和撤销', () => {
  const longer: readonly Point[] = [
    [20, 40],
    [70, 40],
  ];

  it('只付新增的格和站；完工前走原线，完工后拆掉不用的站', () => {
    const city = createTransitTestCity();
    const lineId = openLine(city, planMetro(city, EAST_WEST));
    const plan = planMetro(city, longer, [], lineId);
    expect(plan).toMatchObject({
      newTileCount: 10,
      totalCost: 10 * metroLine.buildCost + metroStation.buildCost,
    });
    startLine(city, plan);
    expect(getOperatingTransitLine(city.state, lineId)?.stops).toEqual(stopsAt([20, 40], [60, 40]));
    advance(city, plan.durationSec - 1);
    expect(stationStatus(city, [60, 40])).toBe('active');
    expect(stationStatus(city, [70, 40])).toBe('constructing');
    advance(city, 1);
    expect(stationStatus(city, [60, 40])).toBeUndefined();
    expect(stationStatus(city, [70, 40])).toBe('active');
    expect(lineOf(city, lineId)).toMatchObject({ status: 'active', suspended: false });
    expect(city.state.transitLineOriginals.size).toBe(0);
  });

  it('改线半路取消：按剩余工期退款，恢复原线，新站移除', () => {
    const city = createTransitTestCity();
    const lineId = openLine(city, planMetro(city, EAST_WEST));
    const before = lineOf(city, lineId);
    const plan = planMetro(city, longer, [], lineId);
    const { createdConstructionIds, createdFacilityIds } = startLine(city, plan);
    advance(city, plan.durationSec / 2);
    const result = cancelConstruction(city.state, createdConstructionIds[0] ?? 0, city.now);
    expect(result).toMatchObject({
      ok: true,
      refunded: plan.totalCost / 2,
      syncDelta: { objectsRemove: createdFacilityIds, transitLinesUpsert: [before] },
    });
    expect(lineOf(city, lineId)).toEqual(before);
    expect(stationStatus(city, [70, 40])).toBeUndefined();
  });

  it('10 秒内撤销新线，钱、站、楼和森林全部复原', () => {
    const city = createCityWithObstacles();
    const { money } = city.state;
    const { undoRecord } = startLine(city, planMetro(city, EAST_WEST));
    expect(city.state.money).toBeLessThan(money);
    expect(undoLastAction(city.state, undoRecord, city.now + 10_000).ok).toBe(true);
    expect(city.state.money).toBe(money);
    expect(city.state.facilities.size + city.state.transitLines.size).toBe(0);
    expect(city.state.constructions.size).toBe(0);
    expect(city.state.buildings.get(500)?.status).toBe('active');
    expect(isForestCleared(city.state, tileIndexOf(60, 41))).toBe(false);
  });

  it('10 秒内取消新线，全额退款并恢复森林', () => {
    const city = createCityWithObstacles();
    const { money } = city.state;
    const { createdConstructionIds } = startLine(city, planMetro(city, EAST_WEST));
    const result = cancelConstruction(city.state, createdConstructionIds[0] ?? 0, city.now);
    expect(result).toMatchObject({ ok: true, syncDelta: { rolledBackForestTiles: 1 } });
    expect(city.state.money).toBe(money);
    expect(city.state.facilities.size).toBe(0);
  });

  it('新站已被别的线用上：不能撤销；取消时站接着建，只退其余的钱', () => {
    const city = createTransitTestCity();
    const plan = planMetro(city, EAST_WEST, [[40, 40]]);
    const first = startLine(city, plan);
    const second = startLine(city, planMetro(city, NORTH_SOUTH));
    expect(undoLastAction(city.state, first.undoRecord, city.now)).toMatchObject({
      errorCode: 'UNDO_NOT_APPLICABLE',
    });
    const result = cancelConstruction(city.state, first.createdConstructionIds[0] ?? 0, city.now);
    expect(result).toMatchObject({
      ok: true,
      refunded: plan.totalCost - metroStation.buildCost,
    });
    expect(stationStatus(city, [40, 40])).toBe('constructing');
    expect(stationStatus(city, [20, 40])).toBeUndefined();
    advance(city, 600);
    expect(stationStatus(city, [40, 40])).toBe('active');
    expect(lineOf(city, second.lineId)).toMatchObject({ status: 'active', suspended: false });
  });
});

describe('拆地铁线和地铁站', () => {
  function openCrossedLines(city: TransitTestCity) {
    const first = openLine(city, planMetro(city, EAST_WEST, [[40, 40]]));
    return { first, second: openLine(city, planMetro(city, NORTH_SOUTH)) };
  }

  it('拆整条线时，只属于它的站一起拆，共用的留下', () => {
    const city = createTransitTestCity();
    const { first, second } = openCrossedLines(city);
    const { preview, result } = demolish(city, { transitLineIds: [first] });
    const ownStations = stopsAt([20, 40], [60, 40]).map(
      (stop) => findMetroStationAtStop(city.state, stop)?.id,
    );
    expect(preview.facilityIds).toEqual(ownStations);
    expect(preview.suspendedTransitLineIds).toEqual([]);
    expect(undoLastAction(city.state, result.undoRecord, city.now).ok).toBe(true);
    expect(stationStatus(city, [20, 40])).toBe('active');
    expect(lineOf(city, first).status).toBe('active');

    demolish(city, { transitLineIds: [first] });
    advance(city, 11);
    expect(stationStatus(city, [20, 40])).toBeUndefined();
    expect(stationStatus(city, [40, 40])).toBe('active');
    expect([...city.state.transitLines.keys()]).toEqual([second]);
    expect(lineOf(city, second).suspended).toBe(false);
  });

  it('单独拆共用站，两条线都暂停；改线去掉这一站后恢复', () => {
    const city = createTransitTestCity();
    const { first, second } = openCrossedLines(city);
    const { preview } = demolish(city, { tiles: [tileIndexOf(41, 41)] });
    expect(preview.suspendedTransitLineIds).toEqual([first, second]);
    advance(city, 11);
    expect(lineOf(city, first).suspended).toBe(true);
    expect(lineOf(city, first).path).toHaveLength(41);
    expect(computeCityMaintenanceBreakdown(city.state)).toMatchObject({
      dailyTransit: 0,
      dailyTransport: 0,
    });

    demolish(city, { transitLineIds: [second] });
    advance(city, 11);
    const plan = planMetro(city, EAST_WEST, [], first);
    expect(plan).toMatchObject({ totalCost: 0, canConfirm: true });
    startLine(city, plan);
    advance(city, plan.durationSec);
    expect(lineOf(city, first)).toMatchObject({
      suspended: false,
      stops: stopsAt([20, 40], [60, 40]),
    });
  });

  it('共用站只收一次维护费；一条线暂停时，另一条还在用的站照收', () => {
    const city = createTransitTestCity();
    const { first } = openCrossedLines(city);
    expect(computeCityMaintenanceBreakdown(city.state)).toMatchObject({
      dailyTransit: 82 * metroLine.dailyMaintenance,
      dailyTransport: 5 * metroStation.dailyMaintenance,
    });
    demolish(city, { tiles: [tileIndexOf(20, 40)] });
    advance(city, 11);
    expect(lineOf(city, first).suspended).toBe(true);
    expect(computeCityMaintenanceBreakdown(city.state)).toMatchObject({
      dailyTransit: 41 * metroLine.dailyMaintenance,
      dailyTransport: 3 * metroStation.dailyMaintenance,
    });
    const dailyOf = ([x, y]: Point): number =>
      getFacilityEffectiveDailyMaintenance(
        city.state,
        findMetroStationAtStop(city.state, tileIndexOf(x, y))?.id ?? 0,
      );
    expect(dailyOf([60, 40])).toBe(0);
    expect(dailyOf([40, 40])).toBe(metroStation.dailyMaintenance);
  });

  it('线经过的格子减环境分，站和重叠的线不重复减；站不用贴路', () => {
    const city = createTransitTestCity();
    openCrossedLines(city);
    const { centerScore } = BALANCE_CONFIG_V1.growth.environment.sources.metroUnderground;
    const readNoise = (): (number | undefined)[] => {
      ensureEnvDynamicFresh(city.state, city.terrain);
      return stopsAt([30, 40], [40, 40], [41, 41], [30, 41]).map(
        (tile) => city.state.envNoiseGrid[tile],
      );
    };
    expect(readNoise()).toEqual([centerScore, centerScore, centerScore, 0]);
    expect(getDisconnectedFacilityIds(city.state)).toEqual([]);

    demolish(city, { transitLineIds: [...city.state.transitLines.keys()] });
    advance(city, 11);
    expect(readNoise()).toEqual([0, 0, 0, 0]);
  });
});
