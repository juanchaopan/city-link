import type { SyncBuilding } from '@city-link/protocol';
import {
  addRoadSegment,
  type CitySimState,
  encodeZoneType,
  rebuildRoadGridAndGraph,
  setIntersectionOverride,
  tileIndexOf,
  tileXOf,
  tileYOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createBuildController } from './build-controller';
import { createCitySimSession } from './city-sim-bridge';
import { createForestTerrain, type Point, rectTiles } from './honest-player-test-kit';

const CENTER: Point = [40, 40];
const CENTER_TILE = tileIndexOf(...CENTER);
const NOW = 100_000;
const RICH = 10_000_000;
const ROUNDABOUT_COST = 60_000;
const SIGNAL_COST = 10_000;
const VACATE_MS = 120_000;

function addRoad(state: CitySimState, from: Point, to: Point): void {
  addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles: rectTiles(from, to) });
}

function addHome(state: CitySimState, id: number, [anchorX, anchorY]: Point): void {
  const home: SyncBuilding = {
    id,
    type: 'residential',
    anchorX,
    anchorY,
    width: 1,
    depth: 1,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [10, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
  upsertBuilding(state, home);
}

function addParkAt(state: CitySimState, [anchorX, anchorY]: Point): void {
  upsertFacility(state, {
    id: 900,
    kind: 'park',
    subtype: 'park',
    level: 1,
    anchorX,
    anchorY,
    width: 1,
    depth: 1,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

function addFourArms(state: CitySimState): void {
  addRoad(state, [30, 40], [50, 40]);
  addRoad(state, [40, 30], [40, 50]);
}

/** 平地上的一座小城，`prepare` 在路网算好以前把路和别的东西布置好。 */
function createCity(prepare: (state: CitySimState) => void) {
  const session = createCitySimSession({
    terrain: createForestTerrain(),
    money: RICH,
    level: 10,
    enableHourlyPipeline: false,
  });
  const state = session.getState();
  prepare(state);
  rebuildRoadGridAndGraph(state);
  session.notifyStateMutated();
  const controller = createBuildController({ session, nowMs: () => NOW });
  const inspectAt = (x: number, y: number, nowMs = NOW) =>
    controller.inspectTile(tileIndexOf(x, y), nowMs);
  return { session, state, controller, inspectAt };
}

function createRoundabout(prepare: (state: CitySimState) => void = () => undefined) {
  return createCity((state) => {
    addFourArms(state);
    setIntersectionOverride(state, CENTER_TILE, 'roundabout');
    prepare(state);
  });
}

describe('点路口', () => {
  it('点环道、绿岛和占地里直着进来的路，都选中环岛的中心', () => {
    const { inspectAt } = createRoundabout();
    const ring = rectTiles([39, 39], [41, 41]);
    const arms = [
      tileIndexOf(38, 40),
      tileIndexOf(42, 40),
      tileIndexOf(40, 38),
      tileIndexOf(40, 42),
    ];
    for (const tile of [...ring, ...arms]) {
      const [x, y] = [tileXOf(tile), tileYOf(tile)];
      expect(inspectAt(x, y), `${String(x)},${String(y)}`).toMatchObject({
        kind: 'intersection',
        tileIndex: CENTER_TILE,
        x: 40,
        y: 40,
        conversion: { currentKind: 'roundabout', nextKind: 'signal', cost: SIGNAL_COST },
      });
    }
  });

  it('占地角上的分区空地不属于环岛，占地外的路还是路', () => {
    const corners = [tileIndexOf(38, 38), tileIndexOf(42, 41)];
    const { inspectAt } = createRoundabout((state) => {
      for (const tile of corners) state.zoneGrid[tile] = encodeZoneType('residential');
    });
    for (const tile of corners) {
      expect(inspectAt(tileXOf(tile), tileYOf(tile))?.kind).not.toBe('intersection');
    }
    expect(inspectAt(43, 40)?.kind).toBe('road');
  });

  it('红绿灯只有路口那一格选中路口，旁边是路', () => {
    const { inspectAt } = createCity(addFourArms);
    expect(inspectAt(40, 40)).toMatchObject({
      kind: 'intersection',
      conversion: { currentKind: 'signal', nextKind: 'roundabout', cost: ROUNDABOUT_COST },
    });
    expect(inspectAt(41, 40)?.kind).toBe('road');
    expect(inspectAt(41, 41)).toBeNull();
  });

  it('合并的大路口点哪一格都选中同一个路口，不能换成环岛', () => {
    const { inspectAt } = createCity((state) => {
      addRoad(state, [30, 40], [50, 40]);
      addRoad(state, [40, 30], [40, 40]);
      addRoad(state, [41, 40], [41, 50]);
    });
    const left = inspectAt(40, 40);
    const right = inspectAt(41, 40);
    expect(left).toMatchObject({
      kind: 'intersection',
      conversion: { failure: { errorCode: 'ROUNDABOUT_BLOCKED' } },
    });
    expect(right).toEqual(left);
  });
});

describe('换路口', () => {
  const createWithHome = () =>
    createCity((state) => {
      addFourArms(state);
      addHome(state, 501, [41, 41]);
    });

  it('没有楼时马上换好，撤销全额退钱、变回红绿灯', () => {
    const { state, controller, inspectAt } = createCity(addFourArms);
    expect(controller.toggleBuiltIntersectionKind(CENTER_TILE, NOW).ok).toBe(true);
    expect(state.money).toBe(RICH - ROUNDABOUT_COST);
    expect(inspectAt(41, 41)).toMatchObject({ conversion: { currentKind: 'roundabout' } });

    expect(controller.undoLast(NOW + 9_000).ok).toBe(true);
    expect(state.money).toBe(RICH);
    expect(inspectAt(40, 40)).toMatchObject({ conversion: { currentKind: 'signal' } });
  });

  it('有楼时先开工：点路口是工地，点正在搬的楼还是那栋楼，工地记着是哪个路口', () => {
    const { session, controller, inspectAt } = createWithHome();
    expect(inspectAt(40, 40)).toMatchObject({
      conversion: { expropriatedBuildingIds: [501], expropriatedPopulation: 10 },
    });
    expect(controller.toggleBuiltIntersectionKind(CENTER_TILE, NOW).ok).toBe(true);
    expect(inspectAt(40, 40)).toMatchObject({
      kind: 'construction',
      title: '路口换环岛',
      remainingMs: VACATE_MS,
      paid: ROUNDABOUT_COST,
    });
    expect(inspectAt(41, 41)).toMatchObject({ kind: 'building', building: { id: 501 } });
    expect(inspectAt(41, 40)?.kind).toBe('road');
    const { constructions } = session.getRenderSnapshot(NOW);
    expect(constructions.map(({ junctionTile }) => junctionTile)).toEqual([CENTER_TILE]);
  });

  it('开工 15 秒后取消，按剩余工期退钱，路口还是红绿灯', () => {
    const { state, controller, inspectAt } = createWithHome();
    controller.toggleBuiltIntersectionKind(CENTER_TILE, NOW);
    const later = NOW + 15_000;
    const site = inspectAt(40, 40, later);
    if (site?.kind !== 'construction') throw new Error('应该还在施工');
    expect(site.estimatedCancelRefund).toBe(52_500);
    expect(controller.cancelConstructionSite(site.constructionId, later)).toMatchObject({
      ok: true,
      refunded: 52_500,
    });
    expect(state.money).toBe(RICH - ROUNDABOUT_COST + 52_500);
    expect(inspectAt(40, 40, later)).toMatchObject({
      kind: 'intersection',
      conversion: { currentKind: 'signal' },
    });
  });

  it('按下时已经放不下或钱不够，都不扣钱', () => {
    const { state, session, controller } = createCity(addFourArms);
    addParkAt(state, [42, 42]);
    session.notifyStateMutated();
    expect(controller.toggleBuiltIntersectionKind(CENTER_TILE, NOW)).toMatchObject({
      ok: false,
      errorCode: 'ROUNDABOUT_BLOCKED',
      siteReason: 'HAS_PUBLIC_BUILDING',
    });
    expect(state.money).toBe(RICH);

    const poor = createCity(addFourArms);
    poor.session.setMoney(ROUNDABOUT_COST - 1);
    expect(poor.controller.toggleBuiltIntersectionKind(CENTER_TILE, NOW)).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
    });
    expect(poor.state.money).toBe(ROUNDABOUT_COST - 1);
  });
});

describe('在环岛占着的格子上建造', () => {
  it.each(['two_lane', 'rail_track'] as const)('%s 不经过中心时，标出占地里的格子', (tool) => {
    const { controller } = createRoundabout();
    controller.selectTool(tool);
    controller.beginStroke(42, 35);
    controller.updateStroke(42, 39);
    controller.endStroke();
    expect(controller.getSnapshot(NOW).roundaboutBlockedTiles).toEqual([
      tileIndexOf(42, 38),
      tileIndexOf(42, 39),
    ]);
  });

  it('朝着中心直着修进来的路不标', () => {
    const { controller } = createRoundabout();
    controller.selectTool('two_lane');
    controller.beginStroke(45, 45);
    controller.updateStroke(40, 40);
    controller.endStroke();
    const snapshot = controller.getSnapshot(NOW);
    expect(snapshot.roadPreview?.valid).toBe(true);
    expect(snapshot.roundaboutBlockedTiles).toEqual([]);
  });

  it('刷公园时跳过占地里的格子', () => {
    const { controller } = createRoundabout();
    controller.selectTool('park');
    controller.beginStroke(41, 41);
    controller.updateStroke(44, 44);
    controller.endStroke();
    const { facilityBrushPreview } = controller.getSnapshot(NOW);
    expect(facilityBrushPreview?.excludedTiles).toEqual(rectTiles([41, 41], [42, 42]));
  });
});
