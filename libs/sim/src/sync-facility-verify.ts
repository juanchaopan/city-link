/**
 * 服务端同步与基线重建共用的设施权威核验：
 * 解锁等级、配置占地、奖励建筑唯一性与气候互斥、地形与中央公园纯空地条件，
 * 以及水电燃气厂换等级（升差价/按比例工期、降 0 元）与换种类（全价全工期）核验。
 *
 * 统一复用 `facility-catalog.ts` 纯整数配置表与地形气候判定，客户端预测与服务端校验共用一套规则。
 */

import type {
  Climate,
  SyncBuilding,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import {
  getFacilitySpec,
  getTransportHubUniqueGroup,
  getUtilityResourceCategory,
  isFacilityClimateAllowed,
  normalizeFacilitySubtype,
  normalizeTransportHubSubtype,
  normalizeUtilityPlantSubtype,
  validateFacilityTerrain,
} from './facility-catalog';
import type {
  FacilityFootprintRect,
  FacilitySpec,
  FacilityTerrainBatchCache,
  TransportHubUniqueGroup,
  UtilityPlantKey,
} from './facility-catalog';
import { mulDivCeil } from './fixed-math';
import { getRoadUnlockLevel } from './road-geometry';
import {
  getFacilityBuildCost,
  getFacilityConstructionSec,
  isKnownFacility,
  isObjectOperational,
} from './sync-costs';
import type { SimTerrainView } from './terrain-view';

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
const MAX_FACILITY_FOOTPRINT_DIM = 64;
const MAX_FACILITIES_PER_CITY = 16_384;

/** 单次增量同步批处理中新增公园与垃圾处理用地的累计最大格数上限（防 CPU 放大攻击）。 */
export const MAX_INCOMING_FACILITY_BRUSH_TILES = 16_384;

const ALL_UTILITY_PLANT_KEYS: readonly UtilityPlantKey[] = [
  'waterPlant',
  'groundwaterPlant',
  'thermalPowerPlant',
  'windPowerPlant',
  'solarPowerPlant',
  'gasPlant',
];

/** 设施核验可能产生的审计原因码。 */
export type FacilityVerifyClipReason =
  | 'FACILITY_REJECTED'
  | 'FACILITY_LEVEL_LOCKED'
  | 'FACILITY_TERRAIN_INVALID'
  | 'FACILITY_CLIMATE_INVALID';

/** 设施审计原因收集器接口。 */
export interface FacilityClipSink {
  add(reason: FacilityVerifyClipReason): void;
}

/** 设施上报与旧对象之间的变更分类。 */
export type FacilityMutationKind =
  'new' | 'upgrade' | 'downgrade' | 'replace_kind' | 'morphed' | 'unchanged' | 'rejected';

/** 服务端核验单条设施上报所需的城市上下文。 */
export interface FacilityVerifyContext {
  readonly objectsMap: ReadonlyMap<number, SyncFacilityObject>;
  readonly roadsMap: ReadonlyMap<number, SyncRoadSegment>;
  readonly railsMap: ReadonlyMap<number, SyncRailSegment>;
  readonly zoneGrid: Uint8Array;
  readonly existingBuildings: readonly SyncBuilding[];
  readonly levelIdx: number;
  readonly isBaselineRebuild?: boolean;
  readonly cityClimate: Climate | undefined;
  readonly terrain: SimTerrainView | undefined;
  readonly terrainBatchCache?: FacilityTerrainBatchCache;
  readonly facilityOccupancy?: Uint32Array;
  centralParkObstacleBitmap?: Uint8Array;
  readonly validDemolishObjectIds?: ReadonlySet<number>;
  readonly config: BalanceConfig;
}

function isFacilityFootprintInBounds(raw: SyncFacilityObject): boolean {
  return (
    raw.width >= 1 &&
    raw.width <= MAX_FACILITY_FOOTPRINT_DIM &&
    raw.depth >= 1 &&
    raw.depth <= MAX_FACILITY_FOOTPRINT_DIM &&
    raw.anchorX >= 0 &&
    raw.anchorY >= 0 &&
    raw.anchorX + raw.width <= MAP_GRID_SIZE &&
    raw.anchorY + raw.depth <= MAP_GRID_SIZE
  );
}

function hasDuplicateRewardBuilding(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  raw: SyncFacilityObject,
): boolean {
  for (const other of objectsMap.values()) {
    if (other.id !== raw.id && other.kind === 'reward_building' && other.subtype === raw.subtype) {
      return true;
    }
  }
  return false;
}

function isOtherHubInGroup(
  other: SyncFacilityObject,
  rawId: number,
  group: TransportHubUniqueGroup,
): boolean {
  if (other.id === rawId || other.kind !== 'transport_facility') return false;
  const key = normalizeTransportHubSubtype(other.subtype, other.level);
  return key !== undefined && getTransportHubUniqueGroup(key) === group;
}

function hasDuplicateHubInGroup(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  raw: SyncFacilityObject,
  group: TransportHubUniqueGroup,
  validDemolishObjectIds?: ReadonlySet<number>,
): boolean {
  let validDemolishingCount = 0;
  for (const other of objectsMap.values()) {
    if (!isOtherHubInGroup(other, raw.id, group)) continue;
    const isValidDemolishing =
      other.status === 'demolishing' && (validDemolishObjectIds?.has(other.id) ?? false);
    if (!isValidDemolishing || ++validDemolishingCount > 1) return true;
  }
  return raw.status === 'demolishing' && validDemolishingCount > 0;
}

function isTileOrthogonallyAdjacentToRect(tile: number, rect: FacilityFootprintRect): boolean {
  const x = tile & 255;
  const y = tile >> 8;
  const inX = x >= rect.anchorX && x < rect.anchorX + rect.width;
  const inY = y >= rect.anchorY && y < rect.anchorY + rect.depth;
  if (inX && (y === rect.anchorY - 1 || y === rect.anchorY + rect.depth)) return true;
  return inY && (x === rect.anchorX - 1 || x === rect.anchorX + rect.width);
}

function hasAdjacentNormalRoad(
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
  rect: FacilityFootprintRect,
): boolean {
  for (const road of roadsMap.values()) {
    if (road.grade === 'highway' || road.elevated) continue;
    for (const tile of road.tiles) {
      if (isTileOrthogonallyAdjacentToRect(tile, rect)) return true;
    }
  }
  return false;
}

function rectsOverlap(a: FacilityFootprintRect, b: FacilityFootprintRect): boolean {
  return (
    a.anchorX < b.anchorX + b.width &&
    a.anchorX + a.width > b.anchorX &&
    a.anchorY < b.anchorY + b.depth &&
    a.anchorY + a.depth > b.anchorY
  );
}

function hasNonZeroByteInRect(grid: Uint8Array, rect: FacilityFootprintRect): boolean {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * MAP_GRID_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      if ((grid[row + rect.anchorX + dx] ?? 0) !== 0) {
        return true;
      }
    }
  }
  return false;
}

function markRectInBitmap(bitmap: Uint8Array, rect: FacilityFootprintRect): void {
  const yEnd = Math.min(MAP_GRID_SIZE, rect.anchorY + rect.depth);
  const xEnd = Math.min(MAP_GRID_SIZE, rect.anchorX + rect.width);
  for (let y = Math.max(0, rect.anchorY); y < yEnd; y++) {
    const row = y * MAP_GRID_SIZE;
    for (let x = Math.max(0, rect.anchorX); x < xEnd; x++) {
      bitmap[row + x] = 1;
    }
  }
}

function markSegmentTilesInBitmap(
  bitmap: Uint8Array,
  segments: Iterable<{ readonly tiles: readonly number[] }>,
): void {
  for (const seg of segments) {
    for (const tile of seg.tiles) {
      if (tile >= 0 && tile < MAP_TILE_COUNT) {
        bitmap[tile] = 1;
      }
    }
  }
}

function buildCentralParkObstacleBitmap(ctx: FacilityVerifyContext): Uint8Array {
  const bitmap = new Uint8Array(MAP_TILE_COUNT);
  for (const b of ctx.existingBuildings) {
    markRectInBitmap(bitmap, b);
  }
  markSegmentTilesInBitmap(bitmap, ctx.roadsMap.values());
  markSegmentTilesInBitmap(bitmap, ctx.railsMap.values());
  return bitmap;
}

function hasFacilityOverlapInOccupancy(occupancy: Uint32Array, raw: SyncFacilityObject): boolean {
  for (let dy = 0; dy < raw.depth; dy++) {
    const row = (raw.anchorY + dy) * MAP_GRID_SIZE;
    for (let dx = 0; dx < raw.width; dx++) {
      const occupant = occupancy[row + raw.anchorX + dx] ?? 0;
      if (occupant !== 0 && occupant !== raw.id) {
        return true;
      }
    }
  }
  return false;
}

function hasOtherFacilityInRect(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  raw: SyncFacilityObject,
  occupancy?: Uint32Array,
): boolean {
  if (occupancy) {
    return hasFacilityOverlapInOccupancy(occupancy, raw);
  }
  for (const other of objectsMap.values()) {
    if (other.id !== raw.id && rectsOverlap(raw, other)) {
      return true;
    }
  }
  return false;
}

function isCentralParkLandOccupied(raw: SyncFacilityObject, ctx: FacilityVerifyContext): boolean {
  if (hasOtherFacilityInRect(ctx.objectsMap, raw, ctx.facilityOccupancy)) return true;
  if (hasNonZeroByteInRect(ctx.zoneGrid, raw)) return true;
  ctx.centralParkObstacleBitmap ??= buildCentralParkObstacleBitmap(ctx);
  return hasNonZeroByteInRect(ctx.centralParkObstacleBitmap, raw);
}

function hasUniqueLimitConflict(
  raw: SyncFacilityObject,
  spec: FacilitySpec,
  ctx: FacilityVerifyContext,
): boolean {
  if (spec.kind === 'reward_building' && spec.maxCountPerCity === 1) {
    return hasDuplicateRewardBuilding(ctx.objectsMap, raw);
  }
  if (spec.hubUniqueGroup) {
    return hasDuplicateHubInGroup(
      ctx.objectsMap,
      raw,
      spec.hubUniqueGroup,
      ctx.validDemolishObjectIds,
    );
  }
  return false;
}

function checkCatalogMetadata(
  raw: SyncFacilityObject,
  spec: FacilitySpec,
  ctx: FacilityVerifyContext,
  clips: FacilityClipSink,
): boolean {
  if (ctx.levelIdx + 1 < spec.unlockLevel) {
    clips.add('FACILITY_LEVEL_LOCKED');
    return false;
  }
  const footprintMismatch =
    spec.footprint !== null &&
    (raw.width !== spec.footprint.width || raw.depth !== spec.footprint.depth);
  if (footprintMismatch || hasUniqueLimitConflict(raw, spec, ctx)) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  if (ctx.cityClimate !== undefined && !isFacilityClimateAllowed(spec.climate, ctx.cityClimate)) {
    clips.add('FACILITY_CLIMATE_INVALID');
    return false;
  }
  return true;
}

interface FacilityUpsertChange {
  readonly prev: SyncFacilityObject | undefined;
  readonly mutation: FacilityMutationKind;
}

function needsRoadAdjacencyCheck(
  spec: FacilitySpec,
  change: FacilityUpsertChange,
  ctx: FacilityVerifyContext,
): boolean {
  if (!spec.requiresRoadAdjacency || ctx.isBaselineRebuild) return false;
  if (
    change.mutation === 'new' ||
    change.mutation === 'morphed' ||
    change.mutation === 'replace_kind'
  ) {
    return true;
  }
  return change.mutation === 'upgrade' && change.prev?.status !== 'upgrading';
}

function checkCatalogTerrainAndEmptyLand(
  raw: SyncFacilityObject,
  spec: FacilitySpec,
  change: FacilityUpsertChange,
  ctx: FacilityVerifyContext,
  clips: FacilityClipSink,
): boolean {
  if (needsRoadAdjacencyCheck(spec, change, ctx) && !hasAdjacentNormalRoad(ctx.roadsMap, raw)) {
    clips.add('FACILITY_TERRAIN_INVALID');
    return false;
  }
  if (
    ctx.terrain &&
    !validateFacilityTerrain(ctx.terrain, raw, spec.terrainRule, ctx.config, ctx.terrainBatchCache)
      .ok
  ) {
    clips.add('FACILITY_TERRAIN_INVALID');
    return false;
  }
  if (!spec.allowExpropriate && isCentralParkLandOccupied(raw, ctx)) {
    clips.add('FACILITY_TERRAIN_INVALID');
    return false;
  }
  return true;
}

function checkCatalogFacilitySpec(
  raw: SyncFacilityObject,
  spec: FacilitySpec,
  change: FacilityUpsertChange,
  ctx: FacilityVerifyContext,
  clips: FacilityClipSink,
): boolean {
  return (
    checkCatalogMetadata(raw, spec, ctx, clips) &&
    checkCatalogTerrainAndEmptyLand(raw, spec, change, ctx, clips)
  );
}

function isLockedInterchange(raw: SyncFacilityObject, levelIdx: number): boolean {
  return (
    raw.kind === 'transport_facility' &&
    raw.subtype === 'interchange' &&
    levelIdx + 1 < getRoadUnlockLevel('highway')
  );
}

function exceedsCityFacilityCap(
  prev: SyncFacilityObject | undefined,
  ctx: FacilityVerifyContext,
): boolean {
  return prev === undefined && ctx.objectsMap.size >= MAX_FACILITIES_PER_CITY;
}

/**
 * 校验设施上报是否满足白名单、数量上限、解锁等级、配置占地、奖励建筑唯一性与气候互斥，
 * 以及（传入地形时）地形与中央公园纯空地条件；拒绝时向 `clips` 写入精确审计码。
 */
export function validateFacilityUpsertAllowed(
  raw: SyncFacilityObject,
  ctx: FacilityVerifyContext,
  clips: FacilityClipSink,
  mutation?: FacilityMutationKind,
): boolean {
  const prev = ctx.objectsMap.get(raw.id);
  if (
    !isKnownFacility(raw, ctx.config) ||
    !isFacilityFootprintInBounds(raw) ||
    exceedsCityFacilityCap(prev, ctx)
  ) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  const change: FacilityUpsertChange = {
    prev,
    mutation: mutation ?? classifyFacilityMutation(raw, prev, ctx.config),
  };
  const spec = getFacilitySpec(raw.kind, raw.subtype, raw.level, ctx.config);
  if (spec && !checkCatalogFacilitySpec(raw, spec, change, ctx, clips)) {
    return false;
  }
  if (
    hasOtherFacilityInRect(ctx.objectsMap, raw, ctx.facilityOccupancy) ||
    (!spec && isLockedInterchange(raw, ctx.levelIdx))
  ) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  return true;
}

function hasSameFootprint(a: FacilityFootprintRect, b: FacilityFootprintRect): boolean {
  return (
    a.anchorX === b.anchorX && a.anchorY === b.anchorY && a.width === b.width && a.depth === b.depth
  );
}

function classifySameUtilityPlantKey(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject,
): FacilityMutationKind {
  if (raw.level === prev.level) {
    return hasSameFootprint(raw, prev) ? 'unchanged' : 'rejected';
  }
  if (!rectsOverlap(raw, prev)) return 'rejected';
  return raw.level > prev.level ? 'upgrade' : 'downgrade';
}

function classifyUtilityPlantMutation(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject,
): FacilityMutationKind {
  const prevKey = normalizeUtilityPlantSubtype(prev.subtype);
  const rawKey = normalizeUtilityPlantSubtype(raw.subtype);
  if (!prevKey || !rawKey) return 'morphed';
  if (!isObjectOperational(prev.status)) {
    const sameSpec = prevKey === rawKey && raw.level === prev.level && hasSameFootprint(raw, prev);
    return sameSpec ? 'unchanged' : 'rejected';
  }
  if (prevKey === rawKey) {
    return classifySameUtilityPlantKey(raw, prev);
  }
  if (getUtilityResourceCategory(prevKey) === getUtilityResourceCategory(rawKey)) {
    return rectsOverlap(raw, prev) ? 'replace_kind' : 'rejected';
  }
  return 'morphed';
}

function classifyAirportUpgradeMutation(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject,
): FacilityMutationKind | undefined {
  const prevHub = normalizeTransportHubSubtype(prev.subtype, prev.level);
  const rawHub = normalizeTransportHubSubtype(raw.subtype, raw.level);
  if (prevHub !== 'domesticAirport' || rawHub !== 'internationalAirport') return undefined;
  if (!isObjectOperational(prev.status) || !rectsOverlap(raw, prev)) return 'rejected';
  return 'upgrade';
}

function hasSameNormalizedSubtype(
  prev: SyncFacilityObject,
  raw: SyncFacilityObject,
  config: BalanceConfig,
): boolean {
  const prevNorm = normalizeFacilitySubtype(prev.kind, prev.subtype, config);
  const rawNorm = normalizeFacilitySubtype(raw.kind, raw.subtype, config);
  return prevNorm !== undefined ? prevNorm === rawNorm : prev.subtype === raw.subtype;
}

function classifySpecialFacilityMutation(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject,
): FacilityMutationKind | undefined {
  if (prev.kind === 'utility_plant' && raw.kind === 'utility_plant') {
    return classifyUtilityPlantMutation(raw, prev);
  }
  if (prev.kind === 'transport_facility' && raw.kind === 'transport_facility') {
    return classifyAirportUpgradeMutation(raw, prev);
  }
  return undefined;
}

/** 分类新上报设施相对既有同 ID 设施的变更类型（新造、升级、降级、同类换种类、跨类变形、未变或拒绝）。 */
export function classifyFacilityMutation(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  config: BalanceConfig,
): FacilityMutationKind {
  if (!prev) return 'new';
  const special = classifySpecialFacilityMutation(raw, prev);
  if (special !== undefined) return special;
  if (prev.kind !== raw.kind || !hasSameNormalizedSubtype(prev, raw, config)) {
    return 'morphed';
  }
  if (!hasSameFootprint(raw, prev) || raw.level < prev.level) {
    return 'rejected';
  }
  return raw.level > prev.level ? 'upgrade' : 'unchanged';
}

function isValidUtilityTier(level: number): boolean {
  return Number.isSafeInteger(level) && level >= 1 && level <= 3;
}

/** 判断设施是否为国内机场向国际机场原地升级的目标合法性。 */
export function isAirportUpgradeTargetUnlocked(
  obj: SyncFacilityObject,
  cityLevel: number,
  config: BalanceConfig,
): boolean {
  if (obj.kind !== 'transport_facility') return false;
  if (normalizeTransportHubSubtype(obj.subtype, obj.level) !== 'domesticAirport') return false;
  const target = getFacilitySpec('transport_facility', 'internationalAirport', 2, config);
  return target !== undefined && cityLevel >= target.unlockLevel;
}

/** 检查水电燃气厂或国内机场的升级目标等级是否对当前城市等级解锁。 */
export function isUtilityUpgradeTargetLevelUnlocked(
  obj: SyncFacilityObject,
  toLevel: number,
  cityLevel: number,
  config: BalanceConfig,
): boolean {
  if (isAirportUpgradeTargetUnlocked(obj, cityLevel, config)) {
    return toLevel >= 1 && toLevel <= 2;
  }
  const curKey =
    obj.kind === 'utility_plant' && isValidUtilityTier(toLevel)
      ? normalizeUtilityPlantSubtype(obj.subtype)
      : undefined;
  if (!curKey) return false;
  const category = getUtilityResourceCategory(curKey);
  return ALL_UTILITY_PLANT_KEYS.some((key) => {
    if (getUtilityResourceCategory(key) !== category) return false;
    const spec = getFacilitySpec('utility_plant', key, toLevel, config);
    return spec !== undefined && cityLevel >= spec.unlockLevel;
  });
}

function computeBaselineAirportUpgradeMaxCost(
  obj: SyncFacilityObject,
  config: BalanceConfig,
): { maxUpgradeCost: number; maxExpansionTiles: number } {
  const target = getFacilitySpec('transport_facility', 'internationalAirport', 2, config);
  const prevCost = getFacilityBuildCost(obj, config);
  const prevArea = obj.width * obj.depth;
  const nextArea = target?.footprint ? target.footprint.width * target.footprint.depth : prevArea;
  return {
    maxUpgradeCost: target ? Math.max(0, target.buildCost - prevCost) : 0,
    maxExpansionTiles: Math.max(0, nextArea - 1),
  };
}

function computeUtilityUpgradeCandidateCost(
  key: string,
  curKey: string,
  curLevel: number,
  toLevel: number,
  costs: { specCost: number; prevCost: number },
): number {
  if (key !== curKey) return costs.specCost;
  return toLevel > curLevel ? Math.max(0, costs.specCost - costs.prevCost) : 0;
}

/** 计算基线重建时在建水电燃气厂或国内机场升级工单的权威最大合法造价与扩容格数上限。 */
export function computeBaselineUtilityUpgradeMaxCost(
  obj: SyncFacilityObject,
  toLevel: number,
  cityLevel: number,
  config: BalanceConfig,
): { maxUpgradeCost: number; maxExpansionTiles: number } {
  if (isAirportUpgradeTargetUnlocked(obj, cityLevel, config)) {
    return computeBaselineAirportUpgradeMaxCost(obj, config);
  }
  const curKey = isValidUtilityTier(toLevel)
    ? normalizeUtilityPlantSubtype(obj.subtype)
    : undefined;
  if (!curKey) return { maxUpgradeCost: 0, maxExpansionTiles: 0 };
  const category = getUtilityResourceCategory(curKey);
  const prevCost = getFacilityBuildCost(obj, config);
  const prevArea = obj.width * obj.depth;
  let maxUpgradeCost = 0;
  let maxExpansionTiles = 0;
  for (const key of ALL_UTILITY_PLANT_KEYS) {
    if (getUtilityResourceCategory(key) !== category) continue;
    const spec = getFacilitySpec('utility_plant', key, toLevel, config);
    if (!spec || cityLevel < spec.unlockLevel) continue;
    const cost = computeUtilityUpgradeCandidateCost(key, curKey, obj.level, toLevel, {
      specCost: spec.buildCost,
      prevCost,
    });
    maxUpgradeCost = Math.max(maxUpgradeCost, cost);
    const area = spec.footprint ? spec.footprint.width * spec.footprint.depth : prevArea;
    maxExpansionTiles = Math.max(maxExpansionTiles, Math.max(0, area - prevArea));
  }
  return { maxUpgradeCost, maxExpansionTiles };
}

/** 计算设施变更的权威建造成本下限（同种升级按差价、降级 0 元、换种类与新造按全价）。 */
export function computeFacilityMutationCost(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: Exclude<FacilityMutationKind, 'rejected'>,
  config: BalanceConfig,
): number {
  if (mutation === 'downgrade' || mutation === 'unchanged') return 0;
  const toCost = getFacilityBuildCost(raw, config);
  if (mutation === 'upgrade' && prev) {
    const fromCost = getFacilityBuildCost(prev, config);
    return Math.max(0, toCost - fromCost);
  }
  return toCost;
}

/** 计算同种水电燃气厂从 `fromLevel` 升至 `toLevel` 的按差价比例工期（现实秒）。 */
export function computeUtilityUpgradeMinDurationSec(
  obj: SyncFacilityObject,
  fromLevel: number,
  toLevel: number,
  config: BalanceConfig,
): number {
  const targetObj: SyncFacilityObject = { ...obj, level: toLevel };
  const toDurationSec = getFacilityConstructionSec(targetObj, config);
  if (obj.kind !== 'utility_plant' || toLevel <= fromLevel || fromLevel < 1) {
    return toDurationSec;
  }
  const toCost = getFacilityBuildCost(targetObj, config);
  const fromCost = getFacilityBuildCost({ ...obj, level: fromLevel }, config);
  const diffCost = Math.max(0, toCost - fromCost);
  return toCost > 0 ? mulDivCeil(toDurationSec, diffCost, toCost) : toDurationSec;
}

/** 计算设施变更的权威最小工期（同种水电厂升级按差价比例，降级与换种类按目标全工期）。 */
export function computeFacilityMutationDurationSec(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: Exclude<FacilityMutationKind, 'rejected'>,
  config: BalanceConfig,
): number {
  if (
    mutation === 'upgrade' &&
    prev?.kind === 'utility_plant' &&
    raw.kind === 'utility_plant' &&
    raw.level > prev.level
  ) {
    return computeUtilityUpgradeMinDurationSec(raw, prev.level, raw.level, config);
  }
  return getFacilityConstructionSec(raw, config);
}
