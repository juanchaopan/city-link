/**
 * 道路建造/换等级/清森林/拆除只读预览引擎。
 *
 * 严格纯函数，不修改 `CitySimState`；输出供客户端虚影与价格气泡渲染，也直接交给 `road-actions` 执行落盘。
 */

import type { RoadGrade } from '@city-link/protocol';
import type { IntersectionKind } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, mulDivCeil } from './fixed-math';
import {
  buildSnappedPolyline,
  classifyRoadPath,
  collectOperationalNormalRoadTiles,
  computeRoadBaseDurationSec,
  computeRoadTileUnitCost,
  concatRoadSegments,
  countBuildingPopulation,
  createRoadOccupancyFromState,
  getRoadUnlockLevel,
  hasNormalRoadAdjacentToRect,
  isRoadGradeUnlocked,
} from './road-geometry';
import type {
  BridgeSpanInfo,
  ClassifiedRoadTile,
  GridPoint,
  RoadOccupancyLookup,
  RoadPathErrorCode,
  RoadTileTerrainKind,
  TileExistingRoadInfo,
} from './road-geometry';
import {
  analyzePlannedIntersections,
  detectAutoInterchanges,
  detectAutoRamps,
} from './road-templates';
import type {
  InterchangeTemplateKind,
  PlannedInterchangeItem,
  PlannedIntersectionItem,
  PlannedRampItem,
  RampTemplateKind,
  TemplateErrorCode,
} from './road-templates';
import { getRoadSegment, getRoadSegmentTiles, SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { getRoadCostConfig } from './sync-costs';
import { hasForestAt, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

export type { InterchangeTemplateKind, RampTemplateKind };

/** 道路规划预览错误码集合。 */
export type RoadPlanErrorCode = RoadPathErrorCode | TemplateErrorCode | 'LEVEL_LOCKED';

/** 单格道路在本次规划中的变更类型。 */
export type PlannedRoadTileAction = 'new' | 'upgrade' | 'downgrade' | 'unchanged';

/** 预览输出中的逐格虚影状态明细。 */
export interface PlannedRoadTile extends ClassifiedRoadTile {
  readonly action: PlannedRoadTileAction;
  readonly tileCost: number;
  readonly needsForestClear: boolean;
  readonly existingSegmentId?: number;
  readonly existingGrade?: RoadGrade;
  readonly existingElevated?: boolean;
}

/** 道路规划预览输入参数。 */
export interface RoadPlanInput {
  readonly grade: RoadGrade;
  readonly elevated?: boolean;
  /** 通过折线控制点经八方向吸附生成路径。 */
  readonly waypoints?: readonly GridPoint[];
  /** 直接传入已吸附的一段或多段格序列（多段折线自动去重拼接）。 */
  readonly segments?: readonly (readonly number[])[];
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
  readonly clearedForestTiles: readonly number[];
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

/** 网格轴对齐矩形选区。 */
export interface TileRectInput {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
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

/** 拆除工具选区输入（支持点选、拖动连选、点格或框选）。 */
export interface DemolishSelectionInput {
  readonly roadSegmentIds?: readonly number[];
  readonly buildingIds?: readonly number[];
  readonly facilityIds?: readonly number[];
  readonly tiles?: readonly number[];
  readonly rect?: TileRectInput;
}

/** 拆除预览结果（免费且负资金可用）。 */
export interface DemolishPreview {
  readonly valid: boolean;
  readonly canAfford: true;
  readonly canConfirm: boolean;
  readonly totalCost: 0;
  readonly shortfall: 0;
  readonly undoWindowSec: number;
  readonly roadSegmentIds: readonly number[];
  readonly buildingIds: readonly number[];
  readonly facilityIds: readonly number[];
  readonly disconnectedBuildingIds: readonly number[];
  readonly disconnectedBuildingCount: number;
  readonly disconnectedPopulation: number;
  readonly demolishedBuildingPopulation: number;
  readonly totalAffectedPopulation: number;
}

function resolvePlannedPathTiles(input: RoadPlanInput, mapSize: number): number[] {
  if (input.waypoints && input.waypoints.length > 0) {
    return buildSnappedPolyline(input.waypoints, mapSize).tiles;
  }
  if (input.segments && input.segments.length > 0) {
    return concatRoadSegments(input.segments);
  }
  return [];
}

function computeShortfall(money: number, totalCost: number): number {
  if (totalCost <= 0 || money >= totalCost) return 0;
  return totalCost - money;
}

function resolveExistingHighwaySameLayer(
  info: TileExistingRoadInfo,
): { segmentId: number; grade: RoadGrade; elevated: boolean } | undefined {
  if (info.hasElevatedHighway && info.elevatedHighwaySegmentId !== undefined) {
    return { segmentId: info.elevatedHighwaySegmentId, grade: 'highway', elevated: true };
  }
  if (info.hasGroundHighway && info.groundHighwaySegmentId !== undefined) {
    return { segmentId: info.groundHighwaySegmentId, grade: 'highway', elevated: false };
  }
  return undefined;
}

function resolveSameLayerExisting(
  grade: RoadGrade,
  info: TileExistingRoadInfo,
  isCollinearHighway: boolean,
): { segmentId: number; grade: RoadGrade; elevated: boolean } | undefined {
  if (grade === 'highway') {
    return isCollinearHighway ? resolveExistingHighwaySameLayer(info) : undefined;
  }
  if (!info.hasGroundNormal || info.groundNormalSegmentId === undefined) return undefined;
  return {
    segmentId: info.groundNormalSegmentId,
    grade: info.groundNormalGrade ?? 'two_lane',
    elevated: false,
  };
}

function oldTerrainKindForSameLayer(
  tile: ClassifiedRoadTile,
  oldGrade: RoadGrade,
  oldElevated: boolean,
  info: TileExistingRoadInfo,
): RoadTileTerrainKind {
  if (tile.isBridge) return 'bridge';
  if (oldGrade === 'highway') {
    if (info.hasGroundNormal) return oldElevated ? 'elevated_over' : 'overpass';
  } else if (info.hasGroundHighway) {
    return 'overpass';
  }
  return tile.terrainKind === 'slope' ? 'slope' : 'flat';
}

function evaluateExistingLayerTile(ctx: {
  tile: ClassifiedRoadTile;
  sameLayer: { segmentId: number; grade: RoadGrade; elevated: boolean };
  info: TileExistingRoadInfo;
  targetGrade: RoadGrade;
  targetElevated: boolean;
  newMaint: number;
  needsForestClear: boolean;
  config: BalanceConfig;
}): { tile: PlannedRoadTile; tileCost: number; maintDelta: number } {
  const { tile, sameLayer, info, targetGrade, targetElevated, newMaint, needsForestClear, config } =
    ctx;
  const oldKind = oldTerrainKindForSameLayer(tile, sameLayer.grade, sameLayer.elevated, info);
  const oldCost = computeRoadTileUnitCost(sameLayer.grade, sameLayer.elevated, oldKind, config);
  const oldMaint = getRoadCostConfig(sameLayer.grade, sameLayer.elevated, config).dailyMaintenance;
  const isSame = sameLayer.grade === targetGrade && sameLayer.elevated === targetElevated;
  const action: PlannedRoadTileAction = isSame
    ? 'unchanged'
    : tile.unitCost > oldCost
      ? 'upgrade'
      : 'downgrade';
  const tileCost = isSame ? 0 : Math.max(0, tile.unitCost - oldCost);
  const maintDelta = isSame ? 0 : newMaint - oldMaint;
  return {
    tile: {
      ...tile,
      action,
      tileCost,
      needsForestClear,
      existingSegmentId: sameLayer.segmentId,
      existingGrade: sameLayer.grade,
      existingElevated: sameLayer.elevated,
    },
    tileCost,
    maintDelta,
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
}

function evaluatePlannedRoadTiles(ctx: {
  classifiedTiles: readonly ClassifiedRoadTile[];
  grade: RoadGrade;
  elevated: boolean;
  existingRoads: RoadOccupancyLookup;
  isCollinearHighway: boolean;
  terrain: SimTerrainView;
  clearedForestBits: Uint8Array;
  config: BalanceConfig;
}): EvaluatedRoadTiles {
  const { classifiedTiles, grade, elevated, existingRoads, isCollinearHighway, config } = ctx;
  const newMaint = getRoadCostConfig(grade, elevated, config).dailyMaintenance;
  const tiles: PlannedRoadTile[] = [];
  let roadCost = 0;
  let roadFullCost = 0;
  let dailyMaintenanceDelta = 0;
  let hasNew = false;
  let hasUpgrade = false;
  let hasDowngrade = false;

  for (const tile of classifiedTiles) {
    const info = existingRoads(tile.tileIndex);
    const sameLayer = resolveSameLayerExisting(grade, info, isCollinearHighway);
    const needsForestClear = hasForestAt(ctx.terrain, ctx.clearedForestBits, tile.tileIndex);
    roadFullCost += tile.unitCost;

    if (!sameLayer) {
      hasNew = true;
      roadCost += tile.unitCost;
      dailyMaintenanceDelta += newMaint;
      tiles.push({ ...tile, action: 'new', tileCost: tile.unitCost, needsForestClear });
      continue;
    }

    const res = evaluateExistingLayerTile({
      tile,
      sameLayer,
      info,
      targetGrade: grade,
      targetElevated: elevated,
      newMaint,
      needsForestClear,
      config,
    });
    if (res.tile.action === 'upgrade') hasUpgrade = true;
    if (res.tile.action === 'downgrade') hasDowngrade = true;
    roadCost += res.tileCost;
    dailyMaintenanceDelta += res.maintDelta;
    tiles.push(res.tile);
  }

  return { tiles, roadCost, roadFullCost, dailyMaintenanceDelta, hasNew, hasUpgrade, hasDowngrade };
}

function collectExtraForestAndBuildings(
  state: CitySimState,
  terrain: SimTerrainView,
  pathTiles: readonly number[],
  facilities: readonly {
    status: 'valid' | 'invalid';
    anchorX: number;
    anchorY: number;
    width: number;
    depth: number;
    expropriatedBuildingIds: readonly number[];
  }[],
): { clearedForestTiles: number[]; expropriatedBuildingIds: number[] } {
  const forestSet = new Set<number>();
  const buildingSet = new Set<number>();

  for (const t of pathTiles) {
    if (hasForestAt(terrain, state.clearedForestBits, t)) forestSet.add(t);
    const bId = state.buildingGrid[t] ?? 0;
    if (bId > 0 && state.buildings.has(bId)) buildingSet.add(bId);
  }

  for (const fac of facilities) {
    if (fac.status !== 'valid') continue;
    for (const bId of fac.expropriatedBuildingIds) {
      if (state.buildings.has(bId)) buildingSet.add(bId);
    }
    collectForestInRect(state, terrain, fac, forestSet);
  }

  return {
    clearedForestTiles: Array.from(forestSet).sort((a, b) => a - b),
    expropriatedBuildingIds: Array.from(buildingSet).sort((a, b) => a - b),
  };
}

function collectForestInRect(
  state: CitySimState,
  terrain: SimTerrainView,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  out: Set<number>,
): void {
  for (let dy = 0; dy < rect.depth; dy++) {
    const y = rect.anchorY + dy;
    for (let dx = 0; dx < rect.width; dx++) {
      const idx = tileIndexOf(rect.anchorX + dx, y, terrain.size);
      if (hasForestAt(terrain, state.clearedForestBits, idx)) out.add(idx);
    }
  }
}

function sumPopulationByIds(state: CitySimState, ids: readonly number[]): number {
  let pop = 0;
  for (const id of ids) {
    const b = state.buildings.get(id);
    if (b) pop += countBuildingPopulation(b);
  }
  return pop;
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

function checkCollinearHighwayPlan(
  grade: RoadGrade,
  pathTiles: readonly number[],
  existingRoads: RoadOccupancyLookup,
): boolean {
  if (grade !== 'highway' || pathTiles.length < 2) return false;
  for (const t of pathTiles) {
    const info = existingRoads(t);
    if (!info.hasGroundHighway && !info.hasElevatedHighway) return false;
  }
  return true;
}

function collectPlanErrors(ctx: {
  unlocked: boolean;
  pathErrors: readonly RoadPathErrorCode[];
  interErrors: readonly TemplateErrorCode[];
  interchanges: readonly PlannedInterchangeItem[];
}): RoadPlanErrorCode[] {
  const errors = new Set<RoadPlanErrorCode>();
  if (!ctx.unlocked) errors.add('LEVEL_LOCKED');
  for (const e of ctx.pathErrors) errors.add(e);
  for (const e of ctx.interErrors) errors.add(e);
  for (const ic of ctx.interchanges) {
    if (ic.status === 'invalid' && ic.errorCode) errors.add(ic.errorCode);
  }
  return Array.from(errors);
}

/**
 * 预览道路新建、原处换等级、自动清森林、自动匝道/立交、新路口与压楼征收。
 */
export function previewRoadPlan(
  state: CitySimState,
  terrain: SimTerrainView,
  input: RoadPlanInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): RoadPlanPreview {
  const elevated = input.grade === 'highway' && Boolean(input.elevated);
  const pathTiles = resolvePlannedPathTiles(input, terrain.size);
  const existingRoads = createRoadOccupancyFromState(state);
  const classified = classifyRoadPath(
    { tiles: pathTiles, grade: input.grade, elevated, terrain, existingRoads },
    config,
  );
  const isCollinearHighway = checkCollinearHighwayPlan(input.grade, pathTiles, existingRoads);
  const evalRes = evaluatePlannedRoadTiles({
    classifiedTiles: classified.tiles,
    grade: input.grade,
    elevated,
    existingRoads,
    isCollinearHighway,
    terrain,
    clearedForestBits: state.clearedForestBits,
    config,
  });

  const interAnalysis =
    input.grade !== 'highway' && pathTiles.length > 0
      ? analyzePlannedIntersections(state, terrain, pathTiles, input.intersectionOverrides)
      : { valid: true, intersections: [], mergeMap: {}, errorCodes: [] };
  const ramps = detectAutoRamps(state, terrain, input.grade, pathTiles, config);
  const interchanges = detectAutoInterchanges(state, terrain, input.grade, pathTiles, {
    ...(input.interchangeTemplate !== undefined ? { template: input.interchangeTemplate } : {}),
    config,
  });

  return assembleRoadPlanPreview({
    state,
    terrain,
    input,
    elevated,
    pathTiles,
    classified,
    evalRes,
    interAnalysis,
    ramps,
    interchanges,
    config,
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
  readonly interAnalysis: ReturnType<typeof analyzePlannedIntersections>;
  readonly ramps: PlannedRampItem[];
  readonly interchanges: PlannedInterchangeItem[];
  readonly config: BalanceConfig;
}

function assembleRoadPlanPreview(ctx: AssemblePreviewContext): RoadPlanPreview {
  const errorCodes = collectPlanErrors({
    unlocked: isRoadGradeUnlocked(ctx.state.level, ctx.input.grade),
    pathErrors: ctx.classified.errorCodes,
    interErrors: ctx.interAnalysis.errorCodes,
    interchanges: ctx.interchanges,
  });
  const extras = collectExtraForestAndBuildings(ctx.state, ctx.terrain, ctx.pathTiles, [
    ...ctx.ramps,
    ...ctx.interchanges,
  ]);
  const facTotals = sumFacilityPreviewTotals(ctx.ramps, ctx.interchanges);
  const fin = computePreviewFinanceAndTiming({
    money: ctx.state.money,
    grade: ctx.input.grade,
    elevated: ctx.elevated,
    tileCount: ctx.pathTiles.length,
    evalRes: ctx.evalRes,
    forestTileCount: extras.clearedForestTiles.length,
    hasExpropriation: extras.expropriatedBuildingIds.length > 0,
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
    clearedForestTiles: extras.clearedForestTiles,
    expropriatedBuildingIds: extras.expropriatedBuildingIds,
    expropriatedBuildingCount: extras.expropriatedBuildingIds.length,
    expropriatedPopulation: sumPopulationByIds(ctx.state, extras.expropriatedBuildingIds),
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

function addPositiveId(set: Set<number>, value: number | undefined): void {
  if (value !== undefined && value > 0) set.add(value);
}

function collectTileHitTargets(
  state: CitySimState,
  tileIdx: number,
  sets: { roads: Set<number>; buildings: Set<number>; facilities: Set<number> },
): void {
  if (tileIdx < 0 || tileIdx >= SIM_TILE_COUNT) return;
  addPositiveId(sets.roads, state.groundRoadGrid[tileIdx]);
  addPositiveId(sets.roads, state.elevatedRoadGrid[tileIdx]);
  addPositiveId(sets.buildings, state.buildingGrid[tileIdx]);
  addPositiveId(sets.facilities, state.facilityGrid[tileIdx]);
}

function collectRoadSegmentsInTileSet(
  state: CitySimState,
  tileSet: ReadonlySet<number>,
  out: Set<number>,
): void {
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    const tiles = getRoadSegmentTiles(state, slot);
    for (const tile of tiles) {
      if (tileSet.has(tile)) {
        out.add(roads.id[slot] ?? 0);
        break;
      }
    }
  }
}

function resolveDemolishSelection(
  state: CitySimState,
  selection: DemolishSelectionInput,
): { roadSegmentIds: number[]; buildingIds: number[]; facilityIds: number[] } {
  const sets = {
    roads: new Set<number>(selection.roadSegmentIds ?? []),
    buildings: new Set<number>(selection.buildingIds ?? []),
    facilities: new Set<number>(selection.facilityIds ?? []),
  };
  const hitTiles = new Set<number>();
  for (const t of selection.tiles ?? []) {
    hitTiles.add(t);
    collectTileHitTargets(state, t, sets);
  }
  if (selection.rect) {
    const minX = clampInt(Math.min(selection.rect.x0, selection.rect.x1), 0, SIM_MAP_SIZE - 1);
    const maxX = clampInt(Math.max(selection.rect.x0, selection.rect.x1), 0, SIM_MAP_SIZE - 1);
    const minY = clampInt(Math.min(selection.rect.y0, selection.rect.y1), 0, SIM_MAP_SIZE - 1);
    const maxY = clampInt(Math.max(selection.rect.y0, selection.rect.y1), 0, SIM_MAP_SIZE - 1);
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
        hitTiles.add(idx);
        collectTileHitTargets(state, idx, sets);
      }
    }
  }
  if (hitTiles.size > 0) {
    collectRoadSegmentsInTileSet(state, hitTiles, sets.roads);
  }

  const roadSegmentIds = Array.from(sets.roads)
    .filter((id) => {
      const seg = getRoadSegment(state, id);
      return seg !== undefined && seg.status !== 'demolishing';
    })
    .sort((a, b) => a - b);
  const buildingIds = Array.from(sets.buildings)
    .filter((id) => {
      const b = state.buildings.get(id);
      return b !== undefined && b.status !== 'demolishing';
    })
    .sort((a, b) => a - b);
  const facilityIds = Array.from(sets.facilities)
    .filter((id) => {
      const f = state.facilities.get(id);
      return f !== undefined && f.status !== 'demolishing';
    })
    .sort((a, b) => a - b);

  return { roadSegmentIds, buildingIds, facilityIds };
}

function findDisconnectedBuildings(
  state: CitySimState,
  removedRoadSet: ReadonlySet<number>,
  removedBuildingSet: ReadonlySet<number>,
): number[] {
  if (removedRoadSet.size === 0 || state.buildings.size === 0) return [];
  const beforeMask = collectOperationalNormalRoadTiles(state);
  const afterMask = collectOperationalNormalRoadTiles(state, removedRoadSet);
  const ids: number[] = [];
  for (const b of state.buildings.values()) {
    if (removedBuildingSet.has(b.id) || b.status === 'vacating' || b.status === 'demolishing') {
      continue;
    }
    if (hasNormalRoadAdjacentToRect(b, beforeMask) && !hasNormalRoadAdjacentToRect(b, afterMask)) {
      ids.push(b.id);
    }
  }
  ids.sort((a, b) => a - b);
  return ids;
}

/**
 * 预览拆除选中道路/建筑/设施的影响，计算因拆路而失去贴路门面的建筑及受影响人口。
 *
 * 仅将生效中的普通道路（两车道/四车道）计为建筑可开门道路，地面与高架高速不计入。
 */
export function previewDemolish(
  state: CitySimState,
  selection: DemolishSelectionInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): DemolishPreview {
  const targets = resolveDemolishSelection(state, selection);
  const disconnectedBuildingIds = findDisconnectedBuildings(
    state,
    new Set(targets.roadSegmentIds),
    new Set(targets.buildingIds),
  );
  const disconnectedPopulation = sumPopulationByIds(state, disconnectedBuildingIds);
  const demolishedBuildingPopulation = sumPopulationByIds(state, targets.buildingIds);
  const valid =
    targets.roadSegmentIds.length > 0 ||
    targets.buildingIds.length > 0 ||
    targets.facilityIds.length > 0;

  return {
    valid,
    canAfford: true,
    canConfirm: valid,
    totalCost: 0,
    shortfall: 0,
    undoWindowSec: config.time.operation.undoWindowSec,
    roadSegmentIds: targets.roadSegmentIds,
    buildingIds: targets.buildingIds,
    facilityIds: targets.facilityIds,
    disconnectedBuildingIds,
    disconnectedBuildingCount: disconnectedBuildingIds.length,
    disconnectedPopulation,
    demolishedBuildingPopulation,
    totalAffectedPopulation: disconnectedPopulation + demolishedBuildingPopulation,
  };
}
