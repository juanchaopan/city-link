/**
 * 道路建造/换等级与清森林的只读预览引擎。
 *
 * 严格纯函数，不修改 `CitySimState`；输出供客户端虚影与价格气泡渲染，也直接交给 `road-actions` 执行落盘。
 */

import type { RoadGrade } from '@city-link/protocol';
import type { IntersectionKind } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import type { TileRectInput } from './demolish-planner';
import { clampInt, mulDivCeil } from './fixed-math';
import { sumFullCost } from './line-billing';
import { splitPathIntoStrokes } from './path-strokes';
import {
  collectClearanceTargets,
  computeShortfall,
  resolvePlannedPathTiles,
  sumPopulationByIds,
} from './plan-helpers';
import type { LinearPathInput } from './plan-helpers';
import { findRailStationsOnTiles } from './rail-station-rules';
import {
  classifyRoadPath,
  computeRoadBaseDurationSec,
  computeRoadTileUnitCost,
  EMPTY_TILE_ROAD_INFO,
  getRoadUnlockLevel,
  isRoadGradeUnlocked,
  isSegmentCollinearWithPlanAtTile,
  resolveRoadTileTerrainKind,
  summarizeSegmentTileOverlap,
} from './road-geometry';
import type {
  BridgeSpanInfo,
  ClassifiedRoadTile,
  RoadOccupancyLookup,
  RoadPathErrorCode,
  TileExistingRoadInfo,
} from './road-geometry';
import { analyzePlannedIntersections } from './road-intersections';
import type {
  IntersectionErrorCode,
  PlannedIntersectionAnalysis,
  PlannedIntersectionItem,
} from './road-intersections';
import { rejectBlockedHighwayFacilities, resolveRoadRailContext } from './road-plan-rail';
import {
  collectHighwayContinuationMatches,
  detectAutoInterchanges,
  detectAutoRamps,
} from './road-templates';
import type {
  HighwayContinuationMatch,
  InterchangeTemplateKind,
  PlannedInterchangeItem,
  PlannedRampItem,
  RampTemplateKind,
  TemplateErrorCode,
} from './road-templates';
import { hasRoundaboutOnTiles } from './roundabout-footprint';
import { listPayableRoundaboutForest } from './roundabout-forest-plan';
import {
  getRoadSegment,
  getRoadSegmentTiles,
  isTileReservedByPendingUpgrade,
  OBJECT_STATUS_CODE,
  ROAD_GRADE_CODE,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { getRoadCostConfig } from './sync-costs';
import { hasForestAt, isSlopeTile, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

export { previewDemolish } from './demolish-planner';
export type {
  DemolishPreview,
  DemolishSelectionInput,
  RailSection,
  TileRectInput,
} from './demolish-planner';
export type { InterchangeTemplateKind, RampTemplateKind };

/** 道路规划预览错误码集合。 */
export type RoadPlanErrorCode =
  | RoadPathErrorCode
  | TemplateErrorCode
  | IntersectionErrorCode
  | 'LEVEL_LOCKED'
  | 'ROAD_BUSY'
  | 'NO_CHANGES'
  | 'RAIL_CROSSING_INVALID'
  | 'ROAD_ON_RAIL_STATION';

/** 单格道路在本次规划中的变更类型。 */
export type PlannedRoadTileAction = 'new' | 'upgrade' | 'downgrade' | 'unchanged';

/** 预览输出中的逐格虚影状态明细。 */
export interface PlannedRoadTile extends ClassifiedRoadTile {
  readonly action: PlannedRoadTileAction;
  /** 这一格要付的造价；路径重复经过已经计过价的格子时为 0。 */
  readonly tileCost: number;
  readonly needsForestClear: boolean;
  /** 要修的那一层原来就有路；高速从别的高速中间穿过时也算，造价仍要另付。 */
  readonly isLayerHeld: boolean;
  readonly existingSegmentId?: number;
  readonly existingMatchedSegmentIds?: readonly number[];
  readonly existingGrade?: RoadGrade;
  readonly existingElevated?: boolean;
}

/** 道路规划预览输入参数。 */
export interface RoadPlanInput extends LinearPathInput {
  readonly grade: RoadGrade;
  readonly elevated?: boolean;
  /** 用户在 D3 预览期免费覆写的新路口类型（tileIndex -> kind）。 */
  readonly intersectionOverrides?: Readonly<Record<number, IntersectionKind>>;
  /** 立交模板切换（默认 `trumpet`，可切 `cloverleaf`）。 */
  readonly interchangeTemplate?: InterchangeTemplateKind;
}

/** 道路建造/换等级完整不可变预览对象。 */
export interface RoadPlanPreview {
  readonly valid: boolean;
  readonly canAfford: boolean;
  readonly canConfirm: boolean;
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  readonly requiredLevel: number;
  readonly pathTiles: readonly number[];
  readonly tiles: readonly PlannedRoadTile[];
  readonly bridgeSpans: readonly BridgeSpanInfo[];
  readonly intersections: readonly PlannedIntersectionItem[];
  readonly intersectionMergeMap: Readonly<Record<number, number>>;
  readonly ramps: readonly PlannedRampItem[];
  readonly interchanges: readonly PlannedInterchangeItem[];
  /** 路面、匝道和立交压到的森林；新环岛占地里的只算进 `forestCost` 和工期。 */
  readonly clearedForestTiles: readonly number[];
  /** 路面、匝道、立交和新环岛占地上要搬走的楼，升序。 */
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedBuildingCount: number;
  readonly expropriatedPopulation: number;
  readonly isUpgradeOnly: boolean;
  readonly isDowngradeOnly: boolean;
  readonly roadCost: number;
  readonly forestCost: number;
  readonly rampCost: number;
  readonly interchangeCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly dailyMaintenanceDelta: number;
  readonly roadDurationSec: number;
  readonly forestDurationSec: number;
  readonly buildDurationSec: number;
  readonly effectiveDurationSec: number;
  readonly errorCodes: readonly RoadPlanErrorCode[];
}

/** 独立清森林刷子预览结果。 */
export interface ClearForestPreview {
  readonly valid: boolean;
  readonly canAfford: boolean;
  readonly canConfirm: boolean;
  readonly forestTiles: readonly number[];
  readonly tileCount: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly durationSec: number;
}

interface SameLayerExistingRoad {
  readonly segmentId: number;
  readonly matchedSegmentIds?: readonly number[];
  readonly grade: RoadGrade;
  readonly elevated: boolean;
}

function resolveSameLayerExisting(
  grade: RoadGrade,
  info: TileExistingRoadInfo,
  highwayMatch: HighwayContinuationMatch | undefined,
): SameLayerExistingRoad | undefined {
  if (grade === 'highway') {
    if (!highwayMatch) return undefined;
    return {
      segmentId: highwayMatch.segmentId,
      matchedSegmentIds: highwayMatch.matchedSegmentIds,
      grade: 'highway',
      elevated: highwayMatch.elevated,
    };
  }
  if (!info.hasGroundNormal || info.groundNormalSegmentId === undefined) return undefined;
  return {
    segmentId: info.groundNormalSegmentId,
    grade: info.groundNormalGrade ?? 'two_lane',
    elevated: false,
  };
}

/** 要修的路那一层原来有没有路。 */
function isLayerHeld(grade: RoadGrade, elevated: boolean, info: TileExistingRoadInfo): boolean {
  if (grade !== 'highway') return info.hasGroundNormal;
  return elevated ? info.hasElevatedHighway : info.hasGroundHighway;
}

/** 一格的规划内容和它带来的每日维护费变化。 */
interface EvaluatedRoadTile {
  readonly tile: PlannedRoadTile;
  readonly maintDelta: number;
}

function evaluateExistingLayerTile(ctx: {
  tile: Omit<PlannedRoadTile, 'action' | 'tileCost'>;
  sameLayer: SameLayerExistingRoad;
  terrain: SimTerrainView;
  targetGrade: RoadGrade;
  targetElevated: boolean;
  newMaint: number;
  config: BalanceConfig;
}): EvaluatedRoadTile {
  const { tile, sameLayer, terrain, targetGrade, targetElevated, config } = ctx;
  const baseKind = tile.isBridge
    ? 'bridge'
    : isSlopeTile(terrain, tile.x, tile.y)
      ? 'slope'
      : 'flat';
  const oldKind = resolveRoadTileTerrainKind(
    baseKind,
    sameLayer.grade,
    sameLayer.elevated,
    EMPTY_TILE_ROAD_INFO,
  );
  const oldCost = computeRoadTileUnitCost(sameLayer.grade, sameLayer.elevated, oldKind, config);
  const oldMaint = getRoadCostConfig(sameLayer.grade, sameLayer.elevated, config).dailyMaintenance;
  const isSame = sameLayer.grade === targetGrade && sameLayer.elevated === targetElevated;
  const action: PlannedRoadTileAction = isSame
    ? 'unchanged'
    : tile.unitCost > oldCost
      ? 'upgrade'
      : 'downgrade';
  return {
    tile: {
      ...tile,
      action,
      tileCost: isSame ? 0 : Math.max(0, tile.unitCost - oldCost),
      existingSegmentId: sameLayer.segmentId,
      ...(sameLayer.matchedSegmentIds !== undefined
        ? { existingMatchedSegmentIds: sameLayer.matchedSegmentIds }
        : {}),
      existingGrade: sameLayer.grade,
      existingElevated: sameLayer.elevated,
    },
    maintDelta: isSame ? 0 : ctx.newMaint - oldMaint,
  };
}

interface EvaluatedRoadTiles {
  readonly tiles: PlannedRoadTile[];
  readonly roadCost: number;
  readonly roadFullCost: number;
  readonly dailyMaintenanceDelta: number;
  readonly hasNew: boolean;
  readonly hasUpgrade: boolean;
  readonly hasDowngrade: boolean;
  readonly hasBusyRoad: boolean;
}

function isSegmentBusyForPlan(
  state: CitySimState,
  segId: number,
  sharedCount: number,
  ctx: { planLength: number; action: PlannedRoadTileAction },
): boolean {
  const seg = getRoadSegment(state, segId);
  if (!seg || seg.status === 'active') return false;
  return (
    ctx.action === 'upgrade' ||
    ctx.action === 'downgrade' ||
    sharedCount >= 2 ||
    ctx.planLength === 1 ||
    seg.tiles.length === 1
  );
}

interface EvalAccum {
  tiles: PlannedRoadTile[];
  sharedTilesBySeg: Map<number, Set<number>>;
  /** 已经算过造价的格子；新修和给旧路换等级是两笔钱，分开记。 */
  readonly billedTiles: { readonly build: Set<number>; readonly regrade: Set<number> };
  roadCost: number;
  dailyMaintenanceDelta: number;
  hasNew: boolean;
  hasUpgrade: boolean;
  hasDowngrade: boolean;
  hasBusyRoad: boolean;
}

function recordSharedTileForSeg(
  sharedTilesBySeg: Map<number, Set<number>>,
  segId: number,
  tileIndex: number,
): number {
  let tiles = sharedTilesBySeg.get(segId);
  if (!tiles) {
    tiles = new Set<number>();
    sharedTilesBySeg.set(segId, tiles);
  }
  tiles.add(tileIndex);
  return tiles.size;
}

interface PlannedTileEvalContext {
  readonly state: CitySimState;
  readonly planLength: number;
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  readonly newMaint: number;
  readonly existingRoads: RoadOccupancyLookup;
  readonly highwayContinuationMatches: readonly (HighwayContinuationMatch | undefined)[];
  readonly terrain: SimTerrainView;
  readonly clearedForestBits: Uint8Array;
  readonly config: BalanceConfig;
}

/** 规划碰到的旧路段里有没有正在施工、不能动的。 */
function touchesBusySegment(
  { state, planLength }: PlannedTileEvalContext,
  acc: EvalAccum,
  sameLayer: SameLayerExistingRoad,
  { tileIndex, action }: PlannedRoadTile,
): boolean {
  let isBusy = false;
  for (const segId of sameLayer.matchedSegmentIds ?? [sameLayer.segmentId]) {
    const sharedCount = recordSharedTileForSeg(acc.sharedTilesBySeg, segId, tileIndex);
    if (isSegmentBusyForPlan(state, segId, sharedCount, { planLength, action })) isBusy = true;
  }
  return isBusy;
}

function evaluatePlannedTile(
  tile: ClassifiedRoadTile,
  index: number,
  ctx: PlannedTileEvalContext,
  acc: EvalAccum,
): EvaluatedRoadTile {
  const { grade, elevated, newMaint, terrain, config } = ctx;
  const info = ctx.existingRoads(tile.tileIndex);
  const sameLayer = resolveSameLayerExisting(grade, info, ctx.highwayContinuationMatches[index]);
  const base = {
    ...tile,
    needsForestClear: hasForestAt(terrain, ctx.clearedForestBits, tile.tileIndex),
    isLayerHeld: isLayerHeld(grade, elevated, info),
  };
  const blockedByPendingUpgrade = isTileReservedByPendingUpgrade(ctx.state, tile.x, tile.y);
  if (blockedByPendingUpgrade) acc.hasBusyRoad = true;

  if (!sameLayer) {
    return {
      tile: {
        ...base,
        ...(blockedByPendingUpgrade ? { valid: false } : {}),
        action: 'new',
        tileCost: tile.unitCost,
      },
      maintDelta: newMaint,
    };
  }
  const evaluated = evaluateExistingLayerTile({
    tile: base,
    sameLayer,
    terrain,
    targetGrade: grade,
    targetElevated: elevated,
    newMaint,
    config,
  });
  if (touchesBusySegment(ctx, acc, sameLayer, evaluated.tile)) acc.hasBusyRoad = true;
  return evaluated;
}

/** 累计一格；走回头路的，和已经算过造价的格子，不再算造价和维护费。 */
function accumulatePlannedTile(
  { tile, maintDelta }: EvaluatedRoadTile,
  isRetraced: boolean,
  acc: EvalAccum,
): void {
  const { tileIndex, action, tileCost } = tile;
  const billed = action === 'new' ? acc.billedTiles.build : acc.billedTiles.regrade;
  if (action === 'unchanged') {
    acc.tiles.push(tile);
    return;
  }
  if (isRetraced || billed.has(tileIndex)) {
    acc.tiles.push({ ...tile, tileCost: 0 });
    return;
  }
  billed.add(tileIndex);
  if (action === 'new') acc.hasNew = true;
  else if (action === 'upgrade') acc.hasUpgrade = true;
  else acc.hasDowngrade = true;
  acc.roadCost += tileCost;
  acc.dailyMaintenanceDelta += maintDelta;
  acc.tiles.push(tile);
}

function collectNormalGradeChangeIndex(plannedTiles: readonly PlannedRoadTile[]): {
  planTiles: number[];
  planTileSet: Set<number>;
  gradeChangedTiles: Set<number>;
} {
  const planTiles: number[] = [];
  const planTileSet = new Set<number>();
  const gradeChangedTiles = new Set<number>();
  for (const t of plannedTiles) {
    planTiles.push(t.tileIndex);
    planTileSet.add(t.tileIndex);
    if (t.action === 'upgrade' || t.action === 'downgrade') {
      gradeChangedTiles.add(t.tileIndex);
    }
  }
  return { planTiles, planTileSet, gradeChangedTiles };
}

function isBusyNormalSegmentAffected(
  segTiles: Uint16Array,
  planTiles: readonly number[],
  planTileSet: ReadonlySet<number>,
  gradeChangedTiles: ReadonlySet<number>,
): boolean {
  const { sharedCount, firstShared, hasChange } = summarizeSegmentTileOverlap(
    segTiles,
    (tile) => planTileSet.has(tile),
    gradeChangedTiles,
  );
  if (!hasChange || sharedCount === 0) return false;
  if (sharedCount >= 2 || segTiles.length === 1 || planTiles.length === 1) return true;
  return isSegmentCollinearWithPlanAtTile(segTiles, planTiles, firstShared);
}

function hasBusyAffectedNormalSegment(
  state: CitySimState,
  plannedTiles: readonly PlannedRoadTile[],
): boolean {
  const { planTiles, planTileSet, gradeChangedTiles } = collectNormalGradeChangeIndex(plannedTiles);
  if (gradeChangedTiles.size === 0) return false;
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    if (
      roads.grade[slot] === ROAD_GRADE_CODE.HIGHWAY ||
      roads.status[slot] === OBJECT_STATUS_CODE.ACTIVE
    ) {
      continue;
    }
    const segTiles = getRoadSegmentTiles(state, slot);
    if (isBusyNormalSegmentAffected(segTiles, planTiles, planTileSet, gradeChangedTiles)) {
      return true;
    }
  }
  return false;
}

function evaluatePlannedRoadTiles(ctx: {
  state: CitySimState;
  classifiedTiles: readonly ClassifiedRoadTile[];
  grade: RoadGrade;
  elevated: boolean;
  existingRoads: RoadOccupancyLookup;
  highwayContinuationMatches: readonly (HighwayContinuationMatch | undefined)[];
  terrain: SimTerrainView;
  clearedForestBits: Uint8Array;
  config: BalanceConfig;
}): EvaluatedRoadTiles {
  const { classifiedTiles } = ctx;
  const newMaint = getRoadCostConfig(ctx.grade, ctx.elevated, ctx.config).dailyMaintenance;
  const acc: EvalAccum = {
    tiles: [],
    sharedTilesBySeg: new Map<number, Set<number>>(),
    billedTiles: { build: new Set<number>(), regrade: new Set<number>() },
    roadCost: 0,
    dailyMaintenanceDelta: 0,
    hasNew: false,
    hasUpgrade: false,
    hasDowngrade: false,
    hasBusyRoad: false,
  };
  const stepCtx = { ...ctx, planLength: classifiedTiles.length, newMaint };
  const strokes = splitPathIntoStrokes(classifiedTiles.map(({ tileIndex }) => tileIndex));
  classifiedTiles.forEach((tile, index) => {
    const isRetraced = !strokes.some(({ start, end }) => start <= index && index <= end);
    accumulatePlannedTile(evaluatePlannedTile(tile, index, stepCtx, acc), isRetraced, acc);
  });
  if (
    ctx.grade !== 'highway' &&
    !acc.hasBusyRoad &&
    (acc.hasUpgrade || acc.hasDowngrade) &&
    hasBusyAffectedNormalSegment(ctx.state, acc.tiles)
  ) {
    acc.hasBusyRoad = true;
  }
  return { ...acc, roadFullCost: sumFullCost(acc.tiles) };
}

function computeRoadDurationForPlan(
  grade: RoadGrade,
  elevated: boolean,
  tileCount: number,
  evalRes: EvaluatedRoadTiles,
  config: BalanceConfig,
): number {
  const baseSec = computeRoadBaseDurationSec(grade, elevated, tileCount, config);
  const isUpgradeOnly = !evalRes.hasNew && evalRes.hasUpgrade && !evalRes.hasDowngrade;
  if (isUpgradeOnly && evalRes.roadCost > 0 && evalRes.roadFullCost > 0) {
    return Math.max(1, mulDivCeil(baseSec, evalRes.roadCost, evalRes.roadFullCost));
  }
  return baseSec;
}

/** 规划路径里和高速有关的部分：续接哪条旧高速，附带哪些匝道和立交。 */
interface PlannedHighwayWork {
  readonly continuationMatches: readonly (HighwayContinuationMatch | undefined)[];
  readonly ramps: PlannedRampItem[];
  readonly interchanges: PlannedInterchangeItem[];
}

function planHighwayWork(
  state: CitySimState,
  terrain: SimTerrainView,
  { grade, interchangeTemplate }: RoadPlanInput,
  { elevated, pathTiles }: { readonly elevated: boolean; readonly pathTiles: readonly number[] },
  config: BalanceConfig,
): PlannedHighwayWork {
  const continuationMatches =
    grade === 'highway' ? collectHighwayContinuationMatches(state, pathTiles, elevated) : [];
  const facilities = rejectBlockedHighwayFacilities(state, {
    ramps: detectAutoRamps(state, terrain, grade, pathTiles, config),
    interchanges: detectAutoInterchanges(state, terrain, grade, pathTiles, {
      elevated,
      ...(interchangeTemplate !== undefined ? { template: interchangeTemplate } : {}),
      config,
      continuationMatches,
    }),
  });
  return { continuationMatches, ...facilities };
}

/** 普通路按新路网判断路口和环岛占地；高速和高架一律不能进环岛占地。 */
function planIntersections(
  state: CitySimState,
  terrain: SimTerrainView,
  { grade, intersectionOverrides = {} }: RoadPlanInput,
  pathTiles: readonly number[],
  ramps: readonly PlannedRampItem[],
): PlannedIntersectionAnalysis {
  if (grade !== 'highway' && pathTiles.length > 0) {
    return analyzePlannedIntersections(state, terrain, pathTiles, {
      kindOverrides: intersectionOverrides,
      plannedFacilities: ramps.filter(({ status }) => status === 'valid'),
    });
  }
  const isBlocked = hasRoundaboutOnTiles(state, pathTiles);
  return {
    valid: !isBlocked,
    intersections: [],
    mergeMap: {},
    errorCodes: isBlocked ? ['BLOCKED_BY_ROUNDABOUT'] : [],
  };
}

/**
 * 预览道路新建、原处换等级、自动清森林、自动匝道/立交、新路口与压楼征收，以及穿过铁轨的道口和跨线桥。
 */
export function previewRoadPlan(
  state: CitySimState,
  terrain: SimTerrainView,
  input: RoadPlanInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): RoadPlanPreview {
  const { grade } = input;
  const elevated = grade === 'highway' && Boolean(input.elevated);
  const pathTiles = resolvePlannedPathTiles(input, terrain.size);
  const { continuationMatches, ramps, interchanges } = planHighwayWork(
    state,
    terrain,
    input,
    { elevated, pathTiles },
    config,
  );
  const interAnalysis = planIntersections(state, terrain, input, pathTiles, ramps);
  const { crossingsValid, existingRoads } = resolveRoadRailContext(state, terrain, {
    grade,
    elevated,
    pathTiles,
    intersections: interAnalysis.intersections,
  });
  const classified = classifyRoadPath(
    { tiles: pathTiles, grade, elevated, terrain, existingRoads },
    config,
  );
  const evalRes = evaluatePlannedRoadTiles({
    state,
    classifiedTiles: classified.tiles,
    grade,
    elevated,
    existingRoads,
    highwayContinuationMatches: continuationMatches,
    terrain,
    clearedForestBits: state.clearedForestBits,
    config,
  });
  const plan = { state, terrain, input, elevated, pathTiles, config };
  return assembleRoadPlanPreview({
    ...plan,
    ramps,
    interchanges,
    classified,
    evalRes,
    interAnalysis,
    crossingsValid,
  });
}

function sumFacilityPreviewTotals(
  ramps: readonly PlannedRampItem[],
  interchanges: readonly PlannedInterchangeItem[],
): { rampCost: number; interchangeCost: number; maintDelta: number; maxDurationSec: number } {
  let rampCost = 0;
  let interchangeCost = 0;
  let maintDelta = 0;
  let maxDurationSec = 0;
  for (const r of ramps) {
    if (r.status !== 'valid') continue;
    rampCost += r.buildCost;
    maintDelta += r.dailyMaintenance;
    if (r.durationSec > maxDurationSec) maxDurationSec = r.durationSec;
  }
  for (const ic of interchanges) {
    if (ic.status !== 'valid') continue;
    interchangeCost += ic.buildCost;
    maintDelta += ic.dailyMaintenance;
    if (ic.durationSec > maxDurationSec) maxDurationSec = ic.durationSec;
  }
  return { rampCost, interchangeCost, maintDelta, maxDurationSec };
}

function computePreviewFinanceAndTiming(ctx: {
  money: number;
  grade: RoadGrade;
  elevated: boolean;
  tileCount: number;
  evalRes: EvaluatedRoadTiles;
  forestTileCount: number;
  hasExpropriation: boolean;
  facTotals: ReturnType<typeof sumFacilityPreviewTotals>;
  config: BalanceConfig;
}): {
  forestCost: number;
  forestDurationSec: number;
  roadDurationSec: number;
  buildDurationSec: number;
  effectiveDurationSec: number;
  totalCost: number;
  shortfall: number;
  dailyMaintenanceDelta: number;
} {
  const {
    money,
    grade,
    elevated,
    tileCount,
    evalRes,
    forestTileCount,
    hasExpropriation,
    facTotals,
    config,
  } = ctx;
  const forestCost = forestTileCount * config.money.clearForestPerTile;
  const forestDurationSec = forestTileCount * config.time.constructionSec.clearForestPerTile;
  const roadDurationSec = computeRoadDurationForPlan(grade, elevated, tileCount, evalRes, config);
  const buildDurationSec = Math.max(roadDurationSec + forestDurationSec, facTotals.maxDurationSec);
  const vacateSec = config.time.constructionSec.expropriateOrDisconnectVacate;
  const effectiveDurationSec = hasExpropriation
    ? Math.max(buildDurationSec, vacateSec)
    : buildDurationSec;
  const totalCost = evalRes.roadCost + forestCost + facTotals.rampCost + facTotals.interchangeCost;
  return {
    forestCost,
    forestDurationSec,
    roadDurationSec,
    buildDurationSec,
    effectiveDurationSec,
    totalCost,
    shortfall: computeShortfall(money, totalCost),
    dailyMaintenanceDelta: evalRes.dailyMaintenanceDelta + facTotals.maintDelta,
  };
}

interface AssemblePreviewContext {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly input: RoadPlanInput;
  readonly elevated: boolean;
  readonly pathTiles: number[];
  readonly classified: ReturnType<typeof classifyRoadPath>;
  readonly evalRes: EvaluatedRoadTiles;
  readonly interAnalysis: PlannedIntersectionAnalysis;
  readonly crossingsValid: boolean;
  readonly ramps: PlannedRampItem[];
  readonly interchanges: PlannedInterchangeItem[];
  readonly config: BalanceConfig;
}

function isNoChangesRoadPlan(ctx: AssemblePreviewContext, clearedForestCount: number): boolean {
  if (ctx.pathTiles.length === 0 || clearedForestCount > 0) return false;
  if (ctx.evalRes.hasNew || ctx.evalRes.hasUpgrade || ctx.evalRes.hasDowngrade) return false;
  if (ctx.ramps.some((r) => r.status === 'valid')) return false;
  return !ctx.interchanges.some((ic) => ic.status === 'valid');
}

function collectPlanErrors(
  ctx: AssemblePreviewContext,
  clearedForestCount: number,
): RoadPlanErrorCode[] {
  const checks: readonly (readonly [RoadPlanErrorCode, boolean])[] = [
    ['LEVEL_LOCKED', !isRoadGradeUnlocked(ctx.state.level, ctx.input.grade)],
    ['ROAD_BUSY', ctx.evalRes.hasBusyRoad],
    ['NO_CHANGES', isNoChangesRoadPlan(ctx, clearedForestCount)],
    ['RAIL_CROSSING_INVALID', !ctx.crossingsValid],
    ['ROAD_ON_RAIL_STATION', findRailStationsOnTiles(ctx.state, ctx.pathTiles).length > 0],
  ];
  const errors = new Set<RoadPlanErrorCode>(
    checks.filter(([, failed]) => failed).map(([code]) => code),
  );
  for (const e of ctx.classified.errorCodes) errors.add(e);
  for (const e of ctx.interAnalysis.errorCodes) errors.add(e);
  for (const ic of ctx.interchanges) {
    if (ic.status === 'invalid' && ic.errorCode) errors.add(ic.errorCode);
  }
  return Array.from(errors);
}

/** 要清的森林和要搬走的楼；新环岛占地里的森林单独列，已经算在路上的不重复。 */
interface PlanClearance {
  readonly clearedForestTiles: readonly number[];
  readonly roundaboutForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
}

function collectPlanClearance(ctx: AssemblePreviewContext): PlanClearance {
  const { state, terrain, interAnalysis } = ctx;
  const { clearedForestTiles, expropriatedBuildingIds } = collectClearanceTargets(
    state,
    terrain,
    ctx.pathTiles,
    [...ctx.ramps, ...ctx.interchanges],
  );
  const { intersections } = interAnalysis;
  const buildingIds = new Set([
    ...expropriatedBuildingIds,
    ...intersections.flatMap((item) => item.expropriatedBuildingIds),
  ]);
  return {
    clearedForestTiles,
    roundaboutForestTiles: listPayableRoundaboutForest(
      state,
      terrain,
      intersections,
      clearedForestTiles,
    ),
    expropriatedBuildingIds: [...buildingIds].sort((a, b) => a - b),
  };
}

function assembleRoadPlanPreview(ctx: AssemblePreviewContext): RoadPlanPreview {
  const { clearedForestTiles, roundaboutForestTiles, expropriatedBuildingIds } =
    collectPlanClearance(ctx);
  const errorCodes = collectPlanErrors(ctx, clearedForestTiles.length);
  const facTotals = sumFacilityPreviewTotals(ctx.ramps, ctx.interchanges);
  const fin = computePreviewFinanceAndTiming({
    money: ctx.state.money,
    grade: ctx.input.grade,
    elevated: ctx.elevated,
    tileCount: new Set(ctx.pathTiles).size,
    evalRes: ctx.evalRes,
    forestTileCount: clearedForestTiles.length + roundaboutForestTiles.length,
    hasExpropriation: expropriatedBuildingIds.length > 0,
    facTotals,
    config: ctx.config,
  });
  const valid = errorCodes.length === 0;
  return {
    valid,
    canAfford: fin.shortfall === 0,
    canConfirm: valid && fin.shortfall === 0,
    grade: ctx.input.grade,
    elevated: ctx.elevated,
    requiredLevel: getRoadUnlockLevel(ctx.input.grade),
    pathTiles: ctx.pathTiles,
    tiles: ctx.evalRes.tiles,
    bridgeSpans: ctx.classified.bridgeSpans,
    intersections: ctx.interAnalysis.intersections,
    intersectionMergeMap: ctx.interAnalysis.mergeMap,
    ramps: ctx.ramps,
    interchanges: ctx.interchanges,
    clearedForestTiles,
    expropriatedBuildingIds,
    expropriatedBuildingCount: expropriatedBuildingIds.length,
    expropriatedPopulation: sumPopulationByIds(ctx.state, expropriatedBuildingIds),
    isUpgradeOnly: !ctx.evalRes.hasNew && ctx.evalRes.hasUpgrade && !ctx.evalRes.hasDowngrade,
    isDowngradeOnly: !ctx.evalRes.hasNew && !ctx.evalRes.hasUpgrade && ctx.evalRes.hasDowngrade,
    roadCost: ctx.evalRes.roadCost,
    rampCost: facTotals.rampCost,
    interchangeCost: facTotals.interchangeCost,
    ...fin,
    errorCodes,
  };
}

/**
 * 预览独立清森林矩形刷子：统计未清除森林格数、造价、工期与资金充足性。
 */
export function previewClearForest(
  state: CitySimState,
  terrain: SimTerrainView,
  rect: TileRectInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ClearForestPreview {
  const maxC = terrain.size - 1;
  const minX = clampInt(Math.min(rect.x0, rect.x1), 0, maxC);
  const maxX = clampInt(Math.max(rect.x0, rect.x1), 0, maxC);
  const minY = clampInt(Math.min(rect.y0, rect.y1), 0, maxC);
  const maxY = clampInt(Math.max(rect.y0, rect.y1), 0, maxC);

  const forestTiles: number[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const idx = tileIndexOf(x, y, terrain.size);
      if (hasForestAt(terrain, state.clearedForestBits, idx)) {
        forestTiles.push(idx);
      }
    }
  }

  const tileCount = forestTiles.length;
  const totalCost = tileCount * config.money.clearForestPerTile;
  const durationSec = tileCount * config.time.constructionSec.clearForestPerTile;
  const shortfall = computeShortfall(state.money, totalCost);
  const canAfford = shortfall === 0;
  const valid = tileCount > 0;

  return {
    valid,
    canAfford,
    canConfirm: valid && canAfford,
    forestTiles,
    tileCount,
    totalCost,
    shortfall,
    durationSec,
  };
}
