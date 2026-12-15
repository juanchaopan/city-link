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
  getUtilityResourceCategory,
  isFacilityClimateAllowed,
  normalizeFacilitySubtype,
  normalizeUtilityPlantSubtype,
  validateFacilityTerrain,
} from './facility-catalog';
import type { FacilityFootprintRect, FacilitySpec } from './facility-catalog';
import { mulDivCeil } from './fixed-math';
import { getRoadUnlockLevel } from './road-geometry';
import { getFacilityBuildCost, getFacilityConstructionSec, isKnownFacility } from './sync-costs';
import type { SimTerrainView } from './terrain-view';

const MAP_GRID_SIZE = 256;
const MAX_FACILITY_FOOTPRINT_DIM = 64;
const MAX_FACILITIES_PER_CITY = 16_384;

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
  readonly cityClimate: Climate | undefined;
  readonly terrain: SimTerrainView | undefined;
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

function rectsOverlap(a: FacilityFootprintRect, b: FacilityFootprintRect): boolean {
  return (
    a.anchorX < b.anchorX + b.width &&
    a.anchorX + a.width > b.anchorX &&
    a.anchorY < b.anchorY + b.depth &&
    a.anchorY + a.depth > b.anchorY
  );
}

function hasZoneInRect(zoneGrid: Uint8Array, rect: FacilityFootprintRect): boolean {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * MAP_GRID_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      if ((zoneGrid[row + rect.anchorX + dx] ?? 0) !== 0) {
        return true;
      }
    }
  }
  return false;
}

function hasTilesInRect(
  segments: Iterable<{ readonly tiles: readonly number[] }>,
  rect: FacilityFootprintRect,
): boolean {
  const xEnd = rect.anchorX + rect.width;
  const yEnd = rect.anchorY + rect.depth;
  for (const seg of segments) {
    for (const tile of seg.tiles) {
      const tx = tile & 255;
      const ty = tile >> 8;
      if (tx >= rect.anchorX && tx < xEnd && ty >= rect.anchorY && ty < yEnd) {
        return true;
      }
    }
  }
  return false;
}

function hasOtherFacilityInRect(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  raw: SyncFacilityObject,
): boolean {
  for (const other of objectsMap.values()) {
    if (other.id !== raw.id && rectsOverlap(raw, other)) {
      return true;
    }
  }
  return false;
}

function isCentralParkLandOccupied(raw: SyncFacilityObject, ctx: FacilityVerifyContext): boolean {
  if (hasZoneInRect(ctx.zoneGrid, raw)) return true;
  if (ctx.existingBuildings.some((b) => rectsOverlap(raw, b))) return true;
  if (hasTilesInRect(ctx.roadsMap.values(), raw)) return true;
  if (hasTilesInRect(ctx.railsMap.values(), raw)) return true;
  return hasOtherFacilityInRect(ctx.objectsMap, raw);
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
  if (footprintMismatch) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  if (spec.maxCountPerCity === 1 && hasDuplicateRewardBuilding(ctx.objectsMap, raw)) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  if (ctx.cityClimate !== undefined && !isFacilityClimateAllowed(spec.climate, ctx.cityClimate)) {
    clips.add('FACILITY_CLIMATE_INVALID');
    return false;
  }
  return true;
}

function checkCatalogTerrainAndEmptyLand(
  raw: SyncFacilityObject,
  spec: FacilitySpec,
  ctx: FacilityVerifyContext,
  clips: FacilityClipSink,
): boolean {
  if (ctx.terrain && !validateFacilityTerrain(ctx.terrain, raw, spec.terrainRule, ctx.config).ok) {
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
  ctx: FacilityVerifyContext,
  clips: FacilityClipSink,
): boolean {
  return (
    checkCatalogMetadata(raw, spec, ctx, clips) &&
    checkCatalogTerrainAndEmptyLand(raw, spec, ctx, clips)
  );
}

/**
 * 校验设施上报是否满足白名单、数量上限、解锁等级、配置占地、奖励建筑唯一性与气候互斥，
 * 以及（传入地形时）地形与中央公园纯空地条件；拒绝时向 `clips` 写入精确审计码。
 */
export function validateFacilityUpsertAllowed(
  raw: SyncFacilityObject,
  ctx: FacilityVerifyContext,
  clips: FacilityClipSink,
): boolean {
  if (!isKnownFacility(raw, ctx.config) || !isFacilityFootprintInBounds(raw)) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  if (!ctx.objectsMap.has(raw.id) && ctx.objectsMap.size >= MAX_FACILITIES_PER_CITY) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  const spec = getFacilitySpec(raw.kind, raw.subtype, raw.level, ctx.config);
  if (spec) {
    return checkCatalogFacilitySpec(raw, spec, ctx, clips);
  }
  if (raw.kind === 'transport_facility' && raw.subtype === 'interchange') {
    if (ctx.levelIdx + 1 < getRoadUnlockLevel('highway')) {
      clips.add('FACILITY_REJECTED');
      return false;
    }
  }
  return true;
}

function classifyUtilityPlantMutation(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject,
): FacilityMutationKind {
  const prevKey = normalizeUtilityPlantSubtype(prev.subtype);
  const rawKey = normalizeUtilityPlantSubtype(raw.subtype);
  if (!prevKey || !rawKey) return 'morphed';
  if (prevKey === rawKey) {
    if (raw.level > prev.level) return 'upgrade';
    if (raw.level < prev.level) return 'downgrade';
    return 'unchanged';
  }
  return getUtilityResourceCategory(prevKey) === getUtilityResourceCategory(rawKey)
    ? 'replace_kind'
    : 'morphed';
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

/** 分类新上报设施相对既有同 ID 设施的变更类型（新造、升级、降级、同类换种类、跨类变形、未变或拒绝）。 */
export function classifyFacilityMutation(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  config: BalanceConfig,
): FacilityMutationKind {
  if (!prev) return 'new';
  if (prev.kind === 'utility_plant' && raw.kind === 'utility_plant') {
    return classifyUtilityPlantMutation(raw, prev);
  }
  const prevArea = prev.width * prev.depth;
  const nextArea = raw.width * raw.depth;
  if (
    prev.kind !== raw.kind ||
    !hasSameNormalizedSubtype(prev, raw, config) ||
    nextArea > prevArea
  ) {
    return 'morphed';
  }
  if (nextArea < prevArea || raw.level < prev.level) {
    return 'rejected';
  }
  return raw.level > prev.level ? 'upgrade' : 'unchanged';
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
