/**
 * 铁路规划只读预览：路径、坡和桥的判定沿用道路，单价换成铁轨，再叠加道口、跨线桥和交汇点的规则。
 *
 * 已有铁轨的部分不重复建造也不收费，只为缺少的几段各开一个工地。
 */

import type { EdgeDirection, SyncRailSegment } from '@city-link/protocol';
import { isOrthogonalBorderEntry } from './border-rules';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { mulDivFloor } from './fixed-math';
import { chargeTiles, sumCharges } from './line-billing';
import { splitPathIntoStrokes } from './path-strokes';
import {
  collectClearanceTargets,
  computeShortfall,
  resolvePlannedPathTiles,
  sumPopulationByIds,
} from './plan-helpers';
import type { LinearPathInput } from './plan-helpers';
import { analyzeRailPlanCrossings, isLevelLand, isStraightDirMask } from './rail-crossing';
import type { RailCrossingAnalysis } from './rail-crossing';
import { addPathDirMasks, buildRailLayout, collectDemolishingRailIds } from './rail-network';
import type { RailLayout } from './rail-network';
import { isRailStationFacility } from './rail-station-rules';
import {
  classifyRoadPath,
  computeRoadBaseDurationSec,
  createRoadOccupancyFromState,
  EMPTY_TILE_ROAD_INFO,
  getRoadTileTerrainMultBps,
} from './road-geometry';
import type { BridgeSpanInfo, ClassifiedRoadTile, RoadPathErrorCode } from './road-geometry';
import { hasRoundaboutOnTiles } from './roundabout-footprint';
import { ensureRoadGraphFresh } from './sim-helpers';
import { isTileReservedByPendingUpgrade, listRailSegments } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileXOf, tileYOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import type { TrackTileCharge } from './track-work-state';

/** 铁路和火车站的解锁等级。 */
export const RAIL_UNLOCK_LEVEL = 3;

/** 铁路规划预览错误码。 */
export type RailPlanErrorCode =
  | RoadPathErrorCode
  | 'LEVEL_LOCKED'
  | 'RAIL_AT_MAP_EDGE'
  | 'RAIL_TOO_SHORT'
  | 'NO_CHANGES'
  | 'RAIL_BUSY'
  | 'BLOCKED_BY_ROUNDABOUT'
  | 'RAIL_ON_FACILITY'
  | 'RAIL_CROSSING_INVALID'
  | 'JUNCTION_NOT_FLAT';

/** 铁路规划输入。 */
export interface RailPlanInput extends LinearPathInput {
  /** 允许铁路正交接入的合法边界格索引集合。 */
  readonly allowedBorderRailTiles?: ReadonlySet<number>;
}

/** 预览里的一格铁轨。 */
export interface PlannedRailTile extends ClassifiedRoadTile {
  /** 该格原来没有铁轨、路径也是第一次经过时为 true，只有这样的格子收费。 */
  readonly isNew: boolean;
  readonly tileCost: number;
}

/** 一段要新铺的连续铁轨，提交后成为一个铁轨段和一个工地。 */
export interface PlannedRailRun {
  readonly tiles: readonly number[];
  readonly buildCost: number;
  /** 每一格付的造价；同一格由先铺的一段付。 */
  readonly charges: readonly TrackTileCharge[];
  readonly clearedForestTiles: readonly number[];
  readonly forestCost: number;
  readonly durationSec: number;
}

/** 铁路规划完整预览。 */
export interface RailPlanPreview {
  readonly valid: boolean;
  readonly canAfford: boolean;
  readonly canConfirm: boolean;
  readonly requiredLevel: number;
  readonly pathTiles: readonly number[];
  readonly tiles: readonly PlannedRailTile[];
  readonly bridgeSpans: readonly BridgeSpanInfo[];
  readonly runs: readonly PlannedRailRun[];
  readonly levelCrossingTiles: readonly number[];
  /** 新铺铁轨上的交汇点，升序。 */
  readonly junctionTiles: readonly number[];
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedBuildingCount: number;
  readonly expropriatedPopulation: number;
  readonly railCost: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly dailyMaintenanceDelta: number;
  readonly durationSec: number;
  readonly errorCodes: readonly RailPlanErrorCode[];
}

interface ExistingRails {
  readonly all: readonly SyncRailSegment[];
  /** 不含拆除中的铁轨；新画的线可以直接利用。 */
  readonly usable: RailLayout;
  /** 拆除撤销窗口内的铁轨，撤销后要原样恢复，不能被重叠。 */
  readonly demolishing: RailLayout;
}

function readExistingRails(state: CitySimState): ExistingRails {
  const demolishingIds = collectDemolishingRailIds(state);
  const all = listRailSegments(state);
  const pick = (demolishing: boolean): RailLayout =>
    buildRailLayout(
      all.filter((r) => demolishingIds.has(r.id) === demolishing).map((r) => r.tiles),
    );
  return { all, usable: pick(false), demolishing: pick(true) };
}

/** 把路径拆成要新铺的连续段：两格之间已有铁轨，或路径自己已经铺过的边不再铺。 */
function splitUncoveredRuns(pathTiles: readonly number[], existing: RailLayout): number[][] {
  if (pathTiles.length < 2) return [];
  return splitPathIntoStrokes(pathTiles, (key) => existing.edges.has(key)).map(({ start, end }) =>
    pathTiles.slice(start, end + 1),
  );
}

/** 车站两头的铁轨可以接着往外直着延长，除此之外新铁轨不能碰设施占地。 */
function isStraightExtensionFromStation(
  state: CitySimState,
  tile: number,
  existing: RailLayout,
  addedMask: number,
): boolean {
  const facility = state.facilities.get(state.facilityGrid[tile] ?? 0);
  const existingMask = existing.dirMasks.get(tile);
  return (
    facility !== undefined &&
    isRailStationFacility(facility) &&
    existingMask !== undefined &&
    addedMask !== existingMask &&
    isStraightDirMask(existingMask | addedMask)
  );
}

function touchesFacility(
  state: CitySimState,
  terrain: SimTerrainView,
  addedMasks: ReadonlyMap<number, number>,
  existing: RailLayout,
): boolean {
  for (const [tile, mask] of addedMasks) {
    const x = tileXOf(tile, terrain.size);
    const y = tileYOf(tile, terrain.size);
    if (isTileReservedByPendingUpgrade(state, x, y)) return true;
    if ((state.facilityGrid[tile] ?? 0) === 0) continue;
    if (!isStraightExtensionFromStation(state, tile, existing, mask)) return true;
  }
  return false;
}

/** 交汇点要在平地上；首尾直着相接不算转向，坡上也可以。 */
function hasUnevenJunction(
  terrain: SimTerrainView,
  junctionTiles: readonly number[],
  combined: RailLayout,
): boolean {
  return junctionTiles.some(
    (tile) => !isStraightDirMask(combined.dirMasks.get(tile) ?? 0) && !isLevelLand(terrain, tile),
  );
}

interface RailPlanContext {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly config: BalanceConfig;
  readonly pathTiles: readonly number[];
  readonly existing: ExistingRails;
  readonly crossings: RailCrossingAnalysis;
  readonly allowedBorderRailTiles?: ReadonlySet<number>;
}

function classifyRailPath(ctx: RailPlanContext) {
  const { state, existing, crossings } = ctx;
  const roadAt = createRoadOccupancyFromState(state);
  const railMask = (tile: number): number =>
    (existing.usable.dirMasks.get(tile) ?? 0) | (existing.demolishing.dirMasks.get(tile) ?? 0);
  return classifyRoadPath(
    {
      tiles: ctx.pathTiles,
      grade: 'two_lane',
      elevated: false,
      terrain: ctx.terrain,
      existingRoads: (tile) => ({
        ...EMPTY_TILE_ROAD_INFO,
        groundNormalDirMask: railMask(tile),
        hasGroundHighway: crossings.overpassTiles.has(tile) || roadAt(tile).hasGroundHighway,
      }),
    },
    ctx.config,
  );
}

/** 一格上已经有铁轨，拆除中的也算；它的造价已经付过。 */
function hasExistingRail({ usable, demolishing }: ExistingRails, tile: number): boolean {
  return usable.dirMasks.has(tile) || demolishing.dirMasks.has(tile);
}

function priceRailTiles(
  ctx: RailPlanContext,
  classified: readonly ClassifiedRoadTile[],
): PlannedRailTile[] {
  const { buildCost } = ctx.config.money.transportInfra.railTrack;
  const seen = new Set<number>();
  return classified.map((tile) => {
    const unitCost = mulDivFloor(
      buildCost,
      getRoadTileTerrainMultBps(tile.terrainKind, ctx.config),
      BPS_SCALE,
    );
    const isNew = !seen.has(tile.tileIndex) && !hasExistingRail(ctx.existing, tile.tileIndex);
    seen.add(tile.tileIndex);
    return { ...tile, unitCost, isNew, tileCost: isNew ? unitCost : 0 };
  });
}

function planRailRuns(
  ctx: RailPlanContext,
  runTiles: readonly (readonly number[])[],
  tiles: readonly PlannedRailTile[],
): PlannedRailRun[] {
  const { state, terrain, config } = ctx;
  const sec = config.time.constructionSec;
  const unpaid = new Map(tiles.filter((t) => t.isNew).map((t) => [t.tileIndex, t.tileCost]));
  const attributedForest = new Set<number>();
  return runTiles.map((run) => {
    const charges = chargeTiles(run, (tile) => ({
      unitCost: unpaid.get(tile) ?? 0,
      prior: 0,
      isPriorRemoved: false,
      wasHeld: !unpaid.has(tile),
    }));
    for (const tile of run) unpaid.delete(tile);
    const targets = collectClearanceTargets(state, terrain, run, []);
    const clearedForestTiles = targets.clearedForestTiles.filter((t) => !attributedForest.has(t));
    for (const tile of clearedForestTiles) attributedForest.add(tile);
    const trackSec = computeRoadBaseDurationSec('highway', false, new Set(run).size, config);
    const workSec = trackSec + clearedForestTiles.length * sec.clearForestPerTile;
    return {
      tiles: run,
      buildCost: sumCharges(charges),
      charges,
      clearedForestTiles,
      forestCost: clearedForestTiles.length * config.money.clearForestPerTile,
      durationSec:
        targets.expropriatedBuildingIds.length > 0
          ? Math.max(workSec, sec.expropriateOrDisconnectVacate)
          : workSec,
    };
  });
}

function resolveMapEdgeEntry(
  tile: number,
  mapSize: number,
): { readonly edge: EdgeDirection; readonly cell: number } | null {
  const x = tileXOf(tile, mapSize);
  const y = tileYOf(tile, mapSize);
  const max = mapSize - 1;
  const onX = x === 0 || x === max;
  const onY = y === 0 || y === max;
  if (onX && onY) return null;
  if (y === 0) return { edge: 'N', cell: x };
  if (y === max) return { edge: 'S', cell: x };
  if (x === 0) return { edge: 'W', cell: y };
  if (x === max) return { edge: 'E', cell: y };
  return null;
}

function hasDisallowedEdgeRailTile(
  pathTiles: readonly number[],
  mapSize: number,
  allowedBorderRailTiles: ReadonlySet<number> | undefined,
): boolean {
  const max = mapSize - 1;
  return pathTiles.some((tile) => {
    const x = tileXOf(tile, mapSize);
    const y = tileYOf(tile, mapSize);
    if (x > 0 && y > 0 && x < max && y < max) return false;
    if (!allowedBorderRailTiles?.has(tile)) return true;
    const entry = resolveMapEdgeEntry(tile, mapSize);
    return !entry || !isOrthogonalBorderEntry(entry.edge, entry.cell, pathTiles);
  });
}

function collectRailPlanErrors(
  ctx: RailPlanContext,
  runTiles: readonly (readonly number[])[],
  junctionTiles: readonly number[],
  combined: RailLayout,
): RailPlanErrorCode[] {
  const { state, terrain, pathTiles, existing, crossings, allowedBorderRailTiles } = ctx;
  const atEdge = hasDisallowedEdgeRailTile(pathTiles, terrain.size, allowedBorderRailTiles);
  const addedMasks = new Map<number, number>();
  for (const run of runTiles) addPathDirMasks(addedMasks, run);
  const added = buildRailLayout(runTiles);
  const checks: readonly (readonly [RailPlanErrorCode, boolean])[] = [
    ['LEVEL_LOCKED', state.level < RAIL_UNLOCK_LEVEL],
    ['RAIL_AT_MAP_EDGE', atEdge],
    ['RAIL_TOO_SHORT', pathTiles.length === 1],
    ['NO_CHANGES', pathTiles.length > 1 && runTiles.length === 0],
    ['RAIL_BUSY', [...added.edges].some((edge) => existing.demolishing.edges.has(edge))],
    ['BLOCKED_BY_ROUNDABOUT', hasRoundaboutOnTiles(state, addedMasks.keys())],
    ['RAIL_ON_FACILITY', touchesFacility(state, terrain, addedMasks, existing.usable)],
    ['RAIL_CROSSING_INVALID', !crossings.valid],
    ['JUNCTION_NOT_FLAT', hasUnevenJunction(terrain, junctionTiles, combined)],
  ];
  return checks.filter(([, failed]) => failed).map(([code]) => code);
}

function assembleRailPreview(
  ctx: RailPlanContext,
  parts: {
    readonly tiles: readonly PlannedRailTile[];
    readonly runs: readonly PlannedRailRun[];
    readonly bridgeSpans: readonly BridgeSpanInfo[];
    readonly junctionTiles: readonly number[];
    readonly errorCodes: readonly RailPlanErrorCode[];
  },
): RailPlanPreview {
  const { state, config } = ctx;
  const { tiles, runs, errorCodes } = parts;
  const newTiles = new Set(runs.flatMap((run) => run.tiles));
  const targets = collectClearanceTargets(state, ctx.terrain, newTiles, []);
  const railCost = runs.reduce((sum, run) => sum + run.buildCost, 0);
  const forestCost = runs.reduce((sum, run) => sum + run.forestCost, 0);
  const totalCost = railCost + forestCost;
  const shortfall = computeShortfall(state.money, totalCost);
  const valid = errorCodes.length === 0;
  return {
    valid,
    canAfford: shortfall === 0,
    canConfirm: valid && shortfall === 0,
    requiredLevel: RAIL_UNLOCK_LEVEL,
    pathTiles: ctx.pathTiles,
    tiles,
    bridgeSpans: parts.bridgeSpans,
    runs,
    levelCrossingTiles: ctx.crossings.levelCrossingTiles,
    junctionTiles: parts.junctionTiles,
    clearedForestTiles: targets.clearedForestTiles,
    expropriatedBuildingIds: targets.expropriatedBuildingIds,
    expropriatedBuildingCount: targets.expropriatedBuildingIds.length,
    expropriatedPopulation: sumPopulationByIds(state, targets.expropriatedBuildingIds),
    railCost,
    forestCost,
    totalCost,
    shortfall,
    dailyMaintenanceDelta:
      tiles.filter((tile) => tile.isNew).length *
      config.money.transportInfra.railTrack.dailyMaintenance,
    durationSec: runs.reduce((longest, run) => Math.max(longest, run.durationSec), 0),
    errorCodes,
  };
}

/** 预览铺设铁轨：逐格造价、道口与跨线桥、交汇点、清林、征收、工期和不能修的原因。 */
export function previewRailPlan(
  state: CitySimState,
  terrain: SimTerrainView,
  input: RailPlanInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): RailPlanPreview {
  ensureRoadGraphFresh(state, config);
  const pathTiles = resolvePlannedPathTiles(input, terrain.size);
  const existing = readExistingRails(state);
  const runTiles = splitUncoveredRuns(pathTiles, existing.usable);
  const combined = buildRailLayout([...existing.all.map((rail) => rail.tiles), ...runTiles]);
  const crossings = analyzeRailPlanCrossings(state, terrain, {
    planTiles: pathTiles,
    combined,
    usable: existing.usable,
  });
  const ctx: RailPlanContext = {
    state,
    terrain,
    config,
    pathTiles,
    existing,
    crossings,
    allowedBorderRailTiles: input.allowedBorderRailTiles,
  };

  const classified = classifyRailPath(ctx);
  const tiles = priceRailTiles(ctx, classified.tiles);
  const newTiles = new Set(runTiles.flat());
  const junctionTiles = [...newTiles]
    .filter((tile) => combined.junctionTiles.has(tile))
    .sort((a, b) => a - b);
  return assembleRailPreview(ctx, {
    tiles,
    runs: planRailRuns(ctx, runTiles, tiles),
    bridgeSpans: classified.bridgeSpans,
    junctionTiles,
    errorCodes: [
      ...classified.errorCodes,
      ...collectRailPlanErrors(ctx, runTiles, junctionTiles, combined),
    ],
  });
}
