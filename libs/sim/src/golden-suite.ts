/**
 * 跨引擎确定性金标准测试套件（Node V8 / Chromium / WebKit 共用）。
 *
 * 在固定 256×256 合成地形上串联运行八方向画路、坡/切坡/桥/跨线桥、斜路交叉、隔 1 格路口合并、
 * 自动匝道、双模板立交、换等级、清森林、压楼征收、10 秒撤销/取消/拆除、调度器完工与 CTSV v2 读档重建路网图，
 * 逐项与总计输出纯 TS SHA-256 摘要，验证跨引擎逐位一致。
 */

import type { SyncBuilding } from '@city-link/protocol';
import { encodeUtf8 } from './binary-io';
import { sha256Hex } from './crypto';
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
  createCitySimState,
  getIntersectionAtTile,
  getRoadSegment,
  SIM_MAP_SIZE,
  upsertBuilding,
} from './sim-state';
import type { CitySimState, RoadGraph } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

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

/** 跨引擎锁定金标准总哈希（由 Node V8、Chromium、WebKit 共同严格断言）。 */
export const EXPECTED_SIM_GOLDEN_HASH =
  '0fecfba33994adb5599836f3375eb77414d0716b67da775b7a1ec86514c20405';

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
  ];

  const overallHash = sha256Hex(encodeUtf8(cases.map((c) => `${c.name}:${c.hash}`).join('\n')));
  return { cases, overallHash };
}
