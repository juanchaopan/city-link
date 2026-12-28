/** 服务端核对并写入设施改动：拆除、新建、换厂升级、完工时刻，以及造价和要清的森林。 */

import type {
  Climate,
  SyncBuilding,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { createFacilityTerrainBatchCache, normalizeTransportHubSubtype } from './facility-catalog';
import type { FacilityFootprintRect } from './facility-catalog';
import { isObjectOperational } from './sync-costs';
import {
  classifyFacilityMutation,
  computeFacilityMutationCost,
  computeFacilityMutationDurationSec,
  MAX_INCOMING_FACILITY_BRUSH_TILES,
  validateFacilityUpsertAllowed,
} from './sync-facility-verify';
import type { FacilityMutationKind } from './sync-facility-verify';
import {
  collectNewFacilityForestTiles,
  markRemovedFacilityForestCleared,
} from './sync-road-verify';
import {
  createLazyRailLayout,
  isStationUpsertAllowed,
  normalizeStationSubtype,
} from './sync-station-verify';
import {
  addCostById,
  computeMinFinishAt,
  deleteConstructionsForObject,
  MAP_GRID_SIZE,
  MAP_TILE_COUNT,
  MS_PER_SEC,
  resolveVerifiedStartedAt,
  sortedValuesById,
} from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import type { SimTerrainView } from './terrain-view';

const MAX_ROLLBACK_CLEARED_FOREST_TILES = 128;

/** 换厂或升级前后的规格，取消时用来退回原样。 */
export interface VerifiedFacilityUpgradeMeta {
  readonly fromSubtype: string;
  readonly fromLevel: number;
  readonly fromAnchorX: number;
  readonly fromAnchorY: number;
  readonly fromWidth: number;
  readonly fromDepth: number;
  readonly toLevel: number;
  readonly targetRect: FacilityFootprintRect;
  readonly durationSec: number;
  readonly clearedForestTiles: readonly number[];
}

/** 核对一批设施改动所需的城市状态。 */
export interface FacilityApplyParams {
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: ReadonlyMap<number, SyncRoadSegment>;
  railsMap: ReadonlyMap<number, SyncRailSegment>;
  zoneGrid: Uint8Array;
  existingBuildings: readonly SyncBuilding[];
  constructionsMap: Map<number, SyncConstruction>;
  changes: SyncChanges;
  levelIdx: number;
  cityClimate: Climate | undefined;
  isBaselineRebuild: boolean;
  windowStart: number;
  serverNow: number;
  objectSpeedupSec: Map<number, number>;
  terrain: SimTerrainView | undefined;
  preExistingCovered: ReadonlySet<number> | undefined;
  clearedForestSet: Set<number>;
  requiredForestOut: Set<number> | undefined;
  allowedBorderStationTiles?: ReadonlySet<number>;
  config: BalanceConfig;
}

/** 一批设施改动核对后的结果。 */
export interface FacilityApplyResult {
  objects: SyncFacilityObject[];
  objectsMap: Map<number, SyncFacilityObject>;
  facilityBuildCostFloor: number;
  facilityBuildCostById: Map<number, number>;
  facilityUpgradeCostById: Map<number, number>;
  facilityUpgradeMetaById: Map<number, VerifiedFacilityUpgradeMeta>;
  facilityUncoveredForestById: Map<number, number>;
}

function fillFacilityOccupancyRect(
  occupancy: Uint32Array,
  rect: FacilityFootprintRect,
  value: number,
  matchId?: number,
): void {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * MAP_GRID_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      const idx = row + rect.anchorX + dx;
      if (idx < 0 || idx >= MAP_TILE_COUNT) continue;
      if (matchId === undefined || occupancy[idx] === matchId) {
        occupancy[idx] = value;
      }
    }
  }
}

function buildFacilityOccupancyGrid(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
): Uint32Array {
  const occupancy = new Uint32Array(MAP_TILE_COUNT);
  for (const obj of objectsMap.values()) {
    fillFacilityOccupancyRect(occupancy, obj, obj.id);
  }
  return occupancy;
}

function collectBaselineUpgradingIds(params: FacilityApplyParams): ReadonlySet<number> | undefined {
  if (!params.isBaselineRebuild) return undefined;
  const ids = new Set<number>();
  for (const c of params.changes.constructionsUpsert) {
    if (c.kind === 'upgrade' && c.toLevel >= 1 && c.toLevel <= 3) {
      ids.add(c.objectId);
    }
  }
  return ids;
}

function removeFacilities(params: FacilityApplyParams): void {
  for (const id of params.changes.objectsRemove) {
    const removed = params.objectsMap.get(id);
    if (removed) {
      markRemovedFacilityForestCleared(removed, params.terrain, params.clearedForestSet);
    }
    params.objectsMap.delete(id);
    deleteConstructionsForObject(params.constructionsMap, id);
  }
}

function trackFacilityUncoveredForest(
  params: FacilityApplyParams,
  targetObj: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  facilityUncoveredForestById: Map<number, number>,
): number[] {
  if (!params.terrain || !params.preExistingCovered || !params.requiredForestOut) return [];
  const added = new Set<number>();
  collectNewFacilityForestTiles(targetObj, prev, params.preExistingCovered, params.terrain, added);
  const newlyAdded: number[] = [];
  for (const tile of added) {
    if (!params.requiredForestOut.has(tile)) {
      params.requiredForestOut.add(tile);
      newlyAdded.push(tile);
    }
  }
  if (newlyAdded.length > 1) {
    newlyAdded.sort((a, b) => a - b);
  }
  addCostById(facilityUncoveredForestById, targetObj.id, newlyAdded.length);
  return newlyAdded;
}

function isPlantReplacementMutation(mutation: Exclude<FacilityMutationKind, 'rejected'>): boolean {
  return mutation === 'upgrade' || mutation === 'downgrade' || mutation === 'replace_kind';
}

function isBrushFacilityKind(kind: SyncFacilityObject['kind']): boolean {
  return kind === 'park' || kind === 'waste_site';
}

function updateFacilityOccupancyAfterVerify(
  occupancy: Uint32Array,
  prev: SyncFacilityObject | undefined,
  raw: SyncFacilityObject,
  verified: SyncFacilityObject,
): void {
  if (prev) {
    fillFacilityOccupancyRect(occupancy, prev, 0, prev.id);
  }
  fillFacilityOccupancyRect(occupancy, verified, verified.id);
  if (verified.status === 'upgrading') {
    fillFacilityOccupancyRect(occupancy, raw, verified.id);
  }
}

function settleAcceptedFacilityOutcome(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  outcome: VerifiedFacilityOutcome,
  params: FacilityApplyParams,
  acc: {
    facilityBuildCostById: Map<number, number>;
    facilityUpgradeCostById: Map<number, number>;
    facilityUpgradeMetaById: Map<number, VerifiedFacilityUpgradeMeta>;
    facilityUncoveredForestById: Map<number, number>;
    facilityOccupancy: Uint32Array | undefined;
  },
): void {
  if (outcome.mutation === 'morphed') {
    deleteConstructionsForObject(params.constructionsMap, outcome.verified.id);
  } else if (outcome.consumedConstructionId !== undefined) {
    const consumed = params.constructionsMap.get(outcome.consumedConstructionId);
    if (!consumed || params.serverNow > consumed.undoUntil) {
      params.constructionsMap.delete(outcome.consumedConstructionId);
    }
  }
  const clearedForestTiles = trackFacilityUncoveredForest(
    params,
    raw,
    prev,
    acc.facilityUncoveredForestById,
  );
  if (isPlantReplacementMutation(outcome.mutation) && prev !== undefined) {
    addCostById(acc.facilityUpgradeCostById, outcome.verified.id, outcome.buildCost);
    acc.facilityUpgradeMetaById.set(outcome.verified.id, {
      fromSubtype: prev.subtype,
      fromLevel: prev.level,
      fromAnchorX: prev.anchorX,
      fromAnchorY: prev.anchorY,
      fromWidth: prev.width,
      fromDepth: prev.depth,
      toLevel: raw.level,
      targetRect: {
        anchorX: raw.anchorX,
        anchorY: raw.anchorY,
        width: raw.width,
        depth: raw.depth,
      },
      durationSec: outcome.durationSec,
      clearedForestTiles: clearedForestTiles.slice(0, MAX_ROLLBACK_CLEARED_FOREST_TILES),
    });
  } else {
    addCostById(acc.facilityBuildCostById, outcome.verified.id, outcome.buildCost);
  }
  if (acc.facilityOccupancy) {
    updateFacilityOccupancyAfterVerify(acc.facilityOccupancy, prev, raw, outcome.verified);
  }
  params.objectsMap.set(outcome.verified.id, outcome.verified);
}

function tryReserveBrushTileBudget(
  raw: SyncFacilityObject,
  budget: { used: number; max: number },
  clips: ClipCollector,
): boolean {
  if (!isBrushFacilityKind(raw.kind)) return true;
  const area = Math.max(0, raw.width) * Math.max(0, raw.depth);
  if (budget.used + area > budget.max) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  budget.used += area;
  return true;
}

function createFacilityBatchContext(params: FacilityApplyParams) {
  const hasUpserts = params.changes.objectsUpsert.length > 0;
  const facilityOccupancy = hasUpserts ? buildFacilityOccupancyGrid(params.objectsMap) : undefined;
  const terrainBatchCache =
    hasUpserts && params.terrain ? createFacilityTerrainBatchCache() : undefined;
  const baselineUpgradingIds = hasUpserts ? collectBaselineUpgradingIds(params) : undefined;
  return {
    acc: {
      facilityBuildCostById: new Map<number, number>(),
      facilityUpgradeCostById: new Map<number, number>(),
      facilityUpgradeMetaById: new Map<number, VerifiedFacilityUpgradeMeta>(),
      facilityUncoveredForestById: new Map<number, number>(),
      facilityOccupancy,
    },
    baselineUpgradingIds,
    brushBudget: {
      used: 0,
      max: params.isBaselineRebuild ? MAP_TILE_COUNT : MAX_INCOMING_FACILITY_BRUSH_TILES,
    },
    verifyCtx: {
      ...params,
      ...(terrainBatchCache ? { terrainBatchCache } : {}),
      ...(facilityOccupancy ? { facilityOccupancy } : {}),
    },
    stationCtx: {
      cityLevel: params.levelIdx + 1,
      terrain: params.terrain,
      config: params.config,
      getRailLayout: createLazyRailLayout(params.railsMap),
      allowedBorderStationTiles: params.allowedBorderStationTiles,
    },
  };
}

/** 先拆后建地核对一批设施改动，写入通过的部分。 */
export function applyFacilityChanges(
  params: FacilityApplyParams,
  clips: ClipCollector,
): FacilityApplyResult {
  const { objectsMap } = params;
  removeFacilities(params);
  let facilityBuildCostFloor = 0;
  const { acc, baselineUpgradingIds, brushBudget, verifyCtx, stationCtx } =
    createFacilityBatchContext(params);

  for (const reported of params.changes.objectsUpsert) {
    const raw = normalizeStationSubtype(reported);
    const prev = objectsMap.get(raw.id);
    const mutation = classifyFacilityMutation(raw, prev, params.config);
    if (mutation === 'rejected') {
      clips.add('FACILITY_REJECTED');
      continue;
    }
    if (!tryReserveBrushTileBudget(raw, brushBudget, clips)) continue;
    if (!validateFacilityUpsertAllowed(raw, verifyCtx, clips, mutation)) continue;
    if (!isStationUpsertAllowed(raw, prev, mutation, stationCtx, clips)) continue;
    const outcome = verifySingleFacility(
      raw,
      prev,
      mutation,
      { ...params, isBaselineUpgrading: baselineUpgradingIds?.has(raw.id) ?? false },
      clips,
    );
    facilityBuildCostFloor += outcome.buildCost;
    settleAcceptedFacilityOutcome(raw, prev, outcome, params, acc);
  }

  return {
    objects: sortedValuesById(objectsMap),
    objectsMap,
    facilityBuildCostFloor,
    facilityBuildCostById: acc.facilityBuildCostById,
    facilityUpgradeCostById: acc.facilityUpgradeCostById,
    facilityUpgradeMetaById: acc.facilityUpgradeMetaById,
    facilityUncoveredForestById: acc.facilityUncoveredForestById,
  };
}

interface FacilityCompletionResult {
  readonly status: SyncFacilityObject['status'];
  readonly finishAt: number;
  readonly keepPrevSpec: boolean;
}

function resolvePrematureUpgrade(
  rawStatus: SyncFacilityObject['status'],
  finishAt: number,
  clips: ClipCollector,
): FacilityCompletionResult {
  if (rawStatus === 'active' || rawStatus === 'demolishing') {
    clips.add('PREMATURE_COMPLETION');
  }
  return { status: 'upgrading', finishAt, keepPrevSpec: true };
}

function isBaselineUpgradeCapableFacility(raw: SyncFacilityObject): boolean {
  if (raw.kind === 'utility_plant') return true;
  return (
    raw.kind === 'transport_facility' &&
    normalizeTransportHubSubtype(raw.subtype, raw.level) === 'domesticAirport'
  );
}

function resolvePrematureFacility(
  params: {
    raw: SyncFacilityObject;
    prev: SyncFacilityObject | undefined;
    mutation: Exclude<FacilityMutationKind, 'rejected'>;
    prevOperational: boolean;
    isBaselineUpgrading: boolean;
    finishAt: number;
  },
  clips: ClipCollector,
): FacilityCompletionResult {
  if (
    isPlantReplacementMutation(params.mutation) &&
    params.prev !== undefined &&
    params.prevOperational
  ) {
    return resolvePrematureUpgrade(params.raw.status, params.finishAt, clips);
  }
  if (
    params.isBaselineUpgrading &&
    isBaselineUpgradeCapableFacility(params.raw) &&
    params.raw.status === 'upgrading'
  ) {
    return { status: 'upgrading', finishAt: params.finishAt, keepPrevSpec: false };
  }
  if (isObjectOperational(params.raw.status)) {
    // 未到服务端认定完工时刻却上报任何生效状态（active / upgrading / demolishing），一律强制降回在建态。
    clips.add('PREMATURE_COMPLETION');
    return { status: 'constructing', finishAt: params.finishAt, keepPrevSpec: false };
  }
  return { status: params.raw.status, finishAt: params.finishAt, keepPrevSpec: false };
}

function resolveUnchangedOperationalStatus(
  prevStatus: SyncFacilityObject['status'],
  rawStatus: SyncFacilityObject['status'],
): SyncFacilityObject['status'] {
  if (rawStatus === 'demolishing') return 'demolishing';
  if (prevStatus === 'demolishing' && rawStatus === 'active') return 'active';
  return prevStatus;
}

function resolveOperationalFacilityShortcut(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: Exclude<FacilityMutationKind, 'rejected'>,
  finishAt: number,
): FacilityCompletionResult | undefined {
  if (!prev || !isObjectOperational(prev.status)) return undefined;
  if (isPlantReplacementMutation(mutation) && raw.status === 'upgrading') {
    return { status: 'upgrading', finishAt, keepPrevSpec: true };
  }
  return undefined;
}

function resolveFacilityCompletion(
  params: {
    raw: SyncFacilityObject;
    prev: SyncFacilityObject | undefined;
    mutation: Exclude<FacilityMutationKind, 'rejected'>;
    isBaselineUpgrading: boolean;
    startedAt: number;
    minFinishAt: number;
    serverNow: number;
  },
  clips: ClipCollector,
): FacilityCompletionResult {
  if (params.prev && isObjectOperational(params.prev.status) && params.mutation === 'unchanged') {
    return {
      status: resolveUnchangedOperationalStatus(params.prev.status, params.raw.status),
      finishAt: Math.max(params.startedAt, params.prev.finishAt),
      keepPrevSpec: false,
    };
  }
  let finishAt = params.raw.finishAt;
  if (finishAt < params.minFinishAt) {
    finishAt = params.minFinishAt;
    clips.add('FINISH_AT_CLAMPED');
  }
  const shortcut = resolveOperationalFacilityShortcut(
    params.raw,
    params.prev,
    params.mutation,
    finishAt,
  );
  if (shortcut) return shortcut;
  if (params.minFinishAt > params.serverNow) {
    const prevOperational = params.prev !== undefined && isObjectOperational(params.prev.status);
    return resolvePrematureFacility(
      {
        raw: params.raw,
        prev: params.prev,
        mutation: params.mutation,
        prevOperational,
        isBaselineUpgrading: params.isBaselineUpgrading,
        finishAt,
      },
      clips,
    );
  }
  const settledFinishAt =
    params.raw.status === 'active' && finishAt > params.serverNow
      ? Math.max(params.startedAt, params.minFinishAt)
      : finishAt;
  return { status: params.raw.status, finishAt: settledFinishAt, keepPrevSpec: false };
}

function isMatchingUpgradeConstruction(
  item: SyncConstruction,
  raw: SyncFacilityObject,
  prevLevel: number,
): boolean {
  return (
    item.objectId === raw.id &&
    item.kind === 'upgrade' &&
    item.fromLevel === prevLevel &&
    item.toLevel === raw.level
  );
}

function findPendingUpgradeConstruction(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
): SyncConstruction | undefined {
  if (prev?.status !== 'upgrading') return undefined;
  let matched: SyncConstruction | undefined;
  for (const item of constructionsMap.values()) {
    if (!isMatchingUpgradeConstruction(item, raw, prev.level)) continue;
    if (!matched || item.startedAt >= matched.startedAt) {
      matched = item;
    }
  }
  return matched;
}

interface SingleFacilityVerifyParams {
  constructionsMap: Map<number, SyncConstruction>;
  isBaselineUpgrading: boolean;
  windowStart: number;
  serverNow: number;
  objectSpeedupSec: Map<number, number>;
  config: BalanceConfig;
}

interface VerifiedFacilityOutcome {
  verified: SyncFacilityObject;
  buildCost: number;
  durationSec: number;
  mutation: Exclude<FacilityMutationKind, 'rejected'>;
  consumedConstructionId: number | undefined;
}

function resolveFacilityCostAndStart(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: Exclude<FacilityMutationKind, 'rejected'>,
  params: SingleFacilityVerifyParams,
  clips: ClipCollector,
): { activeUpgrade: SyncConstruction | undefined; buildCost: number; startedAt: number } {
  const activeUpgrade = isPlantReplacementMutation(mutation)
    ? findPendingUpgradeConstruction(params.constructionsMap, raw, prev)
    : undefined;
  const rawDeltaCost = computeFacilityMutationCost(raw, prev, mutation, params.config);
  const buildCost = activeUpgrade ? Math.max(0, rawDeltaCost - activeUpgrade.paid) : rawDeltaCost;
  const inheritedStart = mutation === 'unchanged' ? prev?.startedAt : activeUpgrade?.startedAt;
  const startedAt = resolveVerifiedStartedAt(
    raw.startedAt,
    inheritedStart,
    params.windowStart,
    params.serverNow,
    clips,
  );
  return { activeUpgrade, buildCost, startedAt };
}

function buildVerifiedFacilityObject(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  startedAt: number,
  completion: FacilityCompletionResult,
): SyncFacilityObject {
  const base = completion.keepPrevSpec && prev ? prev : raw;
  return {
    ...base,
    id: raw.id,
    startedAt,
    finishAt: completion.finishAt,
    status: completion.status,
  };
}

function verifySingleFacility(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: Exclude<FacilityMutationKind, 'rejected'>,
  params: SingleFacilityVerifyParams,
  clips: ClipCollector,
): VerifiedFacilityOutcome {
  const { activeUpgrade, buildCost, startedAt } = resolveFacilityCostAndStart(
    raw,
    prev,
    mutation,
    params,
    clips,
  );
  const speedupMs = (params.objectSpeedupSec.get(raw.id) ?? 0) * MS_PER_SEC;
  const durationSec = computeFacilityMutationDurationSec(raw, prev, mutation, params.config);
  const minFinishAt = computeMinFinishAt(startedAt, durationSec * MS_PER_SEC, speedupMs);
  const completion = resolveFacilityCompletion(
    {
      raw,
      prev,
      mutation,
      isBaselineUpgrading: params.isBaselineUpgrading,
      startedAt,
      minFinishAt,
      serverNow: params.serverNow,
    },
    clips,
  );
  return {
    verified: buildVerifiedFacilityObject(raw, prev, startedAt, completion),
    buildCost,
    durationSec,
    mutation,
    consumedConstructionId:
      activeUpgrade && !completion.keepPrevSpec ? activeUpgrade.id : undefined,
  };
}
