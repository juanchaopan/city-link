/**
 * 跨引擎确定性金标准测试套件（Node V8 / Chromium / WebKit 共用）。
 *
 * 在固定 256×256 合成地形上串联运行八方向画路、坡/切坡/桥/跨线桥、斜路交叉、隔 1 格路口合并、
 * 自动匝道、双模板立交、换等级、清森林、压楼征收、10 秒撤销/取消/拆除、划区/重刷/征收、
 * 确定性长新楼、人口学历就业与本城市场、公共服务与水电、铁路与车站、调度器完工与 CTSV 读档重建路网图，
 * 逐项与总计输出纯 TS SHA-256 摘要，验证跨引擎逐位一致。
 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { encodeUtf8 } from './binary-io';
import { computeDemandBars, stepBuildingGrowth } from './building-growth';
import {
  getResidentialEnvIncomeStarCapForState,
  getUtilityPlantUsage,
  recomputeEnvironmentField,
  recomputeUtilities,
} from './city-utilities-env';
import { sha256Hex } from './crypto';
import { runGoldenRailScenario } from './golden-rail-case';
import { runFullHourlyTick } from './hourly-pipeline';
import { computeCityPopulationSummary } from './population-sim';
import {
  advanceServiceGraceOnlineHour,
  computeCitySatisfactionBreakdown,
  getSatisfactionTier,
  recomputeResidentialSatisfaction,
} from './satisfaction-sim';
import {
  computeCityMaintenanceBreakdown,
  computeRewardAttractionSummary,
  computeWasteStatus,
  getPublicServiceFacilityStats,
  getResidentialSchoolStatus,
  recomputeServiceCoverage,
} from './service-coverage';
import {
  cancelConstruction,
  commitDemolish,
  commitRoadPlan,
  toggleIntersectionKind,
  undoLastAction,
} from './road-actions';
import { previewDemolish, previewRoadPlan } from './road-planner';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { SimScheduler } from './scheduler';
import {
  addRoadSegment,
  createCitySimState,
  getIntersectionAtTile,
  getRoadSegment,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import type { CitySimState, RoadGraph } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { applyZoneBrush, undoZoneAction } from './zone-actions';

/** 单条金标准用例的哈希摘要。 */
export interface GoldenCaseResult {
  readonly name: string;
  readonly hash: string;
}

/** 金标准测试套件完整执行输出。 */
export interface SimGoldenSuiteResult {
  readonly cases: readonly GoldenCaseResult[];
  readonly overallHash: string;
}

function hashJson(value: unknown): string {
  return sha256Hex(encodeUtf8(JSON.stringify(value)));
}

function setVertexHeight(
  heights: Uint8Array,
  stride: number,
  vx: number,
  vy: number,
  h: number,
): void {
  heights[vy * stride + vx] = h;
}

/** 构造固定确定性 256×256 金标准地形（含平地、直坡、角坡、鞍形、5 格河、湖泊与森林）。 */
export function createGoldenTestTerrain(): SimTerrainView {
  const size = SIM_MAP_SIZE;
  const stride = size + 1;
  const heights = new Uint8Array(stride * stride);
  const surface = new Uint8Array(size * size);
  heights.fill(1);
  surface.fill(TERRAIN_SURFACE.LAND);

  // 高台（x=41..55, y=11..30 顶角高度 2）：x=40/55 与 y=10/30 为直坡，四角为角坡
  for (let vy = 11; vy <= 30; vy++) {
    for (let vx = 41; vx <= 55; vx++) {
      setVertexHeight(heights, stride, vx, vy, 2);
    }
  }

  // 鞍形格 (80, 20)：nw=2, ne=1, se=2, sw=1
  setVertexHeight(heights, stride, 80, 20, 2);
  setVertexHeight(heights, stride, 81, 20, 1);
  setVertexHeight(heights, stride, 81, 21, 2);
  setVertexHeight(heights, stride, 80, 21, 1);

  // 5 格宽通航河（x=60..64, y=0..255），两岸平地等高（高度 1）
  for (let y = 0; y < size; y++) {
    for (let x = 60; x <= 64; x++) {
      surface[tileIndexOf(x, y, size)] = TERRAIN_SURFACE.RIVER;
    }
  }

  // 湖泊（x=90..98, y=20..28）
  for (let y = 20; y <= 28; y++) {
    for (let x = 90; x <= 98; x++) {
      surface[tileIndexOf(x, y, size)] = TERRAIN_SURFACE.LAKE;
    }
  }

  // 森林（x=12..18, y=10..15）
  for (let y = 10; y <= 15; y++) {
    for (let x = 12; x <= 18; x++) {
      surface[tileIndexOf(x, y, size)] = TERRAIN_SURFACE.FOREST;
    }
  }

  return { size, heights, surface };
}

function makeTestBuilding(
  id: number,
  anchorX: number,
  anchorY: number,
  residents: number,
): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'res_low',
    variant: 1,
    styleSeed: id * 17,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [residents, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function snapshotRoadGraph(graph: RoadGraph): Record<string, unknown> {
  return {
    nodeCount: graph.nodeCount,
    componentCount: graph.componentCount,
    edgeCount: graph.edgeCount,
    nodeTile: Array.from(graph.nodeTile),
    nodeKind: Array.from(graph.nodeKind),
    nodeLayer: Array.from(graph.nodeLayer),
    nodeComponent: Array.from(graph.nodeComponent),
    edgeFrom: Array.from(graph.edgeFrom),
    edgeTo: Array.from(graph.edgeTo),
    edgeSegmentId: Array.from(graph.edgeSegmentId),
    edgeLength: Array.from(graph.edgeLength),
    edgeGrade: Array.from(graph.edgeGrade),
    edgeBaseTravelTime: Array.from(graph.edgeBaseTravelTime),
    adjOffset: Array.from(graph.adjOffset),
    adjNeighborNode: Array.from(graph.adjNeighborNode),
  };
}

function planLine(
  state: CitySimState,
  terrain: SimTerrainView,
  grade: 'two_lane' | 'four_lane' | 'highway',
  pts: readonly { x: number; y: number }[],
  opts: { elevated?: boolean; interchangeTemplate?: 'trumpet' | 'cloverleaf' } = {},
) {
  return previewRoadPlan(state, terrain, { grade, waypoints: pts, ...opts });
}

function runCase1EightDirSlopeBridgeForest(
  state: CitySimState,
  terrain: SimTerrainView,
): GoldenCaseResult {
  const forestRoad = planLine(state, terrain, 'two_lane', [
    { x: 10, y: 12 },
    { x: 20, y: 12 },
  ]);
  const c1 = commitRoadPlan(state, terrain, forestRoad, 1_000);
  const slopeRoad = planLine(state, terrain, 'two_lane', [
    { x: 38, y: 18 },
    { x: 44, y: 18 },
  ]);
  const c2 = commitRoadPlan(state, terrain, slopeRoad, 2_000);
  const cutSlopeDiag = planLine(state, terrain, 'two_lane', [
    { x: 39, y: 14 },
    { x: 42, y: 17 },
  ]);
  const c3 = commitRoadPlan(state, terrain, cutSlopeDiag, 3_000);
  const bridgeRoad = planLine(state, terrain, 'two_lane', [
    { x: 58, y: 40 },
    { x: 66, y: 40 },
  ]);
  const c4 = commitRoadPlan(state, terrain, bridgeRoad, 4_000);

  const badSaddle = planLine(state, terrain, 'two_lane', [
    { x: 79, y: 20 },
    { x: 82, y: 20 },
  ]);
  const badLake = planLine(state, terrain, 'two_lane', [
    { x: 89, y: 24 },
    { x: 99, y: 24 },
  ]);
  const badSlopeTurn = planLine(state, terrain, 'two_lane', [
    { x: 38, y: 22 },
    { x: 40, y: 22 },
    { x: 40, y: 25 },
  ]);

  return {
    name: 'case1_eight_dir_slope_bridge_forest',
    hash: hashJson({
      forestCost: forestRoad.totalCost,
      clearedForest: forestRoad.clearedForestTiles.length,
      slopeCost: slopeRoad.totalCost,
      cutSlopeFlags: cutSlopeDiag.tiles.map((t) => t.cutSlope),
      bridgeCost: bridgeRoad.totalCost,
      bridgeSpans: bridgeRoad.bridgeSpans,
      commitsOk: [c1.ok, c2.ok, c3.ok, c4.ok],
      badErrors: [badSaddle.errorCodes, badLake.errorCodes, badSlopeTurn.errorCodes],
      money: state.money,
    }),
  };
}

function runCase2IntersectionsMergeAndToggle(
  state: CitySimState,
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): GoldenCaseResult {
  const mainEw = planLine(state, terrain, 'four_lane', [
    { x: 10, y: 50 },
    { x: 26, y: 50 },
  ]);
  commitRoadPlan(state, terrain, mainEw, 10_000);
  const cross1 = planLine(state, terrain, 'four_lane', [
    { x: 16, y: 45 },
    { x: 16, y: 55 },
  ]);
  commitRoadPlan(state, terrain, cross1, 11_000);
  const cross2 = planLine(state, terrain, 'four_lane', [
    { x: 18, y: 45 },
    { x: 18, y: 55 },
  ]);
  commitRoadPlan(state, terrain, cross2, 12_000);
  const diagA = planLine(state, terrain, 'four_lane', [
    { x: 10, y: 60 },
    { x: 14, y: 64 },
  ]);
  commitRoadPlan(state, terrain, diagA, 13_000);
  const diagB = planLine(state, terrain, 'four_lane', [
    { x: 11, y: 64 },
    { x: 15, y: 60 },
  ]);
  commitRoadPlan(state, terrain, diagB, 14_000);

  scheduler.tick(state, 100_000);
  const mergedInter = getIntersectionAtTile(state, tileIndexOf(16, 50));
  const mergedInter2 = getIntersectionAtTile(state, tileIndexOf(18, 50));
  const toggleRes = toggleIntersectionKind(state, tileIndexOf(12, 62), 101_000);
  rebuildRoadGridAndGraph(state);

  return {
    name: 'case2_intersection_merge_and_toggle',
    hash: hashJson({
      cross2Intersections: cross2.intersections,
      cross2MergeMap: cross2.intersectionMergeMap,
      diagBIntersections: diagB.intersections,
      mergedSameId: mergedInter?.id === mergedInter2?.id,
      mergedLegs: mergedInter?.legCount,
      toggleOk: toggleRes.ok,
      toggledKind: toggleRes.ok ? toggleRes.nextKind : null,
      money: state.money,
    }),
  };
}

function linePts(x0: number, y0: number, x1: number, y1: number) {
  return [
    { x: x0, y: y0 },
    { x: x1, y: y1 },
  ];
}

function runCase3HighwaysOverpassRampInterchange(
  state: CitySimState,
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): GoldenCaseResult {
  const groundHw = planLine(state, terrain, 'highway', linePts(24, 44, 24, 66), {
    elevated: false,
  });
  commitRoadPlan(state, terrain, groundHw, 110_000);

  const elevHw = planLine(state, terrain, 'highway', linePts(12, 46, 12, 54), {
    elevated: true,
  });
  commitRoadPlan(state, terrain, elevHw, 111_000);

  const rampRoad = planLine(state, terrain, 'two_lane', linePts(28, 58, 25, 58));
  commitRoadPlan(state, terrain, rampRoad, 112_000);

  const crossPts = linePts(18, 62, 30, 62);
  const icTrumpet = planLine(state, terrain, 'highway', crossPts, {
    elevated: false,
    interchangeTemplate: 'trumpet',
  });
  const icClover = planLine(state, terrain, 'highway', crossPts, {
    elevated: false,
    interchangeTemplate: 'cloverleaf',
  });
  commitRoadPlan(state, terrain, icClover, 113_000);
  scheduler.tick(state, 2_500_000);

  return {
    name: 'case3_highways_overpass_ramp_interchange',
    hash: hashJson({
      overpassTiles: groundHw.tiles
        .filter((t) => t.isOverpass)
        .map((t) => [t.tileIndex, t.unitCost]),
      elevatedOverTiles: elevHw.tiles
        .filter((t) => t.isElevatedOver)
        .map((t) => [t.tileIndex, t.unitCost]),
      ramps: rampRoad.ramps,
      trumpetDims: icTrumpet.interchanges.map((x) => [x.template, x.width, x.depth, x.buildCost]),
      cloverDims: icClover.interchanges.map((x) => [x.template, x.width, x.depth, x.buildCost]),
      money: state.money,
    }),
  };
}

function runCase4UpgradeDowngradeExpropriate(
  state: CitySimState,
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): GoldenCaseResult {
  const segPts = [
    { x: 10, y: 80 },
    { x: 15, y: 80 },
  ];
  const baseCommit = commitRoadPlan(
    state,
    terrain,
    planLine(state, terrain, 'two_lane', segPts),
    2_600_000,
  );
  scheduler.tick(state, 2_610_000);
  const segId = baseCommit.ok ? (baseCommit.createdRoadIds[0] ?? 0) : 0;

  const upPreview = planLine(state, terrain, 'four_lane', segPts);
  commitRoadPlan(state, terrain, upPreview, 2_620_000);
  scheduler.tick(state, 2_660_000);
  const upgradedGrade = getRoadSegment(state, segId)?.grade;

  const downPreview = planLine(state, terrain, 'two_lane', segPts);
  commitRoadPlan(state, terrain, downPreview, 2_670_000);
  scheduler.tick(state, 2_680_000);
  const downgradedGrade = getRoadSegment(state, segId)?.grade;

  upsertBuilding(state, makeTestBuilding(500, 12, 88, 24));
  const exproPreview = planLine(state, terrain, 'two_lane', [
    { x: 10, y: 88 },
    { x: 16, y: 88 },
  ]);
  commitRoadPlan(state, terrain, exproPreview, 2_700_000);
  const vacatingStatus = state.buildings.get(500)?.status;
  scheduler.tick(state, 2_830_000);

  return {
    name: 'case4_upgrade_downgrade_expropriate',
    hash: hashJson({
      upCost: upPreview.totalCost,
      upSec: upPreview.effectiveDurationSec,
      upgradedGrade,
      downCost: downPreview.totalCost,
      downSec: downPreview.effectiveDurationSec,
      downgradedGrade,
      exproPop: exproPreview.expropriatedPopulation,
      exproSec: exproPreview.effectiveDurationSec,
      vacatingStatus,
      buildingRemovedAfter120s: !state.buildings.has(500),
      money: state.money,
    }),
  };
}

function runUndoAndCancelSubcase(
  state: CitySimState,
  terrain: SimTerrainView,
): { undo99s: boolean | undefined; undo101s: string | null; cancelRefund: number | null } {
  const pUndo = planLine(state, terrain, 'four_lane', [
    { x: 10, y: 100 },
    { x: 14, y: 100 },
  ]);
  const cUndo = commitRoadPlan(state, terrain, pUndo, 3_000_000);
  const uOk = cUndo.ok ? undoLastAction(state, cUndo.undoRecord, 3_009_900) : null;

  const cCancel = commitRoadPlan(state, terrain, pUndo, 3_020_000);
  if (!cCancel.ok) {
    return { undo99s: uOk?.ok, undo101s: null, cancelRefund: null };
  }
  const uExpired = undoLastAction(state, cCancel.undoRecord, 3_030_100);
  const cancelRes = cancelConstruction(state, cCancel.createdConstructionIds[0] ?? 0, 3_035_000);
  return {
    undo99s: uOk?.ok,
    undo101s: !uExpired.ok ? uExpired.errorCode : null,
    cancelRefund: cancelRes.ok ? cancelRes.refunded : null,
  };
}

function runCase5UndoCancelDemolish(
  state: CitySimState,
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): GoldenCaseResult {
  const uc = runUndoAndCancelSubcase(state, terrain);

  const accessRoad = planLine(state, terrain, 'two_lane', [
    { x: 10, y: 110 },
    { x: 14, y: 110 },
  ]);
  const cAccess = commitRoadPlan(state, terrain, accessRoad, 3_100_000);
  scheduler.tick(state, 3_110_000);
  const accessRoadId = cAccess.ok ? (cAccess.createdRoadIds[0] ?? 0) : 0;
  upsertBuilding(state, makeTestBuilding(501, 11, 111, 16));

  const demoPreview = previewDemolish(state, { roadSegmentIds: [accessRoadId] });
  const cDemo1 = commitDemolish(state, demoPreview, 3_120_000);
  const demoUndoOk = cDemo1.ok ? undoLastAction(state, cDemo1.undoRecord, 3_129_900) : null;

  commitDemolish(state, demoPreview, 3_140_000);
  scheduler.tick(state, 3_150_100);
  const afterFinalStatus = state.buildings.get(501)?.status;
  scheduler.tick(state, 3_271_000);

  return {
    name: 'case5_undo_cancel_demolish',
    hash: hashJson({
      ...uc,
      disconnectedIds: demoPreview.disconnectedBuildingIds,
      disconnectedPop: demoPreview.disconnectedPopulation,
      demoUndoOk: demoUndoOk?.ok,
      afterFinalStatus,
      removedAfterVacate: !state.buildings.has(501),
      money: state.money,
    }),
  };
}

function runCase6SchedulerAndSaveRoundtrip(
  state: CitySimState,
  scheduler: SimScheduler,
): GoldenCaseResult {
  scheduler.tick(state, 4_000_000, 120);
  const save = exportCitySave(state);
  const encoded = encodeCitySave(save);
  const decoded = decodeCitySave(encoded.bytes);
  const reloaded = loadCitySaveIntoState(decoded);

  return {
    name: 'case6_scheduler_save_v2_roundtrip',
    hash: hashJson({
      saveHash: encoded.saveHash,
      byteLength: encoded.bytes.byteLength,
      origGraph: snapshotRoadGraph(state.roadGraph),
      reloadedGraph: snapshotRoadGraph(reloaded.roadGraph),
    }),
  };
}

function makeGoldenFacility(
  id: number,
  kind: SyncFacilityObject['kind'],
  subtype: string,
  pos: { x: number; y: number; w: number; d: number },
  level = 1,
): SyncFacilityObject {
  return {
    id,
    kind,
    subtype,
    level,
    anchorX: pos.x,
    anchorY: pos.y,
    width: pos.w,
    depth: pos.d,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

function makeStraightRoadTiles(x0: number, y0: number, len: number): number[] {
  const tiles: number[] = [];
  for (let i = 0; i < len; i++) {
    tiles.push(tileIndexOf(x0 + i, y0));
  }
  return tiles;
}

function runCase7ZoneBrushRezoneExpropriateUndo(terrain: SimTerrainView): GoldenCaseResult {
  const s = createCitySimState({ level: 6, money: 50_000_000, nextObjectId: 1 });
  addRoadSegment(s, {
    id: 1,
    grade: 'two_lane',
    elevated: false,
    tiles: makeStraightRoadTiles(10, 16, 12),
    status: 'active',
  });
  rebuildRoadGridAndGraph(s);

  const z1 = applyZoneBrush(
    s,
    terrain,
    { zone: 'residential', densityCap: 'low', rect: { x0: 12, y0: 13, x1: 17, y1: 15 } },
    10_000,
  );
  const z2 = applyZoneBrush(
    s,
    terrain,
    { zone: 'residential', densityCap: 'medium', rect: { x0: 12, y0: 14, x1: 15, y1: 15 } },
    12_000,
  );
  const z3 = applyZoneBrush(
    s,
    terrain,
    { zone: 'residential', densityCap: 'low', rect: { x0: 12, y0: 14, x1: 13, y1: 15 } },
    14_000,
  );
  upsertBuilding(s, makeTestBuilding(900, 14, 14, 16));
  const rezone = applyZoneBrush(
    s,
    terrain,
    { zone: 'commercial', densityCap: 'low', rect: { x0: 14, y0: 14, x1: 15, y1: 15 } },
    20_000,
  );
  const statusAfterRezone = s.buildings.get(900)?.status;
  const undoRes = rezone.ok ? undoZoneAction(s, rezone.undoHandle, 25_000) : null;

  return {
    name: 'case7_zone_brush_rezone_expropriate_undo',
    hash: hashJson({
      z1Cost: z1.ok ? z1.preview.totalCost : -1,
      z1ForestPrepay: z1.ok ? z1.preview.forestPrepayTiles.length : -1,
      z2UpgradeCost: z2.ok ? z2.preview.zoneCost : -1,
      z3DowngradeNoRefund: z3.ok ? z3.preview.hasDowngradeNoRefund : false,
      rezoneExprop: rezone.ok ? rezone.preview.expropriatedBuildingIds : [],
      statusAfterRezone,
      undoOk: undoRes?.ok,
      restoredStatus: s.buildings.get(900)?.status,
      money: s.money,
    }),
  };
}

function buildGrowthTestCity(terrain: SimTerrainView): CitySimState {
  const s = createCitySimState({ level: 4, money: 50_000_000, nextObjectId: 1 });
  addRoadSegment(s, {
    id: 1,
    grade: 'four_lane',
    elevated: false,
    tiles: makeStraightRoadTiles(10, 16, 16),
    status: 'active',
  });
  upsertFacility(
    s,
    makeGoldenFacility(2, 'utility_plant', 'waterPlant', { x: 10, y: 17, w: 2, d: 2 }, 2),
  );
  upsertFacility(
    s,
    makeGoldenFacility(3, 'utility_plant', 'thermalPowerPlant', { x: 13, y: 17, w: 2, d: 2 }, 2),
  );
  rebuildRoadGridAndGraph(s);
  applyZoneBrush(
    s,
    terrain,
    { zone: 'residential', densityCap: 'medium', rect: { x0: 11, y0: 13, x1: 18, y1: 15 } },
    1_000,
  );
  applyZoneBrush(
    s,
    terrain,
    { zone: 'industrial', densityCap: 'low', rect: { x0: 19, y0: 12, x1: 24, y1: 15 } },
    1_000,
  );
  recomputeUtilities(s);
  recomputeEnvironmentField(s, terrain);
  computeDemandBars(s, terrain, 4);
  s.demandBars[2] = 6_000;
  return s;
}

function runCase8DeterministicGrowthSameSeed(terrain: SimTerrainView): GoldenCaseResult {
  const sA = buildGrowthTestCity(terrain);
  const sB = buildGrowthTestCity(terrain);
  const gA = stepBuildingGrowth(sA, {
    terrain,
    cityLevel: 4,
    climate: 'temperate',
    simNowMs: 60_000,
    citySeed: 20260401,
  });
  const gB = stepBuildingGrowth(sB, {
    terrain,
    cityLevel: 4,
    climate: 'temperate',
    simNowMs: 60_000,
    citySeed: 20260401,
  });
  const listA = Array.from(sA.buildings.values()).sort((a, b) => a.id - b.id);
  const listB = Array.from(sB.buildings.values()).sort((a, b) => a.id - b.id);

  return {
    name: 'case8_deterministic_growth_same_seed',
    hash: hashJson({
      sameIds: gA.createdBuildingIds.join(',') === gB.createdBuildingIds.join(','),
      sameBuildings: JSON.stringify(listA) === JSON.stringify(listB),
      clearedForestA: sA.clearedForestTiles,
      clearedForestB: sB.clearedForestTiles,
      buildings: listA.map((b) => [
        b.id,
        b.type,
        b.category,
        b.anchorX,
        b.anchorY,
        b.width,
        b.depth,
        b.variant,
        b.styleSeed,
      ]),
    }),
  };
}

function setupPopEduMarketCity(terrain: SimTerrainView): CitySimState {
  const s = createCitySimState({ level: 6, money: 50_000_000, nextObjectId: 1 });
  addRoadSegment(s, {
    id: 1,
    grade: 'four_lane',
    elevated: false,
    tiles: makeStraightRoadTiles(10, 120, 24),
    status: 'active',
  });
  upsertFacility(
    s,
    makeGoldenFacility(2, 'utility_plant', 'waterPlant', { x: 10, y: 121, w: 2, d: 2 }, 2),
  );
  upsertFacility(
    s,
    makeGoldenFacility(3, 'utility_plant', 'solarPowerPlant', { x: 13, y: 121, w: 3, d: 3 }, 2),
  );
  upsertFacility(
    s,
    makeGoldenFacility(4, 'public_service', 'elementarySchool', { x: 17, y: 121, w: 3, d: 2 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(5, 'public_service', 'middleSchool', { x: 21, y: 121, w: 3, d: 3 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(6, 'reward_building', 'university', { x: 25, y: 121, w: 4, d: 4 }),
  );
  rebuildRoadGridAndGraph(s);

  applyZoneBrush(
    s,
    terrain,
    { zone: 'residential', densityCap: 'medium', rect: { x0: 10, y0: 117, x1: 17, y1: 119 } },
    1_000,
  );
  applyZoneBrush(
    s,
    terrain,
    { zone: 'commercial', densityCap: 'low', rect: { x0: 18, y0: 117, x1: 23, y1: 119 } },
    1_000,
  );
  applyZoneBrush(
    s,
    terrain,
    { zone: 'industrial', densityCap: 'low', rect: { x0: 24, y0: 116, x1: 31, y1: 119 } },
    1_000,
  );
  return s;
}

function runCase9PopulationEduJobsMarketV3Roundtrip(terrain: SimTerrainView): GoldenCaseResult {
  const s = setupPopEduMarketCity(terrain);
  const sched = new SimScheduler({ nowMs: () => 0 });
  const deps = { terrain, climate: 'temperate' as const, citySeed: 99123 };

  let lastMarketTax = 0;
  for (let h = 1; h <= 8; h++) {
    const simNowMs = h * 60_000;
    s.simTime = h * 60;
    sched.tick(s, simNowMs, 0);
    const tickRes = runFullHourlyTick(s, simNowMs, deps, h);
    lastMarketTax = tickRes.market.totalHourlyTax;
  }

  const popSummary = computeCityPopulationSummary(s, 6);
  const save = exportCitySave(s);
  const encoded = encodeCitySave(save);
  const decoded = decodeCitySave(encoded.bytes);
  const reloaded = loadCitySaveIntoState(decoded);

  return {
    name: 'case9_population_edu_jobs_market_v3_roundtrip',
    hash: hashJson({
      saveHash: encoded.saveHash,
      buildingCount: s.buildings.size,
      reloadedBuildingCount: reloaded.buildings.size,
      reloadedJobRows: reloaded.jobAssignments.length,
      reloadedRuntimeCount: reloaded.buildingRuntime.size,
      popSummary,
      demandBars: s.demandBars,
      lastMarketTax,
      exportSupply: s.localMarketSnapshot.exportSupply,
      unmetDemand: s.localMarketSnapshot.unmetDemand,
    }),
  };
}

function setupCase10Roads(s: CitySimState): void {
  addRoadSegment(s, {
    id: 1,
    grade: 'four_lane',
    elevated: false,
    tiles: makeStraightRoadTiles(10, 150, 71),
    status: 'active',
  });
  addRoadSegment(s, {
    id: 2,
    grade: 'two_lane',
    elevated: false,
    tiles: makeStraightRoadTiles(10, 185, 26),
    status: 'active',
  });
  addRoadSegment(s, {
    id: 3,
    grade: 'highway',
    elevated: false,
    tiles: makeStraightRoadTiles(10, 205, 21),
    status: 'active',
  });
}

function setupCase10RoadsAndFacilities(s: CitySimState): void {
  setupCase10Roads(s);
  upsertFacility(
    s,
    makeGoldenFacility(10, 'utility_plant', 'waterPlant', { x: 10, y: 151, w: 3, d: 3 }, 2),
  );
  upsertFacility(
    s,
    makeGoldenFacility(11, 'utility_plant', 'thermalPowerPlant', { x: 14, y: 151, w: 3, d: 3 }, 2),
  );
  upsertFacility(
    s,
    makeGoldenFacility(12, 'utility_plant', 'gasPlant', { x: 18, y: 151, w: 2, d: 2 }, 1),
  );
  upsertFacility(
    s,
    makeGoldenFacility(13, 'waste_site', 'waste_site', { x: 22, y: 151, w: 2, d: 1 }),
  );
  upsertFacility(s, makeGoldenFacility(14, 'park', 'park', { x: 26, y: 151, w: 2, d: 2 }));
  upsertFacility(
    s,
    makeGoldenFacility(15, 'public_service', 'policeStation', { x: 30, y: 151, w: 2, d: 2 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(16, 'public_service', 'elementarySchool', { x: 34, y: 151, w: 3, d: 2 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(17, 'public_service', 'middleSchool', { x: 56, y: 151, w: 3, d: 3 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(18, 'public_service', 'fireStation', { x: 180, y: 180, w: 2, d: 2 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(19, 'utility_plant', 'waterPlant', { x: 10, y: 186, w: 2, d: 2 }, 1),
  );
  upsertFacility(
    s,
    makeGoldenFacility(20, 'utility_plant', 'thermalPowerPlant', { x: 14, y: 186, w: 2, d: 2 }, 1),
  );
  rebuildRoadGridAndGraph(s);
}

function setupCase10Buildings(s: CitySimState): void {
  // 5 栋高密住宅（5×4 high -> 单栋 80，5 栋恰用满燃气 400）+ 远端住宅（断气）
  // 含派出所圆周精确边界住宅：派出所中心 2x=(62,304), 住宅 (58,151) 2×2 中心 2x=(118,304) -> dx=56 == 2*28（圈上！）
  upsertBuilding(s, { ...makeTestBuilding(100, 10, 146, 60), width: 5, depth: 4, density: 'high' });
  upsertBuilding(s, { ...makeTestBuilding(101, 16, 146, 60), width: 5, depth: 4, density: 'high' });
  upsertBuilding(s, { ...makeTestBuilding(102, 22, 146, 60), width: 5, depth: 4, density: 'high' });
  upsertBuilding(s, { ...makeTestBuilding(103, 28, 146, 60), width: 5, depth: 4, density: 'high' });
  upsertBuilding(s, { ...makeTestBuilding(104, 34, 146, 60), width: 5, depth: 4, density: 'high' });
  // 精确在派出所圆周上的住宅 (58,148)：中心 2x=(118,298)，与 (62,304) 距离平方 56^2+6^2>56^2；放 (58,151) 贴 y=150 路！
  upsertBuilding(s, makeTestBuilding(105, 58, 151, 40)); // 圈上(dx=56,dy=0)、在小学圈内(dx=47<=52)、在中学圈内 -> both
  upsertBuilding(s, makeTestBuilding(106, 59, 151, 40)); // 派出所圈外(dx=58>56)、小学圈内(dx=49<=52)、中学圈内 -> both
  upsertBuilding(s, makeTestBuilding(107, 68, 151, 50)); // 仅中学圈内不在小学圈内 -> none
  // 分片 B：远端住宅（超 300 断水电）与近端住宅（有水电无燃气）
  upsertBuilding(s, { ...makeTestBuilding(108, 10, 181, 30), width: 5, depth: 4, density: 'high' });
  upsertBuilding(s, { ...makeTestBuilding(109, 16, 181, 30), width: 5, depth: 4, density: 'high' });
  upsertBuilding(s, { ...makeTestBuilding(110, 22, 181, 30), width: 5, depth: 4, density: 'high' });
  upsertBuilding(s, { ...makeTestBuilding(111, 28, 181, 30), width: 5, depth: 4, density: 'high' });
}

function addCase10RewardsAndCheckEnv(
  s: CitySimState,
  terrain: SimTerrainView,
): Record<string, unknown> {
  const beforeEnv = {
    thermalPoll: s.envPollutionGrid[tileIndexOf(15, 152)],
    highwayNoise: s.envNoiseGrid[tileIndexOf(20, 205)],
    museumCapBefore: getResidentialEnvIncomeStarCapForState(s, 20),
  };
  upsertFacility(
    s,
    makeGoldenFacility(30, 'reward_building', 'eco_center', { x: 40, y: 151, w: 2, d: 2 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(31, 'reward_building', 'wetland_park', { x: 44, y: 151, w: 6, d: 6 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(32, 'reward_building', 'botanical_garden', { x: 51, y: 151, w: 4, d: 4 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(33, 'reward_building', 'central_park', { x: 60, y: 151, w: 8, d: 8 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(34, 'reward_building', 'museum', { x: 70, y: 151, w: 3, d: 3 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(35, 'reward_building', 'stadium', { x: 74, y: 151, w: 4, d: 4 }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(36, 'reward_building', 'civic_service_center', {
      x: 18,
      y: 186,
      w: 4,
      d: 4,
    }),
  );
  upsertFacility(
    s,
    makeGoldenFacility(37, 'reward_building', 'sightseeing_tower', { x: 24, y: 186, w: 3, d: 3 }),
  );
  recomputeEnvironmentField(s, terrain);
  return {
    ...beforeEnv,
    thermalPollAfterEco: s.envPollutionGrid[tileIndexOf(15, 152)],
    highwayNoiseAfterBotanical: s.envNoiseGrid[tileIndexOf(20, 205)],
    farEnvWithCentralPark: s.envScoreGrid[tileIndexOf(220, 220)],
    museumCapAfter: getResidentialEnvIncomeStarCapForState(s, 20),
    attraction: computeRewardAttractionSummary(s),
  };
}

function runCase10ServicesUtilitiesGraceEnvSatisfactionRewards(
  terrain: SimTerrainView,
): GoldenCaseResult {
  const s = createCitySimState({ level: 10, money: 50_000_000, nextObjectId: 1 });
  setupCase10RoadsAndFacilities(s);
  setupCase10Buildings(s);
  s.budgetByService.police = 'high';
  s.budgetByService.school = 'low';

  const util = recomputeUtilities(s);
  const cov = recomputeServiceCoverage(s);
  const waste = computeWasteStatus(s);
  recomputeEnvironmentField(s, terrain);

  // 等待期：离线 20h 跳过，在线推进 72h + 12h（50% 扣分）+ 12h（100% 扣分）
  for (let i = 0; i < 20; i++) advanceServiceGraceOnlineHour(s, true);
  const graceAfterOffline = s.serviceGrace.police.remainingOnlineHours;
  for (let i = 0; i < 84; i++) advanceServiceGraceOnlineHour(s, false);
  const satMidRamp = recomputeResidentialSatisfaction(s);
  for (let i = 0; i < 12; i++) advanceServiceGraceOnlineHour(s, false);
  const satFullRamp = recomputeResidentialSatisfaction(s);

  const envRewards = addCase10RewardsAndCheckEnv(s, terrain);
  const satAfterRewards = recomputeResidentialSatisfaction(s);
  const c4 = computeCitySatisfactionBreakdown(s);
  const maint = computeCityMaintenanceBreakdown(s);

  // CTSV 存档往返验证 budgetByService 与 serviceGrace
  const encoded = encodeCitySave(exportCitySave(s));
  const reloaded = loadCitySaveIntoState(decodeCitySave(encoded.bytes));

  return {
    name: 'case10_services_utilities_grace_env_satisfaction_rewards',
    hash: hashJson({
      gasUsed: util.gasUsedTotal,
      gassedCount: util.gassedBuildingCount,
      gasPlantUsage: getUtilityPlantUsage(s, 12),
      compBWatered108: s.waterMask[tileIndexOf(10, 181)],
      compBWatered111: s.waterMask[tileIndexOf(28, 181)],
      policeCovered105: getPublicServiceFacilityStats(s, 15)?.coveredPopulation,
      school105: getResidentialSchoolStatus(s.buildingServiceFlags.get(105) ?? 0),
      school106: getResidentialSchoolStatus(s.buildingServiceFlags.get(106) ?? 0),
      school107: getResidentialSchoolStatus(s.buildingServiceFlags.get(107) ?? 0),
      disconnectedServices: cov.disconnectedServiceIds,
      wasteShortfallBps: waste.shortfallBps,
      graceAfterOffline,
      satMidRamp,
      satFullRamp,
      satAfterRewards,
      tierBounds: [249, 250, 420, 580, 760].map((v) => getSatisfactionTier(v)),
      c4,
      envRewards,
      maintHourly: maint.totalHourlyMaintenance,
      civicDiscountBps: maint.civicDiscountBps,
      reloadedBudget: reloaded.budgetByService,
      reloadedGracePolice: reloaded.serviceGrace.police,
    }),
  };
}

function runCase11RailCrossingStationDemolish(terrain: SimTerrainView): GoldenCaseResult {
  const scheduler = new SimScheduler({ nowMs: () => 0 });
  return {
    name: 'case11_rail_crossing_station_demolish',
    hash: hashJson(runGoldenRailScenario(terrain, scheduler)),
  };
}

/**
 * 运行完整跨引擎确定性金标准测试套件并返回分项与总计 SHA-256 哈希。
 */
export function runSimGoldenSuite(): SimGoldenSuiteResult {
  const terrain = createGoldenTestTerrain();
  const state = createCitySimState({ level: 8, money: 50_000_000, nextObjectId: 1 });
  let fakeClock = 0;
  const scheduler = new SimScheduler({
    nowMs: () => {
      fakeClock += 0.1;
      return fakeClock;
    },
  });

  const cases: GoldenCaseResult[] = [
    runCase1EightDirSlopeBridgeForest(state, terrain),
    runCase2IntersectionsMergeAndToggle(state, terrain, scheduler),
    runCase3HighwaysOverpassRampInterchange(state, terrain, scheduler),
    runCase4UpgradeDowngradeExpropriate(state, terrain, scheduler),
    runCase5UndoCancelDemolish(state, terrain, scheduler),
    runCase6SchedulerAndSaveRoundtrip(state, scheduler),
    runCase7ZoneBrushRezoneExpropriateUndo(terrain),
    runCase8DeterministicGrowthSameSeed(terrain),
    runCase9PopulationEduJobsMarketV3Roundtrip(terrain),
    runCase10ServicesUtilitiesGraceEnvSatisfactionRewards(terrain),
    runCase11RailCrossingStationDemolish(terrain),
  ];

  const overallHash = sha256Hex(encodeUtf8(cases.map((c) => `${c.name}:${c.hash}`).join('\n')));
  return { cases, overallHash };
}
