/**
 * 把一批上报的改动按固定顺序写进已核数据：分区、取消工程、道路和铁轨、设施、线路、楼房、工程，
 * 最后重算汇总，并得出这一批的造价下限和可退的钱。
 */

import type {
  SyncBuilding,
  SyncChanges,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import type { VerifiedWorkLedger } from './codec-work-ledgers';
import type { BalanceConfig } from './config/types';
import { clampInt } from './fixed-math';
import { isIntersectionConversion } from './intersection-works';
import { applyBuildingChanges } from './sync-building-apply';
import {
  countBrushZoneForestTiles,
  countNewlyZonedForestTiles,
  sanitizeIncomingZonePatches,
} from './sync-building-verify';
import { capCityEducation, capCityJobsByEducation } from './sync-city-caps';
import {
  collectDedupedObjectSpeedupSec,
  pruneOrphanedFacilityUpgradeRollbacks,
} from './sync-construction-settle';
import { applyConstructionsUpsert } from './sync-construction-verify';
import type { BatchZoneUndoDiff, ConstructionsUpsertContext } from './sync-construction-verify';
import { applyZonePatches, hasActiveAgriTechPark } from './sync-costs';
import type { AppliedZoneChanges } from './sync-costs';
import { computeZoneDiffRuns, initEntityMapsAndCancel } from './sync-entity-maps';
import type { EntityChangesParams, InitialEntityMaps } from './sync-entity-maps';
import { applyFacilityChanges } from './sync-facility-apply';
import type { FacilityApplyResult } from './sync-facility-apply';
import { applyRoadAndRailChanges } from './sync-infra-verify';
import type { InfraApplyResult } from './sync-infra-verify';
import {
  pruneFinishedIntersectionConversions,
  sumConversionForestCredit,
} from './sync-intersection-verify';
import { computeNextTotals } from './sync-next-totals';
import { dropReusedIds } from './sync-object-ids';
import { toRoadShape } from './sync-rail-verify';
import {
  collectPreExistingCoveredTiles,
  computeEffectiveClearedForestTiles,
  countTerrainForestTiles,
  encodeTileSetToClearedForestRuns,
} from './sync-road-verify';
import { deductRemovedStations } from './sync-transit-construction';
import { applyLineChanges, settleVerifiedLines } from './sync-transit-verify';
import type { LineApplyResult } from './sync-transit-verify';
import { indexById, MAP_TILE_COUNT, sortedValuesById } from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import { countWaivableZoneForestTiles } from './sync-zone-forest-waiver';
import type { SimTerrainView } from './terrain-view';
import { VERIFIED_DATA_VERSION } from './verified-codec';
import type { VerifiedCityState } from './verified-codec';

/** 写入一批改动后的已核数据，以及这一批至少要花的钱和可以退的钱。 */
export interface EntityChangesResult {
  nextVerifiedState: VerifiedCityState;
  buildCostFloor: number;
  validCancelRefund: number;
  hasAgriTechPark: boolean;
  /** 这一批新划的分区里，最多有几格的清林费可以由换环岛的额度抵掉。 */
  waivableZoneForestTiles: number;
  /** 这一批开的划区撤销窗口的编号；没有开时没有。 */
  openedZoneUndoWindowId: number | undefined;
}

/** 新的已核数据里这一批会变的部分；港口和销路上限由别的流程维护，原样带过去。 */
type NextVerifiedParts = Omit<
  VerifiedCityState,
  | 'verifiedVersion'
  | 'syncSeq'
  | 'ports'
  | 'saleCaps'
  | 'saleCapHistory'
  | 'transitLines'
  | 'workLedgers'
> & { transitLines: SyncTransitLine[]; workLedgers: VerifiedWorkLedger[] };

function buildNextVerifiedSnapshot(
  baseState: VerifiedCityState,
  nextSyncSeq: number,
  { transitLines, workLedgers, ...parts }: NextVerifiedParts,
): VerifiedCityState {
  return {
    ...parts,
    verifiedVersion: VERIFIED_DATA_VERSION,
    syncSeq: nextSyncSeq,
    ports: [...baseState.ports],
    saleCaps: {
      ratesMilli: { ...baseState.saleCaps.ratesMilli },
      latestRegionGameDate: baseState.saleCaps.latestRegionGameDate,
    },
    saleCapHistory: (baseState.saleCapHistory ?? []).map((entry) => ({
      gameDate: entry.gameDate,
      tierSaleRates: { ...entry.tierSaleRates },
    })),
    ...(transitLines.length > 0 ? { transitLines } : {}),
    ...(workLedgers.length > 0 ? { workLedgers } : {}),
  };
}

function mergeCostMaps(...maps: readonly ReadonlyMap<number, number>[]): Map<number, number> {
  const merged = new Map<number, number>();
  for (const map of maps) {
    for (const [id, cost] of map.entries()) {
      merged.set(id, (merged.get(id) ?? 0) + cost);
    }
  }
  return merged;
}

interface CoreEntityApplyResult extends InitialEntityMaps, FacilityApplyResult {
  infra: InfraApplyResult;
  lines: LineApplyResult;
  uncoveredForestTiles: Set<number> | undefined;
}

function prepareForestTracking(
  terrain: SimTerrainView | undefined,
  { roadsMap, railsMap, objectsMap, clearedForestSet }: InitialEntityMaps,
): {
  preExistingCovered: ReadonlySet<number> | undefined;
  clearedForestSet: Set<number>;
  requiredForestOut: Set<number> | undefined;
} {
  const listPaths = (): SyncRoadSegment[] => [
    ...roadsMap.values(),
    ...[...railsMap.values()].map(toRoadShape),
  ];
  return {
    preExistingCovered:
      terrain !== undefined
        ? collectPreExistingCoveredTiles(listPaths(), objectsMap.values(), clearedForestSet)
        : undefined,
    clearedForestSet,
    requiredForestOut: terrain !== undefined ? new Set<number>() : undefined,
  };
}

function collectBuildingsForCentralParkCheck(
  baseBuildings: readonly SyncBuilding[],
  changes: SyncChanges,
): readonly SyncBuilding[] {
  const hasCentralPark = changes.objectsUpsert.some(
    (obj) => obj.kind === 'reward_building' && obj.subtype === 'central_park',
  );
  if (!hasCentralPark) return [];
  const removed = new Set(changes.buildingsRemove);
  const combined: SyncBuilding[] = [];
  for (const b of baseBuildings) {
    if (!removed.has(b.id)) combined.push(b);
  }
  for (const b of changes.buildingsUpsert) {
    combined.push(b);
  }
  return combined;
}

/** 设施和线路要在道路、铁轨之后核对：车站压着铁轨，公交走在路上，地铁线停靠车站。 */
function applyInfraFacilitiesAndLines(
  params: EntityChangesParams,
  zoneResult: AppliedZoneChanges,
  clips: ClipCollector,
): CoreEntityApplyResult {
  const { changes, config, terrain, serverNow, windowStart, adSpeedups, levelIdx } = params;
  const init = initEntityMapsAndCancel(params, zoneResult, clips);
  const { objectsMap, roadsMap, railsMap, linesMap, constructionsMap, ledgers } = init;
  const forest = prepareForestTracking(terrain, init);
  const shared = {
    ...{ changes, config, serverNow, windowStart, adSpeedups, cityLevel: levelIdx + 1 },
    ...{ objectsMap, roadsMap, railsMap, linesMap, constructionsMap, ledgers },
    heldUpgrades: init.heldUpgrades,
    isBaselineRebuild: params.isBaselineRebuild ?? false,
    objectSpeedupSec: collectDedupedObjectSpeedupSec(
      constructionsMap,
      changes.constructionsUpsert,
      init.cancelledIdSet,
      adSpeedups,
      new Map([...objectsMap, ...indexById(changes.objectsUpsert)]),
    ),
  };
  const infra = applyRoadAndRailChanges(
    {
      ...shared,
      ...forest,
      terrain,
      initialRemovedRoadCredits: init.cancelledRoadCredits,
      allowedBorderRailTiles: params.allowedBorderRailTiles,
    },
    clips,
  );
  deductRemovedStations(changes.objectsRemove, shared);
  const facilities = applyFacilityChanges(
    {
      ...shared,
      ...forest,
      cancelledIdSet: init.cancelledIdSet,
      terrain,
      levelIdx,
      zoneGrid: zoneResult.zoneGrid,
      existingBuildings: collectBuildingsForCentralParkCheck(params.baseState.buildings, changes),
      cityClimate: params.cityClimate,
      allowedBorderStationTiles: params.allowedBorderStationTiles,
    },
    clips,
  );
  const lines = applyLineChanges(shared, clips);
  return { ...init, ...facilities, infra, lines, uncoveredForestTiles: forest.requiredForestOut };
}

/**
 * 这一批以后还剩多少已付清林额度，不超过还没清的森林格数。
 *
 * 在建的换环岛工程取消时要收回整块占地的额度，所以上限里另外留出这部分，不然没用过额度的玩家
 * 也会被少退钱。
 */
function computeNextPaidForestCredit(params: {
  isBaselineRebuild: boolean;
  prevCredit: number;
  creditUsed: number;
  extraPaidForest: number;
  clearedForestCount: number;
  conversionCredit: number;
  terrain: SimTerrainView | undefined;
}): number {
  const remainingForest =
    params.terrain !== undefined
      ? Math.max(0, countTerrainForestTiles(params.terrain) - params.clearedForestCount)
      : MAP_TILE_COUNT;
  const maxCredit = Math.min(MAP_TILE_COUNT, remainingForest + params.conversionCredit);
  if (params.isBaselineRebuild) {
    return clampInt(params.prevCredit, 0, maxCredit);
  }
  return clampInt(params.prevCredit - params.creditUsed + params.extraPaidForest, 0, maxCredit);
}

/** 这一批清了多少森林：上报并收费的格数、其中最多几格算单独清林，和剩下的已付额度。 */
interface ForestClearing {
  readonly effectiveClearedForestTiles: number;
  readonly maxIndependentClearedTiles: number;
  readonly clearForestCostFloor: number;
  readonly nextPaidForestCredit: number;
}

/**
 * 这一批压到的森林先由已付额度抵，抵不完的才必须由这一批付；付过的里面，多出必付的部分都可以是
 * 单独清林。
 */
function reconcileForestClearing(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
): ForestClearing {
  const uncoveredCount = core.uncoveredForestTiles?.size ?? 0;
  const prevPaidForestCredit = params.isBaselineRebuild ? 0 : core.paidForestCredit.value;
  const requiredForestTiles = Math.max(0, uncoveredCount - prevPaidForestCredit);
  const effectiveClearedForestTiles = computeEffectiveClearedForestTiles(
    params.changes.clearedForestTiles,
    requiredForestTiles,
    params.terrain,
  );
  const paidForUncovered = Math.min(effectiveClearedForestTiles, uncoveredCount);
  const creditUsed = params.isBaselineRebuild
    ? 0
    : Math.min(prevPaidForestCredit, uncoveredCount - paidForUncovered);
  if (core.uncoveredForestTiles) {
    for (const tile of core.uncoveredForestTiles) {
      core.clearedForestSet.add(tile);
    }
  }
  const nextPaidForestCredit = computeNextPaidForestCredit({
    isBaselineRebuild: params.isBaselineRebuild ?? false,
    prevCredit: core.paidForestCredit.value,
    creditUsed,
    extraPaidForest: effectiveClearedForestTiles - paidForUncovered,
    clearedForestCount: core.clearedForestSet.size,
    conversionCredit: sumConversionForestCredit(core.constructionsMap, params.config),
    terrain: params.terrain,
  });
  return {
    effectiveClearedForestTiles,
    maxIndependentClearedTiles: Math.max(0, effectiveClearedForestTiles - requiredForestTiles),
    clearForestCostFloor: effectiveClearedForestTiles * params.config.money.clearForestPerTile,
    nextPaidForestCredit,
  };
}

function buildForestCostMap(
  uncoveredForestById: ReadonlyMap<number, number>,
  perForestTile: number,
): Map<number, number> {
  const map = new Map<number, number>();
  for (const [id, tiles] of uncoveredForestById.entries()) {
    const cost = tiles * perForestTile;
    if (cost > 0) {
      map.set(id, cost);
    }
  }
  return map;
}

interface BatchZoneInfo {
  readonly zoneResult: AppliedZoneChanges;
  readonly newlyZonedForestTiles: number;
}

/** 各对象和森林这一批花掉的钱，等着分到上报的工程里；还有核对工程时才算得出的造价下限。 */
function collectUnallocatedCosts(
  { infra, lines, ...core }: CoreEntityApplyResult,
  { zoneResult }: BatchZoneInfo,
  forest: ForestClearing,
  config: BalanceConfig,
) {
  const perForestTile = config.money.clearForestPerTile;
  return {
    remainingBuildCostByObjectId: mergeCostMaps(
      core.facilityBuildCostById,
      infra.infraBuildCostById,
      lines.buildCostById,
    ),
    remainingUpgradeCostByObjectId: mergeCostMaps(
      core.facilityUpgradeCostById,
      lines.upgradeCostById,
    ),
    remainingForestCost: { value: forest.clearForestCostFloor },
    remainingBuildForestCostById: mergeCostMaps(
      buildForestCostMap(infra.infraUncoveredForestById, perForestTile),
      buildForestCostMap(core.facilityUncoveredForestById, perForestTile),
    ),
    remainingIndependentClearForestCost: {
      value: forest.maxIndependentClearedTiles * perForestTile,
    },
    remainingZoneBuildCost: { value: Math.max(0, zoneResult.zoningBuildCostFloor) },
    roadUpgradeCostFloor: { value: 0 },
    intersectionCostFloor: { value: 0 },
  };
}

/** 核对工程以后才知道的造价下限、已付清林费和这一批开的划区撤销窗口。 */
interface ConstructionOutcome {
  readonly clearForestCostFloor: number;
  readonly roadUpgradeCostFloor: number;
  readonly intersectionCostFloor: number;
  readonly nextPaidForestCredit: number;
  readonly openedZoneUndoWindowId: number | undefined;
}

/** 换路口不清林也不占对象，核对它时还不用知道这一批清了多少森林。 */
const NO_FOREST_CLEARING: ForestClearing = {
  effectiveClearedForestTiles: 0,
  maxIndependentClearedTiles: 0,
  clearForestCostFloor: 0,
  nextPaidForestCredit: 0,
};

/**
 * 核对这一批的换路口工程，返回造价下限，并把换环岛带来的清林额度记进已付额度。
 *
 * 要在清林对账以前做：玩家可能在同一批里先换环岛、换回来，再在清掉森林的格子上动工。
 */
function applyIntersectionConversions(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
  createContext: (forest: ForestClearing) => ConstructionsUpsertContext,
  clips: ClipCollector,
): number {
  const { changes, config } = params;
  const creditBefore = sumConversionForestCredit(core.constructionsMap, config);
  const ctx = createContext(NO_FOREST_CLEARING);
  applyConstructionsUpsert(
    changes.constructionsUpsert.filter(isIntersectionConversion),
    ctx,
    clips,
  );
  if (!params.isBaselineRebuild) {
    const creditAfter = sumConversionForestCredit(core.constructionsMap, config);
    core.paidForestCredit.value += creditAfter - creditBefore;
  }
  return ctx.intersectionCostFloor.value;
}

/**
 * 重建基线时分区取自完整存档：每个仍有森林的刷子分区格都已在划区时付过清森林费，
 * 在建的换环岛工程也各付过一整块占地的清林费，已付清林费至少等于这些格数
 * （本批长楼清掉的森林格除外）。
 */
function restoreBaselineForestCredit(
  params: EntityChangesParams,
  zoneResult: AppliedZoneChanges,
  core: CoreEntityApplyResult,
): void {
  if (!params.terrain || !params.isBaselineRebuild) return;
  const zonedForestTiles = countBrushZoneForestTiles(
    zoneResult.zoneGrid,
    params.terrain,
    (tile) => core.clearedForestSet.has(tile) || (core.uncoveredForestTiles?.has(tile) ?? false),
  );
  core.paidForestCredit.value = Math.max(
    core.paidForestCredit.value,
    zonedForestTiles + sumConversionForestCredit(core.constructionsMap, params.config),
  );
}

function applyConstructionsAfterBuildings(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
  buildings: readonly SyncBuilding[],
  zoneInfo: BatchZoneInfo,
  clips: ClipCollector,
): ConstructionOutcome {
  const isBaselineRebuild = params.isBaselineRebuild ?? false;
  const batchZoneUndoDiff: BatchZoneUndoDiff = {
    runs: isBaselineRebuild ? [] : computeZoneDiffRuns(zoneInfo.zoneResult, core.consumedUndoTiles),
    forestTilesPaid: zoneInfo.newlyZonedForestTiles,
    openedWindowId: undefined,
  };
  const { occupancy, overpasses, infraUncoveredForestById } = core.infra;
  const createContext = (forest: ForestClearing): ConstructionsUpsertContext => ({
    ...core,
    ...collectUnallocatedCosts(core, zoneInfo, forest, params.config),
    ...{ occupancy, overpasses, infraUncoveredForestById },
    batchZoneUndoDiff,
    isBaselineRebuild,
    buildingsMap: indexById(buildings),
    vacatingBuildings: buildings.filter((b) => b.status === 'vacating'),
    effectiveClearedForestTiles: forest.effectiveClearedForestTiles,
    cityLevel: params.levelIdx + 1,
    terrain: params.terrain,
    windowStart: params.windowStart,
    serverNow: params.serverNow,
    adSpeedups: params.adSpeedups,
    config: params.config,
  });
  const intersectionCostFloor = applyIntersectionConversions(params, core, createContext, clips);
  restoreBaselineForestCredit(params, zoneInfo.zoneResult, core);
  const forest = reconcileForestClearing(params, core);
  const upsertCtx = createContext(forest);
  const works = params.changes.constructionsUpsert.filter(
    (work) => !isIntersectionConversion(work),
  );
  applyConstructionsUpsert(works, upsertCtx, clips);
  return {
    clearForestCostFloor: forest.clearForestCostFloor,
    roadUpgradeCostFloor: upsertCtx.roadUpgradeCostFloor.value,
    intersectionCostFloor,
    nextPaidForestCredit: forest.nextPaidForestCredit,
    openedZoneUndoWindowId: batchZoneUndoDiff.openedWindowId,
  };
}

function sortedByConstructionId<T extends { readonly constructionId: number }>(
  map: ReadonlyMap<number, T>,
): T[] {
  return [...map.values()].sort((a, b) => a.constructionId - b.constructionId);
}

function finalizeAllEntityChanges(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
  zoneResult: AppliedZoneChanges,
  buildings: SyncBuilding[],
  outcome: ConstructionOutcome,
): Pick<EntityChangesResult, 'nextVerifiedState' | 'buildCostFloor' | 'validCancelRefund'> {
  const { infra, objects, objectsMap, constructionsMap, linesMap, upgradeRollbacksMap } = core;
  const { config, serverNow, budgetByService } = params;
  pruneOrphanedFacilityUpgradeRollbacks(
    upgradeRollbacksMap,
    constructionsMap,
    objectsMap,
    serverNow,
  );
  pruneFinishedIntersectionConversions(constructionsMap, serverNow);
  settleVerifiedLines(linesMap, { objectsMap, constructionsMap, serverNow });
  core.heldUpgrades.restoreOriginals();
  const transitLines = sortedValuesById(linesMap);
  const buildCostFloor =
    zoneResult.zoningBuildCostFloor +
    infra.infraBuildCostFloor +
    core.facilityBuildCostFloor +
    core.lines.costFloor +
    outcome.roadUpgradeCostFloor +
    outcome.intersectionCostFloor +
    outcome.clearForestCostFloor;
  const { zoneTileCounts } = zoneResult;
  const entities = {
    ...{ buildings, objects, roads: sortedValuesById(infra.roadsMap), rails: infra.rails },
    constructions: sortedValuesById(constructionsMap),
  };
  const nextVerifiedState = buildNextVerifiedSnapshot(params.baseState, params.nextSyncSeq, {
    ...entities,
    configVersion: config.version,
    zonePatches: zoneResult.zonePatches,
    transitLines,
    workLedgers: core.ledgers.exportNeeded(serverNow),
    totals: computeNextTotals(
      { ...entities, lines: transitLines, zoneTileCounts, budgetByService, serverNow },
      config,
    ),
    clearedForestRuns: encodeTileSetToClearedForestRuns(core.clearedForestSet),
    paidForestCredit: outcome.nextPaidForestCredit,
    zoneUndoWindows: sortedByConstructionId(core.zoneUndoWindowsMap),
    facilityUpgradeRollbacks: sortedByConstructionId(upgradeRollbacksMap),
  });
  return { nextVerifiedState, buildCostFloor, validCancelRefund: core.validCancelRefund };
}

/** 新划在未清森林上的分区预付清林费：计入费用下限，并记入已付清林费供后续长楼清树抵扣。 */
function prepayZoneForest(
  params: EntityChangesParams,
  zoneResult: AppliedZoneChanges,
  core: CoreEntityApplyResult,
): number {
  if (!params.terrain || params.isBaselineRebuild) return 0;
  const tiles = countNewlyZonedForestTiles(
    zoneResult.prevZoneGrid,
    zoneResult.zoneGrid,
    params.terrain,
    core.clearedForestSet,
  );
  zoneResult.zoningBuildCostFloor += tiles * params.config.money.clearForestPerTile;
  core.paidForestCredit.value += tiles;
  return tiles;
}

function applyVerifiedBuildings(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
  zoneResult: AppliedZoneChanges,
  clips: ClipCollector,
): { buildings: SyncBuilding[]; hasAgriTechPark: boolean } {
  const { config, levelIdx } = params;
  const hasAgriTechPark = hasActiveAgriTechPark(core.objects);
  const upserted = applyBuildingChanges(
    params.baseState.buildings,
    params.changes,
    {
      levelIdx,
      hasAgriTechPark,
      terrain: params.terrain,
      windowStart: params.windowStart,
      serverNow: params.serverNow,
      config,
      zoneGrid: zoneResult.zoneGrid,
      densityGrid: zoneResult.densityGrid,
      clearedForestSet: core.clearedForestSet,
      isBaselineRebuild: params.isBaselineRebuild ?? false,
      constructionsMap: core.constructionsMap,
      rolledBackCreatedZoneByTile: core.rolledBackCreatedZoneByTile,
      rolledBackMaxDensityByTile: core.rolledBackMaxDensityByTile,
      requiredForestOut: core.uncoveredForestTiles,
    },
    clips,
  );
  const capCtx = { levelIdx, objects: core.objects, config };
  const educated = capCityEducation(upserted, capCtx, clips);
  return { buildings: capCityJobsByEducation(educated, capCtx, clips), hasAgriTechPark };
}

/** 核对并写入一批改动。 */
export function applyAllEntityChanges(
  reported: EntityChangesParams,
  clips: ClipCollector,
): EntityChangesResult {
  const { baseState, config, terrain } = reported;
  const params: EntityChangesParams = {
    ...reported,
    changes: dropReusedIds(reported.changes, baseState, clips),
  };
  const zoneResult = applyZonePatches(
    baseState.zonePatches,
    sanitizeIncomingZonePatches(
      params.changes.zonePatches,
      { levelIdx: params.levelIdx, terrain },
      clips,
    ),
    config,
  );
  if (zoneResult.truncated) clips.add('ZONE_PATCH_LIMIT_EXCEEDED');
  const core = applyInfraFacilitiesAndLines(params, zoneResult, clips);
  if (core.waivedRezoneCost > 0) {
    zoneResult.zoningBuildCostFloor = Math.max(
      0,
      zoneResult.zoningBuildCostFloor - core.waivedRezoneCost,
    );
  }
  const newlyZonedForestTiles = prepayZoneForest(params, zoneResult, core);
  const { buildings, hasAgriTechPark } = applyVerifiedBuildings(params, core, zoneResult, clips);
  const outcome = applyConstructionsAfterBuildings(
    params,
    core,
    buildings,
    { zoneResult, newlyZonedForestTiles },
    clips,
  );
  const { clearedForestSet } = core;
  const { zoneGrid } = zoneResult;
  const { nextPaidForestCredit: paidForestCredit, openedZoneUndoWindowId } = outcome;
  return {
    ...finalizeAllEntityChanges(params, core, zoneResult, buildings, outcome),
    hasAgriTechPark,
    waivableZoneForestTiles: countWaivableZoneForestTiles(
      { newlyZonedForestTiles, paidForestCredit, zoneGrid, clearedForestSet },
      terrain,
    ),
    openedZoneUndoWindowId,
  };
}
