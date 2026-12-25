/**
 * 跨引擎确定性金标准测试套件（Node V8 / Chromium / WebKit 共用）。
 *
 * 在固定 256×256 合成地形上串联运行八方向画路、坡/切坡/桥/跨线桥、斜路交叉、隔 1 格路口合并、
 * 环岛默认与切换、自动匝道、双模板立交、换等级、清森林、压楼征收、10 秒撤销/取消/拆除、划区/重刷/征收、
 * 确定性长新楼、人口学历就业与本城市场、公共服务与水电、调度器完工与 CTSV 读档重建路网图，
 * 再加上 `golden-scenario-cases` 里的独立场景，逐项与总计输出纯 TS SHA-256 摘要，验证跨引擎逐位一致。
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
import { GOLDEN_SCENARIOS } from './golden-scenario-cases';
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
import type { ZoneBrushInput } from './zone-actions';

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

/** 按 `[x0, y0, x1, y1]` 排列的格子矩形，含两端。 */
type TileRect = readonly [number, number, number, number];

/** 按 `[编号, 类别, 子类型, x, y, 宽, 深, 等级]` 排列的设施；等级不写时是 1。 */
type FacilityRow = readonly [
  id: number,
  kind: SyncFacilityObject['kind'],
  subtype: string,
  x: number,
  y: number,
  width: number,
  depth: number,
  level?: number,
];

function hashJson(value: unknown): string {
  return sha256Hex(encodeUtf8(JSON.stringify(value)));
}

function fillSurface(surface: Uint8Array, [x0, y0, x1, y1]: TileRect, value: number): void {
  for (let y = y0; y <= y1; y++) {
    surface.fill(value, tileIndexOf(x0, y), tileIndexOf(x1, y) + 1);
  }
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
    heights.fill(2, vy * stride + 41, vy * stride + 56);
  }

  // 鞍形格 (80, 20)：nw=2, ne=1, se=2, sw=1
  heights[20 * stride + 80] = 2;
  heights[21 * stride + 81] = 2;

  // 5 格宽通航河，两岸平地等高（高度 1）
  fillSurface(surface, [60, 0, 64, size - 1], TERRAIN_SURFACE.RIVER);
  fillSurface(surface, [90, 20, 98, 28], TERRAIN_SURFACE.LAKE);
  fillSurface(surface, [12, 10, 18, 15], TERRAIN_SURFACE.FOREST);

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

function linePts(x0: number, y0: number, x1: number, y1: number) {
  return [
    { x: x0, y: y0 },
    { x: x1, y: y1 },
  ];
}

function runCase1EightDirSlopeBridgeForest(
  state: CitySimState,
  terrain: SimTerrainView,
): GoldenCaseResult {
  const forestRoad = planLine(state, terrain, 'two_lane', linePts(10, 12, 20, 12));
  const c1 = commitRoadPlan(state, terrain, forestRoad, 1_000);
  const slopeRoad = planLine(state, terrain, 'two_lane', linePts(38, 18, 44, 18));
  const c2 = commitRoadPlan(state, terrain, slopeRoad, 2_000);
  const cutSlopeDiag = planLine(state, terrain, 'two_lane', linePts(39, 14, 42, 17));
  const c3 = commitRoadPlan(state, terrain, cutSlopeDiag, 3_000);
  const bridgeRoad = planLine(state, terrain, 'two_lane', linePts(58, 40, 66, 40));
  const c4 = commitRoadPlan(state, terrain, bridgeRoad, 4_000);

  const badSaddle = planLine(state, terrain, 'two_lane', linePts(79, 20, 82, 20));
  const badLake = planLine(state, terrain, 'two_lane', linePts(89, 24, 99, 24));
  const badSlopeTurn = planLine(state, terrain, 'two_lane', [
    ...linePts(38, 22, 40, 22),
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
  const buildFourLane = (points: ReturnType<typeof linePts>, nowMs: number) => {
    const plan = planLine(state, terrain, 'four_lane', points);
    commitRoadPlan(state, terrain, plan, nowMs);
    return plan;
  };
  buildFourLane(linePts(10, 50, 26, 50), 10_000);
  buildFourLane(linePts(16, 45, 16, 55), 11_000);
  const cross2 = buildFourLane(linePts(18, 45, 18, 55), 12_000);
  buildFourLane(linePts(10, 60, 14, 64), 13_000);
  const diagB = buildFourLane(linePts(11, 64, 15, 60), 14_000);
  buildFourLane(linePts(36, 60, 44, 60), 15_000);
  buildFourLane(linePts(40, 56, 40, 64), 16_000);
  buildFourLane(linePts(44, 70, 52, 70), 17_000);
  buildFourLane(linePts(48, 66, 48, 74), 18_000);
  const fifthLeg = buildFourLane(linePts(48, 70, 52, 74), 19_000);

  scheduler.tick(state, 100_000);
  const kindAt = (x: number, y: number) => getIntersectionAtTile(state, tileIndexOf(x, y))?.kind;
  const mergedInter = getIntersectionAtTile(state, tileIndexOf(16, 50));
  const mergedInter2 = getIntersectionAtTile(state, tileIndexOf(18, 50));
  const toggle = (x: number, y: number) =>
    toggleIntersectionKind(state, terrain, tileIndexOf(x, y), 101_000);
  const cornerCrossToggle = toggle(12, 62);
  const crossToggle = toggle(40, 60);
  rebuildRoadGridAndGraph(state);

  return {
    name: 'case2_intersection_merge_and_toggle',
    hash: hashJson({
      cross2Intersections: cross2.intersections,
      cross2MergeMap: cross2.intersectionMergeMap,
      diagBIntersections: diagB.intersections,
      fifthLegIntersections: fifthLeg.intersections,
      mergedSameId: mergedInter?.id === mergedInter2?.id,
      mergedLegs: mergedInter?.legCount,
      cornerCrossToggle,
      crossToggle,
      kinds: [kindAt(12, 62), kindAt(40, 60), kindAt(48, 70)],
      money: state.money,
    }),
  };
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
  const segPts = linePts(10, 80, 15, 80);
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
  const exproPreview = planLine(state, terrain, 'two_lane', linePts(10, 88, 16, 88));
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
  const pUndo = planLine(state, terrain, 'four_lane', linePts(10, 100, 14, 100));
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

  const accessRoad = planLine(state, terrain, 'two_lane', linePts(10, 110, 14, 110));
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

function addFacilities(state: CitySimState, rows: readonly FacilityRow[]): void {
  for (const [id, kind, subtype, anchorX, anchorY, width, depth, level = 1] of rows) {
    upsertFacility(state, {
      id,
      kind,
      subtype,
      level,
      anchorX,
      anchorY,
      width,
      depth,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
  }
}

/** 放一条从 `(x0, y0)` 往东 `length` 格的现成道路。 */
function addStraightRoad(
  state: CitySimState,
  id: number,
  grade: 'two_lane' | 'four_lane' | 'highway',
  [x0, y0, length]: readonly [number, number, number],
): void {
  const start = tileIndexOf(x0, y0);
  addRoadSegment(state, {
    id,
    grade,
    elevated: false,
    tiles: Array.from({ length }, (_, i) => start + i),
    status: 'active',
  });
}

function zoneInput(
  zone: ZoneBrushInput['zone'],
  densityCap: ZoneBrushInput['densityCap'],
  [x0, y0, x1, y1]: TileRect,
): ZoneBrushInput {
  return { zone, densityCap, rect: { x0, y0, x1, y1 } };
}

function runCase7ZoneBrushRezoneExpropriateUndo(terrain: SimTerrainView): GoldenCaseResult {
  const s = createCitySimState({ level: 6, money: 50_000_000, nextObjectId: 1 });
  addStraightRoad(s, 1, 'two_lane', [10, 16, 12]);
  rebuildRoadGridAndGraph(s);

  const z1 = applyZoneBrush(s, terrain, zoneInput('residential', 'low', [12, 13, 17, 15]), 10_000);
  const z2 = applyZoneBrush(
    s,
    terrain,
    zoneInput('residential', 'medium', [12, 14, 15, 15]),
    12_000,
  );
  const z3 = applyZoneBrush(s, terrain, zoneInput('residential', 'low', [12, 14, 13, 15]), 14_000);
  upsertBuilding(s, makeTestBuilding(900, 14, 14, 16));
  const rezone = applyZoneBrush(
    s,
    terrain,
    zoneInput('commercial', 'low', [14, 14, 15, 15]),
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
  addStraightRoad(s, 1, 'four_lane', [10, 16, 16]);
  addFacilities(s, [
    [2, 'utility_plant', 'waterPlant', 10, 17, 2, 2, 2],
    [3, 'utility_plant', 'thermalPowerPlant', 13, 17, 2, 2, 2],
  ]);
  rebuildRoadGridAndGraph(s);
  applyZoneBrush(s, terrain, zoneInput('residential', 'medium', [11, 13, 18, 15]), 1_000);
  applyZoneBrush(s, terrain, zoneInput('industrial', 'low', [19, 12, 24, 15]), 1_000);
  recomputeUtilities(s);
  recomputeEnvironmentField(s, terrain);
  computeDemandBars(s, terrain, 4);
  s.demandBars[2] = 6_000;
  return s;
}

function runCase8DeterministicGrowthSameSeed(terrain: SimTerrainView): GoldenCaseResult {
  const grow = () => {
    const state = buildGrowthTestCity(terrain);
    const growth = stepBuildingGrowth(state, {
      terrain,
      cityLevel: 4,
      climate: 'temperate',
      simNowMs: 60_000,
      citySeed: 20260401,
    });
    const buildings = Array.from(state.buildings.values()).sort((a, b) => a.id - b.id);
    return { state, growth, buildings };
  };
  const a = grow();
  const b = grow();

  return {
    name: 'case8_deterministic_growth_same_seed',
    hash: hashJson({
      sameIds: a.growth.createdBuildingIds.join(',') === b.growth.createdBuildingIds.join(','),
      sameBuildings: JSON.stringify(a.buildings) === JSON.stringify(b.buildings),
      clearedForestA: a.state.clearedForestTiles,
      clearedForestB: b.state.clearedForestTiles,
      buildings: a.buildings.map((building) => [
        building.id,
        building.type,
        building.category,
        building.anchorX,
        building.anchorY,
        building.width,
        building.depth,
        building.variant,
        building.styleSeed,
      ]),
    }),
  };
}

function setupPopEduMarketCity(terrain: SimTerrainView): CitySimState {
  const s = createCitySimState({ level: 6, money: 50_000_000, nextObjectId: 1 });
  addStraightRoad(s, 1, 'four_lane', [10, 120, 24]);
  addFacilities(s, [
    [2, 'utility_plant', 'waterPlant', 10, 121, 2, 2, 2],
    [3, 'utility_plant', 'solarPowerPlant', 13, 121, 3, 3, 2],
    [4, 'public_service', 'elementarySchool', 17, 121, 3, 2],
    [5, 'public_service', 'middleSchool', 21, 121, 3, 3],
    [6, 'reward_building', 'university', 25, 121, 4, 4],
  ]);
  rebuildRoadGridAndGraph(s);

  applyZoneBrush(s, terrain, zoneInput('residential', 'medium', [10, 117, 17, 119]), 1_000);
  applyZoneBrush(s, terrain, zoneInput('commercial', 'low', [18, 117, 23, 119]), 1_000);
  applyZoneBrush(s, terrain, zoneInput('industrial', 'low', [24, 116, 31, 119]), 1_000);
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

function setupCase10RoadsAndFacilities(s: CitySimState): void {
  addStraightRoad(s, 1, 'four_lane', [10, 150, 71]);
  addStraightRoad(s, 2, 'two_lane', [10, 185, 26]);
  addStraightRoad(s, 3, 'highway', [10, 205, 21]);
  addFacilities(s, [
    [10, 'utility_plant', 'waterPlant', 10, 151, 3, 3, 2],
    [11, 'utility_plant', 'thermalPowerPlant', 14, 151, 3, 3, 2],
    [12, 'utility_plant', 'gasPlant', 18, 151, 2, 2],
    [13, 'waste_site', 'waste_site', 22, 151, 2, 1],
    [14, 'park', 'park', 26, 151, 2, 2],
    [15, 'public_service', 'policeStation', 30, 151, 2, 2],
    [16, 'public_service', 'elementarySchool', 34, 151, 3, 2],
    [17, 'public_service', 'middleSchool', 56, 151, 3, 3],
    [18, 'public_service', 'fireStation', 180, 180, 2, 2],
    [19, 'utility_plant', 'waterPlant', 10, 186, 2, 2],
    [20, 'utility_plant', 'thermalPowerPlant', 14, 186, 2, 2],
  ]);
  rebuildRoadGridAndGraph(s);
}

function setupCase10Buildings(s: CitySimState): void {
  const addHighRise = (id: number, x: number, y: number, residents: number): void => {
    const base = makeTestBuilding(id, x, y, residents);
    upsertBuilding(s, { ...base, width: 5, depth: 4, density: 'high' });
  };
  // 5 栋高密住宅（5×4 high，单栋 80）恰好用满燃气 400
  [10, 16, 22, 28, 34].forEach((x, i) => {
    addHighRise(100 + i, x, 146, 60);
  });
  // 派出所中心的两倍坐标是 (62,304)，半径 28 格
  upsertBuilding(s, makeTestBuilding(105, 58, 151, 40)); // 正好在派出所圈上，小学、中学圈内
  upsertBuilding(s, makeTestBuilding(106, 59, 151, 40)); // 派出所圈外，小学、中学圈内
  upsertBuilding(s, makeTestBuilding(107, 68, 151, 50)); // 只在中学圈内，不算有学上
  // 另一片路网上的住宅：近端有水电没有燃气，远端超过水电厂的供应量
  [10, 16, 22, 28].forEach((x, i) => {
    addHighRise(108 + i, x, 181, 30);
  });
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
  addFacilities(s, [
    [30, 'reward_building', 'eco_center', 40, 151, 2, 2],
    [31, 'reward_building', 'wetland_park', 44, 151, 6, 6],
    [32, 'reward_building', 'botanical_garden', 51, 151, 4, 4],
    [33, 'reward_building', 'central_park', 60, 151, 8, 8],
    [34, 'reward_building', 'museum', 70, 151, 3, 3],
    [35, 'reward_building', 'stadium', 74, 151, 4, 4],
    [36, 'reward_building', 'civic_service_center', 18, 186, 4, 4],
    [37, 'reward_building', 'sightseeing_tower', 24, 186, 3, 3],
  ]);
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
    ...GOLDEN_SCENARIOS.map(({ name, run }) => ({
      name,
      hash: hashJson(run(terrain, new SimScheduler({ nowMs: () => 0 }))),
    })),
  ];

  const overallHash = sha256Hex(encodeUtf8(cases.map((c) => `${c.name}:${c.hash}`).join('\n')));
  return { cases, overallHash };
}
