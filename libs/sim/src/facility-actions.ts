/**
 * 设施建造、公园/垃圾矩形刷子、水电燃气厂换等级与换种类、10 秒撤销、工地取消、推土机拆除与公共服务预算调整。
 *
 * 严格纯整数确定性实现，不直接读取系统时钟，所有时间戳由调用方传入；
 * 公园与垃圾处理用地统一以单源 `SyncFacilityObject` 存储，绝不重复写入 `zonePatches`。
 */

import type {
  BudgetByService,
  Climate,
  FacilityKind,
  PolicyTier,
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
} from '@city-link/protocol';
import { encodeZoneType } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import {
  getFacilitySpec,
  getTransportHubUniqueGroup,
  getUtilityResourceCategory,
  hasCentralParkEmptyLand,
  isFacilityClimateAllowed,
  isRectCenterCoveredByCircle,
  isTileCenterCoveredByCircle,
  normalizePublicServiceSubtype,
  normalizeTransportHubSubtype,
  normalizeUtilityPlantSubtype,
  validateFacilityTerrain,
} from './facility-catalog';
import type {
  FacilityFootprintRect,
  FacilitySpec,
  FacilityTerrainErrorCode,
  TransportHubUniqueGroup,
  UtilityResourceCategory,
} from './facility-catalog';
import { ceilDiv, clampInt, mulDivCeil, mulDivFloor } from './fixed-math';
import { countBuildingPopulation } from './road-geometry';
import type { BuildingStatusSnapshot } from './road-actions';
import type { TileRectInput } from './road-planner';
import { findRoundaboutCovering, hasRoundaboutOnTiles } from './roundabout-footprint';
import {
  collectBuildingJobAssignmentsSnapshot,
  computeBuildingUtilityUsage,
  ensureRoadGraphFresh,
  findRectRoadContact,
  getCachedRoadTileGraphLookup,
  getSortedBuildings,
  getSortedFacilities,
  isFacilityConnectedToRoad,
  ORTHO_DX,
  ORTHO_DY,
  queryNearestSourceFromContact,
  restoreBuildingUndoSnapshots,
  runMultiSourceRoadDijkstra,
} from './sim-helpers';
import type { RoadMultiSourceSeed, RoadTileGraphLookup } from './sim-helpers';
import {
  allocateObjectId,
  getRoadSegmentTiles,
  markBuildingDerivedDirty,
  markFacilityDerivedDirty,
  removeConstruction,
  removeFacility,
  setForestCleared,
  SIM_MAP_SIZE,
  upsertConstruction,
  upsertFacility,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { getFacilityBuildCost, isObjectOperational } from './sync-costs';
import { getTileCorners, hasForestAt, isFlatTile, isWaterAt, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { listRectTiles } from './transit-lines';
import { countBuildingAffectedPeople } from './zone-actions';

const MAX_FACILITY_BRUSH_DIM = 64;
const RESIDENTIAL_ZONE_CODE = encodeZoneType('residential');
const COMMERCIAL_ZONE_CODE = encodeZoneType('commercial');

/** 设施放置模式：新造、同种升级、同种降级（0 元不退款）、同资源换种类（全价全工期）。 */
export type PlaceFacilityMode = 'build' | 'upgrade_level' | 'downgrade_level' | 'replace_kind';

/** 定点放置设施输入参数。 */
export interface PlaceFacilityInput {
  readonly kind: 'public_service' | 'utility_plant' | 'reward_building' | 'transport_facility';
  readonly subtype: string;
  readonly level?: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly cityClimate: Climate;
}

/** 设施放置预览失败原因码。 */
export type PlaceFacilityErrorCode =
  | 'UNKNOWN_FACILITY'
  | 'LEVEL_LOCKED'
  | 'CLIMATE_LOCKED'
  | 'REWARD_ALREADY_BUILT'
  | 'HUB_LIMIT_REACHED'
  | 'NEEDS_ROAD_ADJACENCY'
  | 'TERRAIN_INVALID'
  | 'BLOCKED_BY_ROUNDABOUT'
  | 'BLOCKED_BY_ROAD_OR_RAIL'
  | 'BLOCKED_BY_FACILITY'
  | 'CENTRAL_PARK_NEEDS_EMPTY_LAND'
  | 'SAME_PLANT_AND_LEVEL'
  | 'PLANT_BUSY';

/** 设施操作执行失败原因码。 */
export type FacilityActionErrorCode =
  | PlaceFacilityErrorCode
  | 'NO_VALID_TILES'
  | 'INSUFFICIENT_FUNDS'
  | 'UNDO_EXPIRED'
  | 'UNDO_NOT_APPLICABLE'
  | 'CONSTRUCTION_NOT_FOUND'
  | 'CANNOT_CANCEL_DEMOLISH'
  | 'CONSTRUCTION_ALREADY_FINISHED'
  | 'FACILITY_NOT_FOUND'
  | 'FACILITY_NOT_DEMOLISHABLE';

/** 单次设施操作产出的同步增量包（不写 `zonePatches`）。 */
export interface FacilitySyncDelta {
  readonly moneyDelta: number;
  readonly expenseReported: number;
  readonly objectsUpsert: SyncFacilityObject[];
  readonly objectsRemove: number[];
  readonly buildingsUpsert: SyncBuilding[];
  readonly buildingsRemove: number[];
  readonly constructionsUpsert: SyncConstruction[];
  readonly cancelledConstructionIds: number[];
  readonly clearedForestTiles: number;
  readonly rolledBackForestTiles?: number;
}

/** 设施 10 秒撤销快照项。 */
export interface FacilityUndoSnapshot {
  readonly id: number;
  readonly existed: boolean;
  readonly previous?: SyncFacilityObject;
}

/** 设施建造 / 换厂 / 刷子 / 拆除的 10 秒全额撤销句柄。 */
export interface FacilityUndoRecord {
  readonly batchId: number;
  readonly actionKind: 'place_facility' | 'facility_brush' | 'demolish_facility';
  readonly startedAt: number;
  readonly undoUntil: number;
  readonly paid: number;
  readonly createdConstructionIds: readonly number[];
  readonly facilitySnapshots: readonly FacilityUndoSnapshot[];
  readonly buildingSnapshots: readonly BuildingStatusSnapshot[];
  readonly clearedForestTiles: readonly number[];
}

/** 定点放设施（公共服务 / 水电燃气厂 / 奖励建筑）只读预览。 */
export interface PlaceFacilityPreview {
  readonly valid: boolean;
  readonly canAfford: boolean;
  readonly canConfirm: boolean;
  readonly errorCode?: PlaceFacilityErrorCode;
  readonly terrainErrorCode?: FacilityTerrainErrorCode;
  readonly spec?: FacilitySpec;
  readonly mode: PlaceFacilityMode;
  readonly rect?: FacilityFootprintRect;
  readonly replacedFacilityId?: number;
  readonly isDowngradeNoRefund: boolean;
  readonly connectedToRoad: boolean;
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedBuildingCount: number;
  readonly expropriatedAffectedCount: number;
  readonly facilityCost: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly baseDurationSec: number;
  readonly forestDurationSec: number;
  readonly totalDurationSec: number;
}

/** 公园 / 垃圾处理用地矩形刷子输入。 */
export interface FacilityBrushInput {
  readonly kind: 'park' | 'waste_site';
  readonly rect: TileRectInput;
}

/** 刷子分解出的单个合法矩形设施块。 */
export interface PlannedFacilityBrushRect extends FacilityFootprintRect {
  readonly tileCount: number;
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly facilityCost: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly durationSec: number;
}

/** 公园 / 垃圾处理用地矩形刷子只读预览。 */
export interface FacilityBrushPreview {
  readonly kind: 'park' | 'waste_site';
  readonly valid: boolean;
  readonly unlocked: boolean;
  readonly requiredLevel: number;
  readonly canAfford: boolean;
  readonly canConfirm: boolean;
  readonly validTiles: readonly number[];
  readonly excludedTiles: readonly number[];
  readonly rectangles: readonly PlannedFacilityBrushRect[];
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedBuildingCount: number;
  readonly expropriatedAffectedCount: number;
  readonly facilityCost: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly dailyMaintenance: number;
  readonly wasteCapacityDelta: number;
  readonly maxDurationSec: number;
}

/** 推土机拆设施受影响范围统计。 */
export interface FacilityDemolishImpact {
  readonly facilityId: number;
  readonly kind: FacilityKind;
  readonly subtype: string;
  readonly affectedBuildingIds: readonly number[];
  readonly affectedBuildingCount: number;
  readonly affectedPopulation: number;
  readonly affectedZoneTileCount: number;
}

/** 推土机拆设施预览。 */
export interface FacilityDemolishPreview {
  readonly valid: boolean;
  readonly canAfford: true;
  readonly canConfirm: boolean;
  readonly errorCode?: 'FACILITY_NOT_FOUND' | 'FACILITY_NOT_DEMOLISHABLE';
  readonly totalCost: 0;
  readonly shortfall: 0;
  readonly undoWindowSec: number;
  readonly facility?: SyncFacilityObject;
  readonly impact?: FacilityDemolishImpact;
}

/** 设施动作失败统一返回。 */
export interface FacilityActionFailure {
  readonly ok: false;
  readonly errorCode: FacilityActionErrorCode;
  readonly terrainErrorCode?: FacilityTerrainErrorCode;
  readonly requiredLevel?: number;
  readonly requiredMoney?: number;
  readonly shortfall?: number;
}

/** 放置设施成功返回。 */
export interface CommitPlaceFacilitySuccess {
  readonly ok: true;
  readonly preview: PlaceFacilityPreview;
  readonly facilityId: number;
  readonly constructionId: number;
  readonly undoRecord: FacilityUndoRecord;
  readonly syncDelta: FacilitySyncDelta;
}

export type CommitPlaceFacilityResult = CommitPlaceFacilitySuccess | FacilityActionFailure;

/** 公园/垃圾刷子提交成功返回。 */
export interface CommitFacilityBrushSuccess {
  readonly ok: true;
  readonly preview: FacilityBrushPreview;
  readonly facilityIds: readonly number[];
  readonly constructionIds: readonly number[];
  readonly undoRecord: FacilityUndoRecord;
  readonly syncDelta: FacilitySyncDelta;
}

export type CommitFacilityBrushResult = CommitFacilityBrushSuccess | FacilityActionFailure;

/** 拆除设施提交成功返回。 */
export interface CommitFacilityDemolishSuccess {
  readonly ok: true;
  readonly facilityId: number;
  readonly constructionId: number;
  readonly undoUntil: number;
  readonly impact: FacilityDemolishImpact;
  readonly undoRecord: FacilityUndoRecord;
  readonly syncDelta: FacilitySyncDelta;
}

export type CommitFacilityDemolishResult = CommitFacilityDemolishSuccess | FacilityActionFailure;

/** 10 秒撤销成功返回。 */
export interface UndoFacilityActionSuccess {
  readonly ok: true;
  readonly refunded: number;
  readonly syncDelta: FacilitySyncDelta;
}

export type UndoFacilityActionResult = UndoFacilityActionSuccess | FacilityActionFailure;

/** 取消设施工地成功返回。 */
export interface CancelFacilityConstructionSuccess {
  readonly ok: true;
  readonly constructionId: number;
  readonly objectId: number;
  readonly refunded: number;
  readonly fullRefund: boolean;
  readonly syncDelta: FacilitySyncDelta;
}

export type CancelFacilityConstructionResult =
  CancelFacilityConstructionSuccess | FacilityActionFailure;

/** 公共服务四类预算分组键名。 */
export type PublicServiceBudgetGroup = keyof BudgetByService;

/** 调整公共服务预算结果（负资金允许，绝不自动降档）。 */
export interface SetPublicServiceBudgetResult {
  readonly ok: true;
  readonly group: PublicServiceBudgetGroup;
  readonly previousTier: PolicyTier;
  readonly nextTier: PolicyTier;
  readonly changed: boolean;
  readonly budgetByService: BudgetByService;
}

interface MutableFacilitySyncDelta {
  moneyDelta: number;
  expenseReported: number;
  objectsUpsert: SyncFacilityObject[];
  objectsRemove: number[];
  buildingsUpsert: SyncBuilding[];
  buildingsRemove: number[];
  constructionsUpsert: SyncConstruction[];
  cancelledConstructionIds: number[];
  clearedForestTiles: number;
  rolledBackForestTiles?: number;
}

function createEmptyDelta(): MutableFacilitySyncDelta {
  return {
    moneyDelta: 0,
    expenseReported: 0,
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    constructionsUpsert: [],
    cancelledConstructionIds: [],
    clearedForestTiles: 0,
  };
}

function rectsOverlap(a: FacilityFootprintRect, b: FacilityFootprintRect): boolean {
  return (
    a.anchorX < b.anchorX + b.width &&
    a.anchorX + a.width > b.anchorX &&
    a.anchorY < b.anchorY + b.depth &&
    a.anchorY + a.depth > b.anchorY
  );
}

function hasPendingUpgradeOverlap(
  state: CitySimState,
  rect: FacilityFootprintRect,
  ignoreFacilityId?: number,
): boolean {
  for (const pending of state.pendingFacilityUpgrades.values()) {
    if (ignoreFacilityId !== undefined && pending.facilityId === ignoreFacilityId) continue;
    const targetRect: FacilityFootprintRect = {
      anchorX: pending.toAnchorX,
      anchorY: pending.toAnchorY,
      width: pending.toWidth,
      depth: pending.toDepth,
    };
    if (rectsOverlap(rect, targetRect)) return true;
  }
  return false;
}

function makeInvalidPlacePreview(
  errorCode: PlaceFacilityErrorCode,
  extra: {
    spec?: FacilitySpec;
    rect?: FacilityFootprintRect;
    terrainErrorCode?: FacilityTerrainErrorCode;
  } = {},
): PlaceFacilityPreview {
  return {
    valid: false,
    canAfford: false,
    canConfirm: false,
    errorCode,
    ...(extra.terrainErrorCode ? { terrainErrorCode: extra.terrainErrorCode } : {}),
    ...(extra.spec ? { spec: extra.spec } : {}),
    mode: 'build',
    ...(extra.rect ? { rect: extra.rect } : {}),
    isDowngradeNoRefund: false,
    connectedToRoad: false,
    clearedForestTiles: [],
    expropriatedBuildingIds: [],
    expropriatedBuildingCount: 0,
    expropriatedAffectedCount: 0,
    facilityCost: 0,
    forestCost: 0,
    totalCost: 0,
    shortfall: 0,
    baseDurationSec: 0,
    forestDurationSec: 0,
    totalDurationSec: 0,
  };
}

function hasExistingReward(state: CitySimState, rewardId: string): boolean {
  for (const fac of state.facilities.values()) {
    if (fac.kind === 'reward_building' && fac.subtype === rewardId) return true;
  }
  return false;
}

/** 查找同唯一上限分组内已在场（非拆除中）的交通枢纽设施。 */
export function findExistingHubInGroup(
  state: CitySimState,
  group: TransportHubUniqueGroup,
): SyncFacilityObject | undefined {
  for (const fac of state.facilities.values()) {
    if (fac.kind !== 'transport_facility' || fac.status === 'demolishing') continue;
    const key = normalizeTransportHubSubtype(fac.subtype, fac.level);
    if (key && getTransportHubUniqueGroup(key) === group) {
      return fac;
    }
  }
  return undefined;
}

function isHubGroupLimitBlocked(
  state: CitySimState,
  spec: FacilitySpec,
  rect: FacilityFootprintRect,
): boolean {
  if (!spec.hubUniqueGroup) return false;
  const existing = findExistingHubInGroup(state, spec.hubUniqueGroup);
  if (!existing) return false;
  if (
    spec.canonicalSubtype === 'internationalAirport' &&
    normalizeTransportHubSubtype(existing.subtype, existing.level) === 'domesticAirport' &&
    rectsOverlap(rect, existing)
  ) {
    return false;
  }
  return true;
}

function hasRoadOrRailInRect(state: CitySimState, rect: FacilityFootprintRect): boolean {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      const idx = row + rect.anchorX + dx;
      if (
        (state.groundRoadGrid[idx] ?? 0) !== 0 ||
        (state.elevatedRoadGrid[idx] ?? 0) !== 0 ||
        (state.railGrid[idx] ?? 0) !== 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function collectOverlappingFacilityIds(state: CitySimState, rect: FacilityFootprintRect): number[] {
  const ids = new Set<number>();
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      const id = state.facilityGrid[row + rect.anchorX + dx] ?? 0;
      if (id !== 0) ids.add(id);
    }
  }
  return Array.from(ids).sort((a, b) => a - b);
}

interface ResolvedPlantMode {
  readonly ok: true;
  readonly mode: PlaceFacilityMode;
  readonly replacedFacilityId?: number;
  readonly facilityCost: number;
  readonly baseDurationSec: number;
  readonly isDowngradeNoRefund: boolean;
}

type PlantOverlapCheck =
  ResolvedPlantMode | { readonly ok: false; readonly errorCode: PlaceFacilityErrorCode };

function resolveUtilityReplacement(
  existing: SyncFacilityObject,
  spec: FacilitySpec,
  config: BalanceConfig,
): PlantOverlapCheck {
  if (existing.kind !== 'utility_plant') {
    return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
  }
  if (existing.status !== 'active') {
    return { ok: false, errorCode: 'PLANT_BUSY' };
  }
  const existingKey = normalizeUtilityPlantSubtype(existing.subtype);
  const targetKey = normalizeUtilityPlantSubtype(spec.canonicalSubtype);
  if (!existingKey || !targetKey) {
    return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
  }
  if (getUtilityResourceCategory(existingKey) !== getUtilityResourceCategory(targetKey)) {
    return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
  }
  if (existingKey === targetKey) {
    if (existing.level === spec.level) {
      return { ok: false, errorCode: 'SAME_PLANT_AND_LEVEL' };
    }
    if (spec.level > existing.level) {
      const fromCost = getFacilityBuildCost(existing, config);
      const diffCost = Math.max(0, spec.buildCost - fromCost);
      const durSec =
        spec.buildCost > 0
          ? mulDivCeil(spec.constructionSec, diffCost, spec.buildCost)
          : spec.constructionSec;
      return {
        ok: true,
        mode: 'upgrade_level',
        replacedFacilityId: existing.id,
        facilityCost: diffCost,
        baseDurationSec: durSec,
        isDowngradeNoRefund: false,
      };
    }
    return {
      ok: true,
      mode: 'downgrade_level',
      replacedFacilityId: existing.id,
      facilityCost: 0,
      baseDurationSec: spec.constructionSec,
      isDowngradeNoRefund: true,
    };
  }
  return {
    ok: true,
    mode: 'replace_kind',
    replacedFacilityId: existing.id,
    facilityCost: spec.buildCost,
    baseDurationSec: spec.constructionSec,
    isDowngradeNoRefund: false,
  };
}

function resolveHubAirportUpgrade(
  existing: SyncFacilityObject,
  spec: FacilitySpec,
  config: BalanceConfig,
): PlantOverlapCheck {
  if (
    existing.kind !== 'transport_facility' ||
    spec.canonicalSubtype !== 'internationalAirport' ||
    normalizeTransportHubSubtype(existing.subtype, existing.level) !== 'domesticAirport'
  ) {
    return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
  }
  if (existing.status !== 'active') {
    return { ok: false, errorCode: 'PLANT_BUSY' };
  }
  const fromCost = getFacilityBuildCost(existing, config);
  const diffCost = Math.max(0, spec.buildCost - fromCost);
  return {
    ok: true,
    mode: 'upgrade_level',
    replacedFacilityId: existing.id,
    facilityCost: diffCost,
    baseDurationSec: spec.constructionSec,
    isDowngradeNoRefund: false,
  };
}

function resolveFacilityOverlap(
  state: CitySimState,
  spec: FacilitySpec,
  rect: FacilityFootprintRect,
  config: BalanceConfig,
): PlantOverlapCheck {
  const overlapIds = collectOverlappingFacilityIds(state, rect);
  if (overlapIds.length === 0) {
    if (hasPendingUpgradeOverlap(state, rect)) {
      return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
    }
    return {
      ok: true,
      mode: 'build',
      facilityCost: spec.buildCost,
      baseDurationSec: spec.constructionSec,
      isDowngradeNoRefund: false,
    };
  }
  if (overlapIds.length > 1) {
    return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
  }
  const existing = state.facilities.get(overlapIds[0] ?? 0);
  if (!existing) return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
  if (hasPendingUpgradeOverlap(state, rect, existing.id)) {
    return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
  }
  if (spec.kind === 'utility_plant') {
    return resolveUtilityReplacement(existing, spec, config);
  }
  if (spec.kind === 'transport_facility') {
    return resolveHubAirportUpgrade(existing, spec, config);
  }
  return { ok: false, errorCode: 'BLOCKED_BY_FACILITY' };
}

function collectRectForestAndBuildings(
  state: CitySimState,
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
): { clearedForestTiles: number[]; expropriatedBuildingIds: number[]; affectedCount: number } {
  const clearedForestTiles: number[] = [];
  const buildingIdSet = new Set<number>();
  for (let dy = 0; dy < rect.depth; dy++) {
    const y = rect.anchorY + dy;
    const row = y * SIM_MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      const idx = row + rect.anchorX + dx;
      if (hasForestAt(terrain, state.clearedForestBits, idx)) {
        clearedForestTiles.push(idx);
      }
      const bId = state.buildingGrid[idx] ?? 0;
      if (bId !== 0) buildingIdSet.add(bId);
    }
  }
  const expropriatedBuildingIds = Array.from(buildingIdSet).sort((a, b) => a - b);
  let affectedCount = 0;
  for (const bId of expropriatedBuildingIds) {
    const b = state.buildings.get(bId);
    if (b) affectedCount += countBuildingAffectedPeople(b);
  }
  return { clearedForestTiles, expropriatedBuildingIds, affectedCount };
}

function checkPlaceSpecPrerequisites(
  state: CitySimState,
  input: PlaceFacilityInput,
  config: BalanceConfig,
):
  | { ok: true; spec: FacilitySpec; rect: FacilityFootprintRect }
  | { ok: false; preview: PlaceFacilityPreview } {
  const spec = getFacilitySpec(input.kind, input.subtype, input.level ?? 1, config);
  if (!spec?.footprint) {
    return { ok: false, preview: makeInvalidPlacePreview('UNKNOWN_FACILITY') };
  }
  const rect: FacilityFootprintRect = {
    anchorX: input.anchorX,
    anchorY: input.anchorY,
    width: spec.footprint.width,
    depth: spec.footprint.depth,
  };
  if (state.level < spec.unlockLevel) {
    return { ok: false, preview: makeInvalidPlacePreview('LEVEL_LOCKED', { spec, rect }) };
  }
  if (!isFacilityClimateAllowed(spec.climate, input.cityClimate)) {
    return { ok: false, preview: makeInvalidPlacePreview('CLIMATE_LOCKED', { spec, rect }) };
  }
  if (spec.kind === 'reward_building' && hasExistingReward(state, spec.canonicalSubtype)) {
    return { ok: false, preview: makeInvalidPlacePreview('REWARD_ALREADY_BUILT', { spec, rect }) };
  }
  if (isHubGroupLimitBlocked(state, spec, rect)) {
    return { ok: false, preview: makeInvalidPlacePreview('HUB_LIMIT_REACHED', { spec, rect }) };
  }
  return { ok: true, spec, rect };
}

/** 环岛放在路和空地要求之前判断：它的路也在占地里，先说环岛，玩家才知道换成红绿灯就能放。 */
function findPlaceObstacle(
  state: CitySimState,
  spec: FacilitySpec,
  rect: FacilityFootprintRect,
): PlaceFacilityErrorCode | undefined {
  if (hasRoundaboutOnTiles(state, listRectTiles(rect))) return 'BLOCKED_BY_ROUNDABOUT';
  if (!spec.allowExpropriate && !hasCentralParkEmptyLand(state, rect)) {
    return 'CENTRAL_PARK_NEEDS_EMPTY_LAND';
  }
  return hasRoadOrRailInRect(state, rect) ? 'BLOCKED_BY_ROAD_OR_RAIL' : undefined;
}

function buildValidPlacePreview(
  state: CitySimState,
  terrain: SimTerrainView,
  target: {
    readonly spec: FacilitySpec;
    readonly rect: FacilityFootprintRect;
    readonly overlap: ResolvedPlantMode;
  },
  config: BalanceConfig,
): PlaceFacilityPreview {
  const { spec, rect, overlap } = target;
  const { clearedForestTiles, expropriatedBuildingIds, affectedCount } =
    collectRectForestAndBuildings(state, terrain, rect);
  const forestCost = clearedForestTiles.length * config.money.clearForestPerTile;
  const forestDurationSec =
    clearedForestTiles.length * config.time.constructionSec.clearForestPerTile;
  const totalCost = overlap.facilityCost + forestCost;
  const rawDurationSec = overlap.baseDurationSec + forestDurationSec;
  const vacateSec = config.time.constructionSec.expropriateOrDisconnectVacate;
  const totalDurationSec =
    expropriatedBuildingIds.length > 0 ? Math.max(rawDurationSec, vacateSec) : rawDurationSec;
  const canAfford = totalCost === 0 || state.money >= totalCost;

  return {
    valid: true,
    canAfford,
    canConfirm: canAfford,
    spec,
    mode: overlap.mode,
    rect,
    ...(overlap.replacedFacilityId !== undefined
      ? { replacedFacilityId: overlap.replacedFacilityId }
      : {}),
    isDowngradeNoRefund: overlap.isDowngradeNoRefund,
    connectedToRoad: isFacilityConnectedToRoad(state, rect, config),
    clearedForestTiles,
    expropriatedBuildingIds,
    expropriatedBuildingCount: expropriatedBuildingIds.length,
    expropriatedAffectedCount: affectedCount,
    facilityCost: overlap.facilityCost,
    forestCost,
    totalCost,
    shortfall: canAfford ? 0 : totalCost - state.money,
    baseDurationSec: overlap.baseDurationSec,
    forestDurationSec,
    totalDurationSec,
  };
}

/** 预览定点放置公共服务、水电燃气厂（含换等级/换种类）或奖励建筑。 */
export function previewPlaceFacility(
  state: CitySimState,
  terrain: SimTerrainView,
  input: PlaceFacilityInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): PlaceFacilityPreview {
  const pre = checkPlaceSpecPrerequisites(state, input, config);
  if (!pre.ok) return pre.preview;
  const { spec, rect } = pre;

  const terrainRes = validateFacilityTerrain(terrain, rect, spec.terrainRule, config);
  if (!terrainRes.ok) {
    return makeInvalidPlacePreview('TERRAIN_INVALID', {
      spec,
      rect,
      ...(terrainRes.errorCode ? { terrainErrorCode: terrainRes.errorCode } : {}),
    });
  }
  ensureRoadGraphFresh(state, config);
  if (spec.requiresRoadAdjacency && !isFacilityConnectedToRoad(state, rect, config)) {
    return makeInvalidPlacePreview('NEEDS_ROAD_ADJACENCY', { spec, rect });
  }
  const obstacle = findPlaceObstacle(state, spec, rect);
  if (obstacle) return makeInvalidPlacePreview(obstacle, { spec, rect });
  const overlap = resolveFacilityOverlap(state, spec, rect, config);
  if (!overlap.ok) {
    return makeInvalidPlacePreview(overlap.errorCode, { spec, rect });
  }
  return buildValidPlacePreview(state, terrain, { spec, rect, overlap }, config);
}

function expropriateBuildings(
  state: CitySimState,
  buildingIds: readonly number[],
  nowMs: number,
  syncDelta: MutableFacilitySyncDelta,
): BuildingStatusSnapshot[] {
  const snapshots: BuildingStatusSnapshot[] = [];
  for (const bId of buildingIds) {
    const b = state.buildings.get(bId);
    if (!b) continue;
    snapshots.push({
      id: b.id,
      previousStatus: b.status,
      previousStatusSince: b.statusSince,
      previousResidentsByEdu: [...b.residentsByEdu],
      previousJobsByStars: [...b.jobsByStars],
      previousJobAssignments: collectBuildingJobAssignmentsSnapshot(state, b.id),
    });
    b.status = 'vacating';
    b.statusSince = nowMs;
    markBuildingDerivedDirty(state, b);
    syncDelta.buildingsUpsert.push({
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    });
  }
  return snapshots;
}

function clearFacilityForestTiles(
  state: CitySimState,
  tiles: readonly number[],
  syncDelta: MutableFacilitySyncDelta,
): number[] {
  const actuallyCleared: number[] = [];
  for (const tile of tiles) {
    if (setForestCleared(state, tile, true)) {
      actuallyCleared.push(tile);
    }
  }
  syncDelta.clearedForestTiles += actuallyCleared.length;
  return actuallyCleared;
}

function recordUpgradeConstructionAndMeta(
  state: CitySimState,
  previousSnapshot: SyncFacilityObject,
  preview: PlaceFacilityPreview,
  ctx: {
    nowMs: number;
    finishAt: number;
    undoUntil: number;
    actuallyCleared: readonly number[];
    syncDelta: MutableFacilitySyncDelta;
  },
): number {
  const spec = preview.spec;
  const rect = preview.rect;
  if (!spec || !rect) throw new Error('Expected spec and rect for upgrade/replace');
  const cId = allocateObjectId(state);
  const construction: SyncConstruction = {
    id: cId,
    objectId: previousSnapshot.id,
    kind: 'upgrade',
    fromLevel: previousSnapshot.level,
    toLevel: spec.level,
    paid: preview.totalCost,
    startedAt: ctx.nowMs,
    finishAt: ctx.finishAt,
    undoUntil: ctx.undoUntil,
  };
  upsertConstruction(state, construction);
  ctx.syncDelta.constructionsUpsert.push(construction);
  state.pendingFacilityUpgrades.set(cId, {
    constructionId: cId,
    facilityId: previousSnapshot.id,
    fromSubtype: previousSnapshot.subtype,
    fromLevel: previousSnapshot.level,
    fromAnchorX: previousSnapshot.anchorX,
    fromAnchorY: previousSnapshot.anchorY,
    fromWidth: previousSnapshot.width,
    fromDepth: previousSnapshot.depth,
    toSubtype: spec.canonicalSubtype,
    toLevel: spec.level,
    toAnchorX: rect.anchorX,
    toAnchorY: rect.anchorY,
    toWidth: rect.width,
    toDepth: rect.depth,
  });
  if (ctx.actuallyCleared.length > 0) {
    state.facilityConstructionForestMeta.set(cId, {
      clearedTiles: ctx.actuallyCleared,
      facilityOnlyCostFloor: preview.facilityCost,
    });
  }
  return cId;
}

function commitUpgradeOrReplacePlant(
  state: CitySimState,
  preview: PlaceFacilityPreview,
  ctx: {
    nowMs: number;
    finishAt: number;
    undoUntil: number;
    actuallyCleared: readonly number[];
    syncDelta: MutableFacilitySyncDelta;
  },
): { facilityId: number; constructionId: number; snapshot: FacilityUndoSnapshot } {
  const existing = state.facilities.get(preview.replacedFacilityId ?? 0);
  if (!existing) throw new Error('Expected existing facility for upgrade/replace');
  const spec = preview.spec;
  const rect = preview.rect;
  if (!spec || !rect) throw new Error('Expected spec and rect for upgrade/replace');
  const previousSnapshot: SyncFacilityObject = { ...existing };
  existing.status = 'upgrading';
  existing.startedAt = ctx.nowMs;
  existing.finishAt = ctx.finishAt;
  markFacilityDerivedDirty(state);
  ctx.syncDelta.objectsUpsert.push({
    id: existing.id,
    kind: spec.kind,
    subtype: spec.canonicalSubtype,
    level: spec.level,
    anchorX: rect.anchorX,
    anchorY: rect.anchorY,
    width: rect.width,
    depth: rect.depth,
    status: 'upgrading',
    startedAt: ctx.nowMs,
    finishAt: ctx.finishAt,
  });
  const cId = recordUpgradeConstructionAndMeta(state, previousSnapshot, preview, ctx);
  return {
    facilityId: existing.id,
    constructionId: cId,
    snapshot: { id: existing.id, existed: true, previous: previousSnapshot },
  };
}

function commitNewFixedFacility(
  state: CitySimState,
  preview: PlaceFacilityPreview,
  ctx: {
    nowMs: number;
    finishAt: number;
    undoUntil: number;
    actuallyCleared: readonly number[];
    syncDelta: MutableFacilitySyncDelta;
  },
): { facilityId: number; constructionId: number; snapshot: FacilityUndoSnapshot } {
  const spec = preview.spec;
  const rect = preview.rect;
  if (!spec || !rect) {
    throw new Error('Expected spec and rect for new facility');
  }
  const facId = allocateObjectId(state);
  const fac: SyncFacilityObject = {
    id: facId,
    kind: spec.kind,
    subtype: spec.canonicalSubtype,
    level: spec.level,
    anchorX: rect.anchorX,
    anchorY: rect.anchorY,
    width: rect.width,
    depth: rect.depth,
    status: 'constructing',
    startedAt: ctx.nowMs,
    finishAt: ctx.finishAt,
  };
  upsertFacility(state, fac);
  ctx.syncDelta.objectsUpsert.push(fac);

  const cId = allocateObjectId(state);
  const construction: SyncConstruction = {
    id: cId,
    objectId: facId,
    kind: 'build',
    fromLevel: 0,
    toLevel: spec.level,
    paid: preview.totalCost,
    startedAt: ctx.nowMs,
    finishAt: ctx.finishAt,
    undoUntil: ctx.undoUntil,
  };
  upsertConstruction(state, construction);
  ctx.syncDelta.constructionsUpsert.push(construction);
  if (ctx.actuallyCleared.length > 0) {
    state.facilityConstructionForestMeta.set(cId, {
      clearedTiles: ctx.actuallyCleared,
      facilityOnlyCostFloor: preview.facilityCost,
    });
  }
  return {
    facilityId: facId,
    constructionId: cId,
    snapshot: { id: facId, existed: false },
  };
}

function validatePlaceCommitFailure(
  preview: PlaceFacilityPreview,
): FacilityActionFailure | undefined {
  if (!preview.valid) {
    return {
      ok: false,
      errorCode: preview.errorCode ?? 'UNKNOWN_FACILITY',
      ...(preview.terrainErrorCode ? { terrainErrorCode: preview.terrainErrorCode } : {}),
      ...(preview.spec ? { requiredLevel: preview.spec.unlockLevel } : {}),
    };
  }
  if (!preview.canAfford) {
    return {
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: preview.totalCost,
      shortfall: preview.shortfall,
    };
  }
  return undefined;
}

/** 执行定点放置公共服务、水电燃气厂（含换等级/换种类）或奖励建筑。 */
export function commitPlaceFacility(
  state: CitySimState,
  terrain: SimTerrainView,
  input: PlaceFacilityInput,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitPlaceFacilityResult {
  const preview = previewPlaceFacility(state, terrain, input, config);
  const failure = validatePlaceCommitFailure(preview);
  if (failure) return failure;

  const syncDelta = createEmptyDelta();
  state.money -= preview.totalCost;
  syncDelta.moneyDelta = -preview.totalCost;
  syncDelta.expenseReported = preview.totalCost;

  const undoUntil = nowMs + config.time.operation.undoWindowSec * 1_000;
  const finishAt = nowMs + preview.totalDurationSec * 1_000;
  const actuallyCleared = clearFacilityForestTiles(state, preview.clearedForestTiles, syncDelta);
  const buildingSnapshots = expropriateBuildings(
    state,
    preview.expropriatedBuildingIds,
    nowMs,
    syncDelta,
  );
  const commitCtx = { nowMs, finishAt, undoUntil, actuallyCleared, syncDelta };
  const placed =
    preview.mode === 'build'
      ? commitNewFixedFacility(state, preview, commitCtx)
      : commitUpgradeOrReplacePlant(state, preview, commitCtx);

  const undoRecord: FacilityUndoRecord = {
    batchId: allocateObjectId(state),
    actionKind: 'place_facility',
    startedAt: nowMs,
    undoUntil,
    paid: preview.totalCost,
    createdConstructionIds: [placed.constructionId],
    facilitySnapshots: [placed.snapshot],
    buildingSnapshots,
    clearedForestTiles: actuallyCleared,
  };
  return {
    ok: true,
    preview,
    facilityId: placed.facilityId,
    constructionId: placed.constructionId,
    undoRecord,
    syncDelta,
  };
}

interface ClampedBrushBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly width: number;
  readonly depth: number;
}

function clampBrushRect(rect: TileRectInput, size: number): ClampedBrushBounds {
  const maxC = size - 1;
  const minX = clampInt(Math.min(rect.x0, rect.x1), 0, maxC);
  const maxX = clampInt(Math.max(rect.x0, rect.x1), 0, maxC);
  const minY = clampInt(Math.min(rect.y0, rect.y1), 0, maxC);
  const maxY = clampInt(Math.max(rect.y0, rect.y1), 0, maxC);
  return { minX, maxX, minY, maxY, width: maxX - minX + 1, depth: maxY - minY + 1 };
}

function buildPendingUpgradeOccupiedMask(state: CitySimState): Set<number> | null {
  if (state.pendingFacilityUpgrades.size === 0) return null;
  const tiles = new Set<number>();
  for (const p of state.pendingFacilityUpgrades.values()) {
    for (let dy = 0; dy < p.toDepth; dy++) {
      const row = (p.toAnchorY + dy) * SIM_MAP_SIZE;
      for (let dx = 0; dx < p.toWidth; dx++) {
        tiles.add(row + p.toAnchorX + dx);
      }
    }
  }
  return tiles;
}

function isTileBlockedByInfraOrFacility(state: CitySimState, idx: number): boolean {
  const hasRoad =
    (state.groundRoadGrid[idx] ?? 0) !== 0 || (state.elevatedRoadGrid[idx] ?? 0) !== 0;
  const hasRailOrFac = (state.railGrid[idx] ?? 0) !== 0 || (state.facilityGrid[idx] ?? 0) !== 0;
  return hasRoad || hasRailOrFac || findRoundaboutCovering(state, idx) !== undefined;
}

function isBrushTileValid(
  state: CitySimState,
  terrain: SimTerrainView,
  x: number,
  y: number,
  pendingMask: ReadonlySet<number> | null,
): boolean {
  const idx = tileIndexOf(x, y, terrain.size);
  if (isWaterAt(terrain, idx) || !isFlatTile(terrain, x, y)) return false;
  if (isTileBlockedByInfraOrFacility(state, idx)) return false;
  return !pendingMask?.has(idx);
}

function isBrushRowUniformHeight(
  heights: Int8Array,
  rowOff: number,
  rw: number,
  h: number,
): boolean {
  for (let dx = 0; dx < rw; dx++) {
    if (heights[rowOff + dx] !== h) return false;
  }
  return true;
}

function markBrushRectConsumed(
  heights: Int8Array,
  boundsWidth: number,
  rect: { lx: number; ly: number; rw: number; rd: number },
): void {
  for (let dy = 0; dy < rect.rd; dy++) {
    const rowOff = (rect.ly + dy) * boundsWidth + rect.lx;
    for (let dx = 0; dx < rect.rw; dx++) {
      heights[rowOff + dx] = -1;
    }
  }
}

function expandMaximalBrushRect(
  heights: Int8Array,
  bounds: ClampedBrushBounds,
  lx: number,
  ly: number,
): FacilityFootprintRect {
  const h = heights[ly * bounds.width + lx] ?? -1;
  let rw = 1;
  const maxW = Math.min(bounds.width - lx, MAX_FACILITY_BRUSH_DIM);
  while (rw < maxW && heights[ly * bounds.width + lx + rw] === h) rw += 1;

  let rd = 1;
  const maxD = Math.min(bounds.depth - ly, MAX_FACILITY_BRUSH_DIM);
  while (rd < maxD && isBrushRowUniformHeight(heights, (ly + rd) * bounds.width + lx, rw, h)) {
    rd += 1;
  }
  markBrushRectConsumed(heights, bounds.width, { lx, ly, rw, rd });
  return { anchorX: bounds.minX + lx, anchorY: bounds.minY + ly, width: rw, depth: rd };
}

function decomposeBrushValidRects(
  heights: Int8Array,
  bounds: ClampedBrushBounds,
): FacilityFootprintRect[] {
  const rects: FacilityFootprintRect[] = [];
  for (let ly = 0; ly < bounds.depth; ly++) {
    for (let lx = 0; lx < bounds.width; lx++) {
      if ((heights[ly * bounds.width + lx] ?? -1) < 0) continue;
      rects.push(expandMaximalBrushRect(heights, bounds, lx, ly));
    }
  }
  return rects;
}

function buildPlannedBrushRect(
  state: CitySimState,
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
  spec: FacilitySpec,
  config: BalanceConfig,
): PlannedFacilityBrushRect {
  const { clearedForestTiles, expropriatedBuildingIds } = collectRectForestAndBuildings(
    state,
    terrain,
    rect,
  );
  const tileCount = rect.width * rect.depth;
  const facilityCost = tileCount * spec.buildCost;
  const forestCost = clearedForestTiles.length * config.money.clearForestPerTile;
  const rawDurationSec =
    spec.constructionSec +
    clearedForestTiles.length * config.time.constructionSec.clearForestPerTile;
  const durationSec =
    expropriatedBuildingIds.length > 0
      ? Math.max(rawDurationSec, config.time.constructionSec.expropriateOrDisconnectVacate)
      : rawDurationSec;
  return {
    ...rect,
    tileCount,
    clearedForestTiles,
    expropriatedBuildingIds,
    facilityCost,
    forestCost,
    totalCost: facilityCost + forestCost,
    durationSec,
  };
}

function collectBrushValidHeights(
  state: CitySimState,
  terrain: SimTerrainView,
  bounds: ClampedBrushBounds,
): { heights: Int8Array; validTiles: number[]; excludedTiles: number[] } {
  const pendingMask = buildPendingUpgradeOccupiedMask(state);
  const heights = new Int8Array(bounds.width * bounds.depth).fill(-1);
  const validTiles: number[] = [];
  const excludedTiles: number[] = [];
  for (let ly = 0; ly < bounds.depth; ly++) {
    const y = bounds.minY + ly;
    for (let lx = 0; lx < bounds.width; lx++) {
      const x = bounds.minX + lx;
      const idx = tileIndexOf(x, y, terrain.size);
      if (isBrushTileValid(state, terrain, x, y, pendingMask)) {
        heights[ly * bounds.width + lx] = getTileCorners(terrain, x, y).minHeight;
        validTiles.push(idx);
      } else {
        excludedTiles.push(idx);
      }
    }
  }
  return { heights, validTiles, excludedTiles };
}

function summarizeBrushRectangles(
  state: CitySimState,
  rectangles: readonly PlannedFacilityBrushRect[],
): {
  clearedForestTiles: number[];
  expropriatedBuildingIds: number[];
  expropriatedAffectedCount: number;
  facilityCost: number;
  forestCost: number;
  maxDurationSec: number;
} {
  const clearedForestTiles: number[] = [];
  const buildingIdSet = new Set<number>();
  let facilityCost = 0;
  let forestCost = 0;
  let maxDurationSec = 0;
  for (const r of rectangles) {
    facilityCost += r.facilityCost;
    forestCost += r.forestCost;
    if (r.durationSec > maxDurationSec) maxDurationSec = r.durationSec;
    for (const tile of r.clearedForestTiles) clearedForestTiles.push(tile);
    for (const bId of r.expropriatedBuildingIds) buildingIdSet.add(bId);
  }
  clearedForestTiles.sort((a, b) => a - b);
  const expropriatedBuildingIds = Array.from(buildingIdSet).sort((a, b) => a - b);
  let expropriatedAffectedCount = 0;
  for (const bId of expropriatedBuildingIds) {
    const b = state.buildings.get(bId);
    if (b) expropriatedAffectedCount += countBuildingAffectedPeople(b);
  }
  return {
    clearedForestTiles,
    expropriatedBuildingIds,
    expropriatedAffectedCount,
    facilityCost,
    forestCost,
    maxDurationSec,
  };
}

/** 预览公园（Lv4）与垃圾处理用地（Lv2）矩形刷子，自动过滤水面、道路、环岛占地、非平地与已有设施。 */
export function previewFacilityBrush(
  state: CitySimState,
  terrain: SimTerrainView,
  input: FacilityBrushInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): FacilityBrushPreview {
  const spec = getFacilitySpec(input.kind, input.kind, 1, config);
  if (!spec) throw new Error(`Unknown brush facility kind: ${input.kind}`);
  ensureRoadGraphFresh(state, config);
  const unlocked = state.level >= spec.unlockLevel;
  const bounds = clampBrushRect(input.rect, terrain.size);
  const { heights, validTiles, excludedTiles } = collectBrushValidHeights(state, terrain, bounds);
  const rectangles = decomposeBrushValidRects(heights, bounds).map((r) =>
    buildPlannedBrushRect(state, terrain, r, spec, config),
  );
  const summary = summarizeBrushRectangles(state, rectangles);
  const totalCost = summary.facilityCost + summary.forestCost;
  const dailyMaintenance = validTiles.length * spec.dailyMaintenance;
  const wasteCapacityDelta =
    input.kind === 'waste_site'
      ? validTiles.length * (spec.wastePopulationPerTile ?? config.map.wastePopulationPerTile)
      : 0;
  const valid = unlocked && rectangles.length > 0;
  const canAfford = totalCost === 0 || state.money >= totalCost;
  return {
    kind: input.kind,
    valid,
    unlocked,
    requiredLevel: spec.unlockLevel,
    canAfford,
    canConfirm: valid && canAfford,
    validTiles,
    excludedTiles,
    rectangles,
    clearedForestTiles: summary.clearedForestTiles,
    expropriatedBuildingIds: summary.expropriatedBuildingIds,
    expropriatedBuildingCount: summary.expropriatedBuildingIds.length,
    expropriatedAffectedCount: summary.expropriatedAffectedCount,
    facilityCost: summary.facilityCost,
    forestCost: summary.forestCost,
    totalCost,
    shortfall: canAfford ? 0 : totalCost - state.money,
    dailyMaintenance,
    wasteCapacityDelta,
    maxDurationSec: summary.maxDurationSec,
  };
}

function commitSingleBrushRect(
  state: CitySimState,
  kind: 'park' | 'waste_site',
  r: PlannedFacilityBrushRect,
  ctx: { nowMs: number; undoUntil: number; syncDelta: MutableFacilitySyncDelta },
): { facilityId: number; constructionId: number; clearedTiles: number[] } {
  const clearedTiles = clearFacilityForestTiles(state, r.clearedForestTiles, ctx.syncDelta);
  const facId = allocateObjectId(state);
  const finishAt = ctx.nowMs + r.durationSec * 1_000;
  const fac: SyncFacilityObject = {
    id: facId,
    kind,
    subtype: kind,
    level: 1,
    anchorX: r.anchorX,
    anchorY: r.anchorY,
    width: r.width,
    depth: r.depth,
    status: 'constructing',
    startedAt: ctx.nowMs,
    finishAt,
  };
  upsertFacility(state, fac);
  ctx.syncDelta.objectsUpsert.push(fac);

  const cId = allocateObjectId(state);
  const construction: SyncConstruction = {
    id: cId,
    objectId: facId,
    kind: 'build',
    fromLevel: 0,
    toLevel: 1,
    paid: r.totalCost,
    startedAt: ctx.nowMs,
    finishAt,
    undoUntil: ctx.undoUntil,
  };
  upsertConstruction(state, construction);
  ctx.syncDelta.constructionsUpsert.push(construction);
  if (clearedTiles.length > 0) {
    state.facilityConstructionForestMeta.set(cId, {
      clearedTiles,
      facilityOnlyCostFloor: r.facilityCost,
    });
  }
  return { facilityId: facId, constructionId: cId, clearedTiles };
}

/** 执行公园 / 垃圾处理用地矩形刷子，创建单源 `SyncFacilityObject`（绝不写入 `zonePatches`）。 */
export function commitFacilityBrush(
  state: CitySimState,
  terrain: SimTerrainView,
  input: FacilityBrushInput,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitFacilityBrushResult {
  const preview = previewFacilityBrush(state, terrain, input, config);
  if (!preview.unlocked) {
    return { ok: false, errorCode: 'LEVEL_LOCKED', requiredLevel: preview.requiredLevel };
  }
  if (preview.rectangles.length === 0) return { ok: false, errorCode: 'NO_VALID_TILES' };
  if (!preview.canAfford) {
    return {
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: preview.totalCost,
      shortfall: preview.shortfall,
    };
  }

  const syncDelta = createEmptyDelta();
  state.money -= preview.totalCost;
  syncDelta.moneyDelta = -preview.totalCost;
  syncDelta.expenseReported = preview.totalCost;
  const undoUntil = nowMs + config.time.operation.undoWindowSec * 1_000;
  const buildingSnapshots = expropriateBuildings(
    state,
    preview.expropriatedBuildingIds,
    nowMs,
    syncDelta,
  );
  const allClearedForest: number[] = [];
  const facilityIds: number[] = [];
  const constructionIds: number[] = [];
  const facilitySnapshots: FacilityUndoSnapshot[] = [];

  for (const r of preview.rectangles) {
    const res = commitSingleBrushRect(state, input.kind, r, { nowMs, undoUntil, syncDelta });
    facilityIds.push(res.facilityId);
    constructionIds.push(res.constructionId);
    facilitySnapshots.push({ id: res.facilityId, existed: false });
    for (const tile of res.clearedTiles) allClearedForest.push(tile);
  }

  const undoRecord: FacilityUndoRecord = {
    batchId: allocateObjectId(state),
    actionKind: 'facility_brush',
    startedAt: nowMs,
    undoUntil,
    paid: preview.totalCost,
    createdConstructionIds: constructionIds,
    facilitySnapshots,
    buildingSnapshots,
    clearedForestTiles: allClearedForest,
  };
  return { ok: true, preview, facilityIds, constructionIds, undoRecord, syncDelta };
}

function restoreFacilityUndoSnapshots(
  state: CitySimState,
  snapshots: readonly FacilityUndoSnapshot[],
  syncDelta: MutableFacilitySyncDelta,
): void {
  for (const snap of snapshots) {
    if (!snap.existed) {
      if (removeFacility(state, snap.id)) syncDelta.objectsRemove.push(snap.id);
    } else if (snap.previous) {
      upsertFacility(state, snap.previous);
      syncDelta.objectsUpsert.push({ ...snap.previous });
    }
  }
}

function hasDemolishUndoHubConflict(state: CitySimState, undoRecord: FacilityUndoRecord): boolean {
  if (undoRecord.actionKind !== 'demolish_facility') return false;
  for (const snap of undoRecord.facilitySnapshots) {
    const prev = snap.previous;
    if (!snap.existed || prev?.kind !== 'transport_facility') continue;
    const hubKey = normalizeTransportHubSubtype(prev.subtype, prev.level);
    const group = hubKey ? getTransportHubUniqueGroup(hubKey) : undefined;
    if (!group) continue;
    const existing = findExistingHubInGroup(state, group);
    if (existing && existing.id !== prev.id) {
      return true;
    }
  }
  return false;
}

/** 10 秒全额撤销设施建造、换等级/换种类、公园/垃圾刷子或设施拆除。 */
export function undoFacilityAction(
  state: CitySimState,
  undoRecord: FacilityUndoRecord,
  nowMs: number,
): UndoFacilityActionResult {
  if (nowMs > undoRecord.undoUntil) return { ok: false, errorCode: 'UNDO_EXPIRED' };
  if (
    undoRecord.createdConstructionIds.length > 0 &&
    !undoRecord.createdConstructionIds.every((id) => state.constructions.has(id))
  ) {
    return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  }
  if (hasDemolishUndoHubConflict(state, undoRecord)) {
    return { ok: false, errorCode: 'HUB_LIMIT_REACHED' };
  }

  const syncDelta = createEmptyDelta();
  state.money += undoRecord.paid;
  syncDelta.moneyDelta = undoRecord.paid;
  for (const cId of undoRecord.createdConstructionIds) {
    if (removeConstruction(state, cId)) syncDelta.cancelledConstructionIds.push(cId);
  }
  restoreFacilityUndoSnapshots(state, undoRecord.facilitySnapshots, syncDelta);
  syncDelta.buildingsUpsert.push(
    ...restoreBuildingUndoSnapshots(state, undoRecord.buildingSnapshots),
  );
  let rolledBackForestTiles = 0;
  for (const tile of undoRecord.clearedForestTiles) {
    if (setForestCleared(state, tile, false)) rolledBackForestTiles += 1;
  }
  syncDelta.rolledBackForestTiles = rolledBackForestTiles;
  markFacilityDerivedDirty(state);
  return { ok: true, refunded: undoRecord.paid, syncDelta };
}

function collectOccupiedRoadOrFacilityTilesForFacilityCancel(
  state: CitySimState,
  candidateSet: ReadonlySet<number>,
): Set<number> {
  const occupied = new Set<number>();
  for (let slot = 0; slot < state.roads.count; slot++) {
    for (const tile of getRoadSegmentTiles(state, slot)) {
      if (candidateSet.has(tile)) occupied.add(tile);
    }
  }
  for (const tile of candidateSet) {
    if ((state.facilityGrid[tile] ?? 0) > 0) occupied.add(tile);
  }
  return occupied;
}

function computeMaxForestRollback(
  tileCount: number,
  facilityOnlyCostFloor: number,
  refunded: number,
  fullRefund: boolean,
  perTile: number,
): number {
  if (fullRefund) return tileCount;
  if (refunded <= facilityOnlyCostFloor) return 0;
  return Math.min(tileCount, ceilDiv(refunded - facilityOnlyCostFloor, perTile));
}

function rollbackFacilityClearedForestTiles(
  state: CitySimState,
  constructionId: number,
  refunded: number,
  fullRefund: boolean,
  config: BalanceConfig,
): number {
  const meta = state.facilityConstructionForestMeta.get(constructionId);
  const perTile = config.money.clearForestPerTile;
  if (!meta || meta.clearedTiles.length === 0 || perTile <= 0) return 0;
  const maxRollback = computeMaxForestRollback(
    meta.clearedTiles.length,
    meta.facilityOnlyCostFloor,
    refunded,
    fullRefund,
    perTile,
  );
  if (maxRollback <= 0) return 0;

  const occupied = collectOccupiedRoadOrFacilityTilesForFacilityCancel(
    state,
    new Set(meta.clearedTiles),
  );
  let rolled = 0;
  for (const tile of meta.clearedTiles) {
    if (occupied.has(tile)) continue;
    if (setForestCleared(state, tile, false)) {
      rolled += 1;
      if (rolled >= maxRollback) break;
    }
  }
  return rolled;
}

function applyCancelledFacilityTarget(
  state: CitySimState,
  c: SyncConstruction,
  syncDelta: MutableFacilitySyncDelta,
): void {
  if (c.kind === 'build') {
    if (removeFacility(state, c.objectId)) syncDelta.objectsRemove.push(c.objectId);
    return;
  }
  const fac = state.facilities.get(c.objectId);
  if (!fac) return;
  const pending = state.pendingFacilityUpgrades.get(c.id);
  const restored: SyncFacilityObject = pending
    ? {
        ...fac,
        subtype: pending.fromSubtype,
        level: pending.fromLevel,
        anchorX: pending.fromAnchorX,
        anchorY: pending.fromAnchorY,
        width: pending.fromWidth,
        depth: pending.fromDepth,
        status: 'active',
      }
    : { ...fac, status: 'active' };
  upsertFacility(state, restored);
  syncDelta.objectsUpsert.push(restored);
}

/**
 * 取消在建或换等级/换种类中的设施工程：10 秒内全额退，超时按剩余工期比例向下取整退还，
 * 并精确还原旧厂（含 `pendingFacilityUpgrades` 元数据）与未占用清森林格。
 */
export function cancelFacilityConstruction(
  state: CitySimState,
  constructionId: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CancelFacilityConstructionResult {
  const c = state.constructions.get(constructionId);
  if (!c) return { ok: false, errorCode: 'CONSTRUCTION_NOT_FOUND' };
  if (c.kind === 'demolish') return { ok: false, errorCode: 'CANNOT_CANCEL_DEMOLISH' };
  if (nowMs > c.undoUntil && nowMs >= c.finishAt) {
    return { ok: false, errorCode: 'CONSTRUCTION_ALREADY_FINISHED' };
  }

  const fullRefund = nowMs <= c.undoUntil;
  const totalMs = Math.max(1, c.finishAt - c.startedAt);
  const remainMs = Math.max(0, c.finishAt - nowMs);
  const refunded = fullRefund ? c.paid : mulDivFloor(c.paid, remainMs, totalMs);

  state.money += refunded;
  const syncDelta = createEmptyDelta();
  syncDelta.moneyDelta = refunded;
  syncDelta.cancelledConstructionIds.push(c.id);

  applyCancelledFacilityTarget(state, c, syncDelta);
  syncDelta.rolledBackForestTiles = rollbackFacilityClearedForestTiles(
    state,
    c.id,
    refunded,
    fullRefund,
    config,
  );
  removeConstruction(state, c.id);
  return {
    ok: true,
    constructionId: c.id,
    objectId: c.objectId,
    refunded,
    fullRefund,
    syncDelta,
  };
}

interface ElementaryPrerequisite {
  readonly schools: readonly SyncFacilityObject[];
  readonly radius: number;
}

function countExclusiveServiceZoneTiles(
  state: CitySimState,
  facility: SyncFacilityObject,
  others: readonly SyncFacilityObject[],
  radius: number,
  requiredElementary?: ElementaryPrerequisite,
): number {
  const minX = Math.max(0, facility.anchorX - radius);
  const maxX = Math.min(SIM_MAP_SIZE - 1, facility.anchorX + facility.width + radius);
  const minY = Math.max(0, facility.anchorY - radius);
  const maxY = Math.min(SIM_MAP_SIZE - 1, facility.anchorY + facility.depth + radius);
  let count = 0;
  for (let y = minY; y <= maxY; y++) {
    const row = y * SIM_MAP_SIZE;
    for (let x = minX; x <= maxX; x++) {
      if ((state.zoneGrid[row + x] ?? 0) !== RESIDENTIAL_ZONE_CODE) continue;
      if (!isTileCenterCoveredByCircle(facility, x, y, radius)) continue;
      if (
        requiredElementary &&
        !requiredElementary.schools.some((e) =>
          isTileCenterCoveredByCircle(e, x, y, requiredElementary.radius),
        )
      ) {
        continue;
      }
      if (!others.some((o) => isTileCenterCoveredByCircle(o, x, y, radius))) count += 1;
    }
  }
  return count;
}

function collectExclusiveServiceBuildings(
  state: CitySimState,
  facility: SyncFacilityObject,
  others: readonly SyncFacilityObject[],
  radius: number,
  requiredElementary?: ElementaryPrerequisite,
): { ids: number[]; population: number } {
  const ids: number[] = [];
  let population = 0;
  for (const b of getSortedBuildings(state)) {
    if (b.type !== 'residential' || !isObjectOperational(b.status)) continue;
    if (!isRectCenterCoveredByCircle(facility, b, radius)) continue;
    if (
      requiredElementary &&
      !requiredElementary.schools.some((e) =>
        isRectCenterCoveredByCircle(e, b, requiredElementary.radius),
      )
    ) {
      continue;
    }
    if (others.some((o) => isRectCenterCoveredByCircle(o, b, radius))) continue;
    ids.push(b.id);
    population += countBuildingPopulation(b);
  }
  return { ids, population };
}

function estimatePublicServiceDemolishImpact(
  state: CitySimState,
  facility: SyncFacilityObject,
  config: BalanceConfig,
): FacilityDemolishImpact {
  const key = normalizePublicServiceSubtype(facility.subtype);
  const radius = key ? (getFacilitySpec('public_service', key, 1, config)?.coverageRadius ?? 0) : 0;
  if (!key || radius <= 0) return makeEmptyDemolishImpact(facility);
  ensureRoadGraphFresh(state, config);
  const lookup = getCachedRoadTileGraphLookup(state);
  if (findRectRoadContact(lookup, facility) === undefined) {
    return makeEmptyDemolishImpact(facility);
  }
  const connectedServices = getSortedFacilities(state).filter(
    (f) =>
      f.kind === 'public_service' &&
      isObjectOperational(f.status) &&
      findRectRoadContact(lookup, f) !== undefined,
  );
  const others = connectedServices.filter(
    (f) => f.id !== facility.id && normalizePublicServiceSubtype(f.subtype) === key,
  );
  const requiredElementary: ElementaryPrerequisite | undefined =
    key === 'middleSchool'
      ? {
          schools: connectedServices.filter(
            (f) => normalizePublicServiceSubtype(f.subtype) === 'elementarySchool',
          ),
          radius: config.map.publicServices.elementarySchool.radius,
        }
      : undefined;
  const bImpact = collectExclusiveServiceBuildings(
    state,
    facility,
    others,
    radius,
    requiredElementary,
  );
  const affectedZoneTileCount = countExclusiveServiceZoneTiles(
    state,
    facility,
    others,
    radius,
    requiredElementary,
  );
  return {
    facilityId: facility.id,
    kind: facility.kind,
    subtype: facility.subtype,
    affectedBuildingIds: bImpact.ids,
    affectedBuildingCount: bImpact.ids.length,
    affectedPopulation: bImpact.population,
    affectedZoneTileCount,
  };
}

function buildingNeedsUtility(b: SyncBuilding, category: UtilityResourceCategory): boolean {
  if (category === 'water') return true;
  if (category === 'gas') return b.type === 'residential';
  return b.type !== 'agricultural' || b.category === 'greenhouse';
}

function makeEmptyDemolishImpact(facility: SyncFacilityObject): FacilityDemolishImpact {
  return {
    facilityId: facility.id,
    kind: facility.kind,
    subtype: facility.subtype,
    affectedBuildingIds: [],
    affectedBuildingCount: 0,
    affectedPopulation: 0,
    affectedZoneTileCount: 0,
  };
}

function resolveMatchingPlantCapacity(
  other: SyncFacilityObject,
  excludeId: number,
  category: UtilityResourceCategory,
  config: BalanceConfig,
): number {
  if (other.id === excludeId || other.kind !== 'utility_plant') return 0;
  if (!isObjectOperational(other.status)) return 0;
  const oKey = normalizeUtilityPlantSubtype(other.subtype);
  if (!oKey || getUtilityResourceCategory(oKey) !== category) return 0;
  return getFacilitySpec('utility_plant', oKey, other.level, config)?.utilityCapacity ?? 0;
}

function collectOtherPlantsInComponent(
  state: CitySimState,
  excludeId: number,
  category: UtilityResourceCategory,
  comp: number,
  config: BalanceConfig,
): { remainingCap: number; seeds: RoadMultiSourceSeed[] } {
  const lookup = getCachedRoadTileGraphLookup(state);
  let remainingCap = 0;
  const seeds: RoadMultiSourceSeed[] = [];
  for (const other of getSortedFacilities(state)) {
    const cap = resolveMatchingPlantCapacity(other, excludeId, category, config);
    if (cap <= 0) continue;
    const contact = findRectRoadContact(lookup, other);
    if (contact?.componentId !== comp) continue;
    remainingCap += cap;
    seeds.push({
      sourceId: other.id,
      segmentId: contact.segmentId,
      pos: contact.pos,
      nodeA: contact.nodeA,
      distA: contact.distA,
      nodeB: contact.nodeB,
      distB: contact.distB,
    });
  }
  return { remainingCap, seeds };
}

interface UtilityDemandItem {
  readonly b: SyncBuilding;
  readonly dist: number;
  readonly usage: number;
}

function collectComponentUtilityDemands(
  state: CitySimState,
  category: UtilityResourceCategory,
  comp: number,
  shortest: ReturnType<typeof runMultiSourceRoadDijkstra> | undefined,
  config: BalanceConfig,
): UtilityDemandItem[] {
  const lookup = getCachedRoadTileGraphLookup(state);
  const demands: UtilityDemandItem[] = [];
  for (const b of getSortedBuildings(state)) {
    if (!isObjectOperational(b.status) || !buildingNeedsUtility(b, category)) continue;
    const contact = findRectRoadContact(lookup, b, b.doorRoadId);
    if (contact?.componentId !== comp) continue;
    const dist = shortest ? queryNearestSourceFromContact(shortest, contact).dist : 0;
    demands.push({ b, dist, usage: computeBuildingUtilityUsage(b, config) });
  }
  if (shortest && demands.length > 1) {
    demands.sort((a, b) => a.dist - b.dist || a.b.id - b.b.id);
  }
  return demands;
}

function collectUtilityShortfallBuildings(
  state: CitySimState,
  category: UtilityResourceCategory,
  comp: number,
  remaining: { remainingCap: number; seeds: readonly RoadMultiSourceSeed[] },
  config: BalanceConfig,
): { ids: number[]; population: number; zoneTiles: number } {
  const shortest =
    remaining.remainingCap > 0 && remaining.seeds.length > 0
      ? runMultiSourceRoadDijkstra(state.roadGraph, remaining.seeds)
      : undefined;
  const demands = collectComponentUtilityDemands(state, category, comp, shortest, config);

  let rem = remaining.remainingCap;
  let exhausted = rem <= 0;
  const ids: number[] = [];
  let population = 0;
  let zoneTiles = 0;
  for (const item of demands) {
    if (!exhausted && rem >= item.usage) {
      rem -= item.usage;
      continue;
    }
    exhausted = true;
    ids.push(item.b.id);
    population += countBuildingAffectedPeople(item.b);
    zoneTiles += item.b.width * item.b.depth;
  }
  if (ids.length > 1) ids.sort((a, b) => a - b);
  return { ids, population, zoneTiles };
}

function estimateUtilityDemolishImpact(
  state: CitySimState,
  facility: SyncFacilityObject,
  config: BalanceConfig,
): FacilityDemolishImpact {
  const key = normalizeUtilityPlantSubtype(facility.subtype);
  const spec = key ? getFacilitySpec('utility_plant', key, facility.level, config) : undefined;
  if (!key || !spec?.utilityCategory) return makeEmptyDemolishImpact(facility);

  ensureRoadGraphFresh(state, config);
  const lookup = getCachedRoadTileGraphLookup(state);
  const contact = findRectRoadContact(lookup, facility);
  if (!contact || contact.componentId < 0) return makeEmptyDemolishImpact(facility);

  const comp = contact.componentId;
  const remaining = collectOtherPlantsInComponent(
    state,
    facility.id,
    spec.utilityCategory,
    comp,
    config,
  );
  const res = collectUtilityShortfallBuildings(
    state,
    spec.utilityCategory,
    comp,
    remaining,
    config,
  );
  return {
    facilityId: facility.id,
    kind: facility.kind,
    subtype: facility.subtype,
    affectedBuildingIds: res.ids,
    affectedBuildingCount: res.ids.length,
    affectedPopulation: res.population,
    affectedZoneTileCount: res.zoneTiles,
  };
}

function addFacilityTilesToSet(f: SyncFacilityObject, tiles: Set<number>): void {
  const xStart = Math.max(0, f.anchorX);
  const yStart = Math.max(0, f.anchorY);
  const xEnd = Math.min(SIM_MAP_SIZE, f.anchorX + f.width);
  const yEnd = Math.min(SIM_MAP_SIZE, f.anchorY + f.depth);
  for (let y = yStart; y < yEnd; y++) {
    const row = y << 8;
    for (let x = xStart; x < xEnd; x++) {
      tiles.add(row | x);
    }
  }
}

function collectOperationalWasteTileSet(state: CitySimState, excludeId: number): Set<number> {
  const tiles = new Set<number>();
  for (const f of getSortedFacilities(state)) {
    if (f.id === excludeId || f.kind !== 'waste_site' || !isObjectOperational(f.status)) continue;
    addFacilityTilesToSet(f, tiles);
  }
  return tiles;
}

function isInSimBounds(x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < SIM_MAP_SIZE && y < SIM_MAP_SIZE;
}

function expandWasteClusterNeighbors(
  cur: number,
  tileSet: ReadonlySet<number>,
  visited: Set<number>,
  queue: number[],
  lookup: RoadTileGraphLookup,
): boolean {
  const cx = cur & 255;
  const cy = cur >> 8;
  let touchesRoad = false;
  for (let k = 0; k < 4; k++) {
    const nx = cx + (ORTHO_DX[k] ?? 0);
    const ny = cy + (ORTHO_DY[k] ?? 0);
    if (!isInSimBounds(nx, ny)) continue;
    const nIdx = (ny << 8) | nx;
    if ((lookup.segmentId[nIdx] ?? 0) !== 0) touchesRoad = true;
    if (tileSet.has(nIdx) && !visited.has(nIdx)) {
      visited.add(nIdx);
      queue.push(nIdx);
    }
  }
  return touchesRoad;
}

function measureWasteClusterIfConnected(
  startTile: number,
  tileSet: ReadonlySet<number>,
  visited: Set<number>,
  lookup: RoadTileGraphLookup,
): number {
  const queue: number[] = [startTile];
  visited.add(startTile);
  let head = 0;
  let connected = false;
  while (head < queue.length) {
    const cur = queue[head] ?? 0;
    head += 1;
    if (expandWasteClusterNeighbors(cur, tileSet, visited, queue, lookup)) {
      connected = true;
    }
  }
  return connected ? queue.length : 0;
}

function countConnectedWasteTiles(
  state: CitySimState,
  excludeId: number,
  lookup: RoadTileGraphLookup,
): number {
  const tileSet = collectOperationalWasteTileSet(state, excludeId);
  if (tileSet.size === 0) return 0;
  const visited = new Set<number>();
  let total = 0;
  for (const tile of tileSet) {
    if (!visited.has(tile)) {
      total += measureWasteClusterIfConnected(tile, tileSet, visited, lookup);
    }
  }
  return total;
}

function estimateWasteDemolishImpact(
  state: CitySimState,
  facility: SyncFacilityObject,
  config: BalanceConfig,
): FacilityDemolishImpact {
  ensureRoadGraphFresh(state, config);
  const lookup = getCachedRoadTileGraphLookup(state);
  const beforeTiles = countConnectedWasteTiles(state, -1, lookup);
  const afterTiles = countConnectedWasteTiles(state, facility.id, lookup);
  if (afterTiles >= beforeTiles) return makeEmptyDemolishImpact(facility);

  const remainingCap = afterTiles * config.map.wastePopulationPerTile;
  let totalPop = 0;
  const resIds: number[] = [];
  for (const b of getSortedBuildings(state)) {
    if (b.type !== 'residential' || !isObjectOperational(b.status)) continue;
    resIds.push(b.id);
    totalPop += countBuildingPopulation(b);
  }
  if (totalPop <= remainingCap) return makeEmptyDemolishImpact(facility);
  let resZoneTiles = 0;
  for (const zCode of state.zoneGrid) {
    if (zCode === RESIDENTIAL_ZONE_CODE) resZoneTiles += 1;
  }
  return {
    facilityId: facility.id,
    kind: facility.kind,
    subtype: facility.subtype,
    affectedBuildingIds: resIds,
    affectedBuildingCount: resIds.length,
    affectedPopulation: totalPop,
    affectedZoneTileCount: resZoneTiles,
  };
}

function countRadiusEnvZoneTiles(
  state: CitySimState,
  facility: SyncFacilityObject,
  radius: number,
): number {
  const minX = Math.max(0, facility.anchorX - radius);
  const maxX = Math.min(SIM_MAP_SIZE - 1, facility.anchorX + facility.width + radius);
  const minY = Math.max(0, facility.anchorY - radius);
  const maxY = Math.min(SIM_MAP_SIZE - 1, facility.anchorY + facility.depth + radius);
  let count = 0;
  for (let y = minY; y <= maxY; y++) {
    const row = y * SIM_MAP_SIZE;
    for (let x = minX; x <= maxX; x++) {
      const z = state.zoneGrid[row + x] ?? 0;
      if (z !== RESIDENTIAL_ZONE_CODE && z !== COMMERCIAL_ZONE_CODE) continue;
      if (isTileCenterCoveredByCircle(facility, x, y, radius)) count += 1;
    }
  }
  return count;
}

function estimateRadiusEnvDemolishImpact(
  state: CitySimState,
  facility: SyncFacilityObject,
  radius: number,
): FacilityDemolishImpact {
  const affectedBuildingIds: number[] = [];
  let affectedPopulation = 0;
  for (const b of getSortedBuildings(state)) {
    if (!isObjectOperational(b.status)) continue;
    if (b.type !== 'residential' && b.type !== 'commercial') continue;
    if (!isRectCenterCoveredByCircle(facility, b, radius)) continue;
    affectedBuildingIds.push(b.id);
    affectedPopulation += countBuildingAffectedPeople(b);
  }
  return {
    facilityId: facility.id,
    kind: facility.kind,
    subtype: facility.subtype,
    affectedBuildingIds,
    affectedBuildingCount: affectedBuildingIds.length,
    affectedPopulation,
    affectedZoneTileCount: countRadiusEnvZoneTiles(state, facility, radius),
  };
}

/** 计算拆除单个设施预计失去覆盖/供应/环境加成的受影响楼宇与分区格统计。 */
export function estimateFacilityDemolishImpact(
  state: CitySimState,
  facility: SyncFacilityObject,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): FacilityDemolishImpact {
  if (!isObjectOperational(facility.status)) {
    return makeEmptyDemolishImpact(facility);
  }
  switch (facility.kind) {
    case 'public_service':
      return estimatePublicServiceDemolishImpact(state, facility, config);
    case 'utility_plant':
      return estimateUtilityDemolishImpact(state, facility, config);
    case 'waste_site':
      return estimateWasteDemolishImpact(state, facility, config);
    case 'park':
      return estimateRadiusEnvDemolishImpact(
        state,
        facility,
        config.growth.environment.sources.park.radius,
      );
    case 'reward_building':
      if (facility.subtype === 'wetland_park') {
        return estimateRadiusEnvDemolishImpact(state, facility, 16);
      }
      return makeEmptyDemolishImpact(facility);
    default:
      return makeEmptyDemolishImpact(facility);
  }
}

/** 预览推土机拆除单个设施（免费，负资金可用）。 */
export function previewFacilityDemolish(
  state: CitySimState,
  facilityId: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): FacilityDemolishPreview {
  const undoWindowSec = config.time.operation.undoWindowSec;
  const facility = state.facilities.get(facilityId);
  if (!facility) {
    return {
      valid: false,
      canAfford: true,
      canConfirm: false,
      errorCode: 'FACILITY_NOT_FOUND',
      totalCost: 0,
      shortfall: 0,
      undoWindowSec,
    };
  }
  if (facility.status !== 'active') {
    return {
      valid: false,
      canAfford: true,
      canConfirm: false,
      errorCode: 'FACILITY_NOT_DEMOLISHABLE',
      totalCost: 0,
      shortfall: 0,
      undoWindowSec,
      facility: { ...facility },
    };
  }
  const impact = estimateFacilityDemolishImpact(state, facility, config);
  return {
    valid: true,
    canAfford: true,
    canConfirm: true,
    totalCost: 0,
    shortfall: 0,
    undoWindowSec,
    facility: { ...facility },
    impact,
  };
}

/** 确认拆除设施：进入 10 秒 `demolishing` 撤销窗（期间照常生效，负资金可用）。 */
export function commitFacilityDemolish(
  state: CitySimState,
  facilityId: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitFacilityDemolishResult {
  const preview = previewFacilityDemolish(state, facilityId, config);
  if (!preview.valid || !preview.facility || !preview.impact) {
    return {
      ok: false,
      errorCode: preview.errorCode ?? 'FACILITY_NOT_FOUND',
    };
  }
  const fac = state.facilities.get(facilityId);
  if (!fac) return { ok: false, errorCode: 'FACILITY_NOT_FOUND' };

  const previousSnapshot: SyncFacilityObject = { ...fac };
  const undoUntil = nowMs + config.time.operation.undoWindowSec * 1_000;
  fac.status = 'demolishing';
  markFacilityDerivedDirty(state);

  const cId = allocateObjectId(state);
  const construction: SyncConstruction = {
    id: cId,
    objectId: fac.id,
    kind: 'demolish',
    fromLevel: fac.level,
    toLevel: 0,
    paid: 0,
    startedAt: nowMs,
    finishAt: nowMs,
    undoUntil,
  };
  upsertConstruction(state, construction);

  const syncDelta = createEmptyDelta();
  syncDelta.objectsUpsert.push({ ...fac });
  syncDelta.constructionsUpsert.push(construction);

  const batchId = allocateObjectId(state);
  const undoRecord: FacilityUndoRecord = {
    batchId,
    actionKind: 'demolish_facility',
    startedAt: nowMs,
    undoUntil,
    paid: 0,
    createdConstructionIds: [cId],
    facilitySnapshots: [{ id: fac.id, existed: true, previous: previousSnapshot }],
    buildingSnapshots: [],
    clearedForestTiles: [],
  };
  return {
    ok: true,
    facilityId: fac.id,
    constructionId: cId,
    undoUntil,
    impact: preview.impact,
    undoRecord,
    syncDelta,
  };
}

/**
 * 调整公共服务四类预算（警察 / 消防 / 医院 / 学校）。
 *
 * 负资金下允许任意调整，公共服务预算绝不自动降档。
 */
export function setPublicServiceBudget(
  state: CitySimState,
  group: PublicServiceBudgetGroup,
  tier: PolicyTier,
): SetPublicServiceBudgetResult {
  const previousTier = state.budgetByService[group];
  const changed = previousTier !== tier;
  if (changed) {
    state.budgetByService[group] = tier;
    state.serviceCoverageDirty = true;
  }
  return {
    ok: true,
    group,
    previousTier,
    nextTier: tier,
    changed,
    budgetByService: { ...state.budgetByService },
  };
}
