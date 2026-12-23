/** 服务端核对并写入楼房改动：占地、分区和密度、搬空与拆除的期限，以及楼房踩掉的森林。 */

import type { SyncBuilding, SyncChanges, SyncConstruction } from '@city-link/protocol';
import { encodeDensityTier, encodeZoneType } from './codec-sections';
import type { BalanceConfig } from './config/types';
import { clampInt } from './fixed-math';
import {
  clampDetachedDemolishingCapacity,
  clampVacatingBuildingCapacity,
  collectBuildingForestTiles,
  isBuildingTypeDensityUnlocked,
  verifyBuildingUpsert,
} from './sync-building-verify';
import type { BuildingVerifyContext } from './sync-building-verify';
import type { RolledBackMaxDensity } from './sync-construction-cancel';
import {
  indexById,
  MAP_GRID_SIZE,
  MAP_TILE_COUNT,
  MS_PER_SEC,
  sortedValuesById,
} from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';

const MAX_BUILDINGS_PER_CITY = 16_384;
const MAX_BUILDING_FOOTPRINT_DIM = 16;

function isBuildingFootprintValid(raw: SyncBuilding): boolean {
  return (
    raw.width >= 1 &&
    raw.width <= MAX_BUILDING_FOOTPRINT_DIM &&
    raw.depth >= 1 &&
    raw.depth <= MAX_BUILDING_FOOTPRINT_DIM &&
    raw.anchorX >= 0 &&
    raw.anchorY >= 0 &&
    raw.anchorX + raw.width <= MAP_GRID_SIZE &&
    raw.anchorY + raw.depth <= MAP_GRID_SIZE
  );
}

function isSameBuildingFootprintAndType(raw: SyncBuilding, prev: SyncBuilding): boolean {
  return (
    raw.anchorX === prev.anchorX &&
    raw.anchorY === prev.anchorY &&
    raw.width === prev.width &&
    raw.depth === prev.depth &&
    raw.type === prev.type
  );
}

function overlapsRolledBackCreatedZone(
  b: SyncBuilding,
  rolledBackCreatedZoneByTile: ReadonlyMap<number, number>,
): boolean {
  if (rolledBackCreatedZoneByTile.size === 0) return false;
  const bZone = encodeZoneType(b.type);
  for (let dy = 0; dy < b.depth; dy++) {
    const rowStart = (b.anchorY + dy) * MAP_GRID_SIZE + b.anchorX;
    for (let dx = 0; dx < b.width; dx++) {
      if (rolledBackCreatedZoneByTile.get(rowStart + dx) === bZone) return true;
    }
  }
  return false;
}

function exceedsRolledBackZoneDensity(
  b: SyncBuilding,
  rolledBackMaxDensityByTile: ReadonlyMap<number, RolledBackMaxDensity>,
): boolean {
  if (rolledBackMaxDensityByTile.size === 0) return false;
  const bZone = encodeZoneType(b.type);
  const bDensity = encodeDensityTier(b.density);
  for (let dy = 0; dy < b.depth; dy++) {
    const rowStart = (b.anchorY + dy) * MAP_GRID_SIZE + b.anchorX;
    for (let dx = 0; dx < b.width; dx++) {
      const cap = rolledBackMaxDensityByTile.get(rowStart + dx);
      if (cap?.zone === bZone && bDensity > cap.maxDensity) return true;
    }
  }
  return false;
}

function isBuildingInvalidatedByZoneUndo(
  b: SyncBuilding,
  params: Pick<BuildingApplyParams, 'rolledBackCreatedZoneByTile' | 'rolledBackMaxDensityByTile'>,
): boolean {
  return (
    overlapsRolledBackCreatedZone(b, params.rolledBackCreatedZoneByTile) ||
    exceedsRolledBackZoneDensity(b, params.rolledBackMaxDensityByTile)
  );
}

function isExistingBuildingZoneMatched(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  sameExisting: boolean,
  params: BuildingApplyParams,
): boolean {
  const allowHigherDensity =
    (params.isBaselineRebuild && isBuildingTypeDensityUnlocked(raw, params.levelIdx + 1)) ||
    (sameExisting &&
      prev !== undefined &&
      encodeDensityTier(raw.density) <= encodeDensityTier(prev.density));
  return isBuildingFootprintInZone(raw, params.zoneGrid, params.densityGrid, allowHigherDensity);
}

function isVacatingBuildingPlacementAllowed(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  sameExisting: boolean,
  params: BuildingApplyParams,
): boolean {
  if (params.isBaselineRebuild) {
    const vacateMs = params.config.time.constructionSec.expropriateOrDisconnectVacate * MS_PER_SEC;
    const statusSince = Math.min(raw.statusSince, params.serverNow);
    return (
      isBuildingTypeDensityUnlocked(raw, params.levelIdx + 1) &&
      statusSince + vacateMs > params.serverNow
    );
  }
  if (!sameExisting || !prev || isBuildingInvalidatedByZoneUndo(raw, params)) return false;
  if (prev.status === 'demolishing') {
    return isExistingBuildingZoneMatched(raw, prev, sameExisting, params);
  }
  return encodeDensityTier(raw.density) <= encodeDensityTier(prev.density);
}

function isBuildingFootprintInZone(
  raw: SyncBuilding,
  zoneGrid: Uint8Array,
  densityGrid: Uint8Array,
  allowHigherDensity: boolean,
): boolean {
  const expectedZone = encodeZoneType(raw.type);
  const reqDensity = encodeDensityTier(raw.density);
  for (let dy = 0; dy < raw.depth; dy++) {
    const rowStart = (raw.anchorY + dy) * MAP_GRID_SIZE + raw.anchorX;
    for (let dx = 0; dx < raw.width; dx++) {
      const idx = rowStart + dx;
      if ((zoneGrid[idx] ?? 0) !== expectedZone) return false;
      if (!allowHigherDensity && reqDensity > (densityGrid[idx] ?? 0)) return false;
    }
  }
  return true;
}

function isBuildingWithinMatchingZone(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
): boolean {
  const sameExisting = prev !== undefined && isSameBuildingFootprintAndType(raw, prev);
  if (raw.status === 'vacating') {
    return isVacatingBuildingPlacementAllowed(raw, prev, sameExisting, params);
  }
  if (isBuildingInvalidatedByZoneUndo(raw, params)) {
    return false;
  }
  if (isExistingBuildingZoneMatched(raw, prev, sameExisting, params)) {
    return true;
  }
  return (
    raw.status === 'demolishing' &&
    sameExisting &&
    encodeDensityTier(raw.density) <= encodeDensityTier(prev.density) &&
    (prev.status === 'vacating' || prev.status === 'demolishing')
  );
}

function hasBuildingOverlap(raw: SyncBuilding, occupied: Uint32Array): boolean {
  for (let dy = 0; dy < raw.depth; dy++) {
    const rowStart = (raw.anchorY + dy) * MAP_GRID_SIZE + raw.anchorX;
    for (let dx = 0; dx < raw.width; dx++) {
      const occupant = occupied[rowStart + dx] ?? 0;
      if (occupant !== 0 && occupant !== raw.id) {
        return true;
      }
    }
  }
  return false;
}

function fillBuildingFootprint(b: SyncBuilding, occupied: Uint32Array, value: number): void {
  for (let dy = 0; dy < b.depth; dy++) {
    const rowStart = (b.anchorY + dy) * MAP_GRID_SIZE + b.anchorX;
    for (let dx = 0; dx < b.width; dx++) {
      const idx = rowStart + dx;
      if (value !== 0 || occupied[idx] === b.id) {
        occupied[idx] = value;
      }
    }
  }
}

/** 核对一批楼房改动所需的城市状态。 */
export interface BuildingApplyParams extends BuildingVerifyContext {
  zoneGrid: Uint8Array;
  densityGrid: Uint8Array;
  clearedForestSet: ReadonlySet<number>;
  isBaselineRebuild: boolean;
  windowStart: number;
  serverNow: number;
  constructionsMap: Map<number, SyncConstruction>;
  rolledBackCreatedZoneByTile: ReadonlyMap<number, number>;
  rolledBackMaxDensityByTile: ReadonlyMap<number, RolledBackMaxDensity>;
  /** 本批需付清林费（或抵扣已预付清林费）的新踩森林格，仅传入地形时收集。 */
  requiredForestOut: Set<number> | undefined;
}

function isBuildingPlacementValid(
  raw: SyncBuilding,
  ctx: {
    prev: SyncBuilding | undefined;
    isOverCount: boolean;
    occupied: Uint32Array;
    params: BuildingApplyParams;
  },
  clips: ClipCollector,
): boolean {
  if (!isBuildingTypeDensityUnlocked(raw, ctx.params.levelIdx + 1)) {
    clips.add('ZONE_LEVEL_LOCKED');
  } else if (!isBuildingFootprintValid(raw)) {
    clips.add('BUILDING_FOOTPRINT_INVALID');
  } else if (ctx.isOverCount) {
    clips.add('BUILDING_COUNT_CAPPED');
  } else if (!isBuildingWithinMatchingZone(raw, ctx.prev, ctx.params)) {
    clips.add('BUILDING_OUTSIDE_ZONE');
  } else if (hasBuildingOverlap(raw, ctx.occupied)) {
    clips.add('BUILDING_OVERLAP');
  } else {
    return true;
  }
  return false;
}

function findDemolishConstructionUndoUntil(
  buildingId: number,
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
): number | undefined {
  let earliest: number | undefined;
  for (const c of constructionsMap.values()) {
    if (c.kind === 'demolish' && c.objectId === buildingId) {
      earliest = earliest === undefined ? c.undoUntil : Math.min(earliest, c.undoUntil);
    }
  }
  return earliest;
}

function resolveDemolishingDeadline(
  b: SyncBuilding,
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  config: BalanceConfig,
): number {
  const undoWindowMs = config.time.operation.undoWindowSec * MS_PER_SEC;
  const byStatusSince = b.statusSince + undoWindowMs;
  const constructionUndoUntil = findDemolishConstructionUndoUntil(b.id, constructionsMap);
  return constructionUndoUntil !== undefined
    ? Math.min(constructionUndoUntil, byStatusSince)
    : byStatusSince;
}

function deleteDemolishConstructionsForBuilding(
  constructionsMap: Map<number, SyncConstruction>,
  buildingId: number,
): void {
  for (const [id, item] of constructionsMap.entries()) {
    if (item.kind === 'demolish' && item.objectId === buildingId) {
      constructionsMap.delete(id);
    }
  }
}

function normalizeVacatingUpsert(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
): { expired: boolean; building: SyncBuilding } {
  const authStatusSince =
    !params.isBaselineRebuild && prev?.status === 'vacating'
      ? Math.min(prev.statusSince, params.serverNow)
      : Math.min(raw.statusSince, params.serverNow);
  const vacateMs = params.config.time.constructionSec.expropriateOrDisconnectVacate * MS_PER_SEC;
  if (params.serverNow >= authStatusSince + vacateMs) {
    return { expired: true, building: raw };
  }
  const building =
    authStatusSince === raw.statusSince ? raw : { ...raw, statusSince: authStatusSince };
  return { expired: false, building };
}

function normalizeDemolishingUpsert(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
): { expired: boolean; building: SyncBuilding } {
  const authStatusSince =
    !params.isBaselineRebuild && prev?.status === 'demolishing'
      ? Math.min(prev.statusSince, params.serverNow)
      : clampInt(raw.statusSince, params.windowStart, params.serverNow);
  const building =
    authStatusSince === raw.statusSince ? raw : { ...raw, statusSince: authStatusSince };
  const deadline = resolveDemolishingDeadline(building, params.constructionsMap, params.config);
  return { expired: params.serverNow >= deadline, building };
}

function normalizeBuildingStatusUpsert(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
): { expired: boolean; building: SyncBuilding } {
  if (raw.status === 'vacating') return normalizeVacatingUpsert(raw, prev, params);
  if (raw.status === 'demolishing') return normalizeDemolishingUpsert(raw, prev, params);
  return { expired: false, building: raw };
}

function removeBuildingDuringSweep(
  id: number,
  buildingsMap: Map<number, SyncBuilding>,
  constructionsMap: Map<number, SyncConstruction>,
): void {
  buildingsMap.delete(id);
  deleteDemolishConstructionsForBuilding(constructionsMap, id);
}

function sweepPostUpsertBuildings(
  buildingsMap: Map<number, SyncBuilding>,
  params: BuildingApplyParams,
  clips: ClipCollector,
): void {
  for (const [id, b] of Array.from(buildingsMap.entries())) {
    if (isBuildingInvalidatedByZoneUndo(b, params)) {
      removeBuildingDuringSweep(id, buildingsMap, params.constructionsMap);
      continue;
    }
    if (b.status === 'vacating') {
      const clamped = clampVacatingBuildingCapacity(b, params.serverNow, params.config, clips);
      if (!clamped) removeBuildingDuringSweep(id, buildingsMap, params.constructionsMap);
      else if (clamped !== b) buildingsMap.set(id, clamped);
    } else if (
      b.status === 'demolishing' &&
      params.serverNow >= resolveDemolishingDeadline(b, params.constructionsMap, params.config)
    ) {
      removeBuildingDuringSweep(id, buildingsMap, params.constructionsMap);
    }
  }
}

function removeBuildingFromApplyMaps(
  prev: SyncBuilding,
  buildingsMap: Map<number, SyncBuilding>,
  occupied: Uint32Array,
  constructionsMap: Map<number, SyncConstruction>,
): void {
  fillBuildingFootprint(prev, occupied, 0);
  buildingsMap.delete(prev.id);
  deleteDemolishConstructionsForBuilding(constructionsMap, prev.id);
}

function applyDetachedDemolishingClamp(
  clean: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
  clips: ClipCollector,
): SyncBuilding | undefined {
  if (clean.status !== 'demolishing' || !prev) return clean;
  const sameExisting = isSameBuildingFootprintAndType(clean, prev);
  if (isExistingBuildingZoneMatched(clean, prev, sameExisting, params)) return clean;
  return clampDetachedDemolishingCapacity(clean, prev, params.serverNow, params.config, clips);
}

function commitVerifiedBuilding(
  clean: SyncBuilding,
  prev: SyncBuilding | undefined,
  buildingsMap: Map<number, SyncBuilding>,
  occupied: Uint32Array,
  params: BuildingApplyParams,
): void {
  if (prev) fillBuildingFootprint(prev, occupied, 0);
  fillBuildingFootprint(clean, occupied, clean.id);
  if (params.terrain && params.requiredForestOut) {
    collectBuildingForestTiles(
      clean,
      params.terrain,
      params.clearedForestSet,
      params.requiredForestOut,
    );
  }
  buildingsMap.set(clean.id, clean);
}

function processSingleBuildingUpsert(
  raw: SyncBuilding,
  buildingsMap: Map<number, SyncBuilding>,
  occupied: Uint32Array,
  params: BuildingApplyParams,
  clips: ClipCollector,
): void {
  const prev = buildingsMap.get(raw.id);
  const normalized = normalizeBuildingStatusUpsert(raw, prev, params);
  if (normalized.expired) {
    if (prev) removeBuildingFromApplyMaps(prev, buildingsMap, occupied, params.constructionsMap);
    return;
  }
  const candidate = normalized.building;
  const isOverCount = !prev && buildingsMap.size >= MAX_BUILDINGS_PER_CITY;
  if (!isBuildingPlacementValid(candidate, { prev, isOverCount, occupied, params }, clips)) return;
  const verified = verifyBuildingUpsert(candidate, params, clips);
  if (!verified) return;
  const clean = applyDetachedDemolishingClamp(verified, prev, params, clips);
  if (!clean) {
    if (prev) removeBuildingFromApplyMaps(prev, buildingsMap, occupied, params.constructionsMap);
    return;
  }
  commitVerifiedBuilding(clean, prev, buildingsMap, occupied, params);
}

/** 先拆后建地核对一批楼房改动，返回按编号升序的已核楼房。 */
export function applyBuildingChanges(
  prevBuildings: readonly SyncBuilding[],
  changes: SyncChanges,
  params: BuildingApplyParams,
  clips: ClipCollector,
): SyncBuilding[] {
  const buildingsMap = indexById(prevBuildings);
  for (const id of changes.buildingsRemove) {
    buildingsMap.delete(id);
    deleteDemolishConstructionsForBuilding(params.constructionsMap, id);
  }
  const occupied = new Uint32Array(MAP_TILE_COUNT);
  for (const existing of buildingsMap.values()) {
    fillBuildingFootprint(existing, occupied, existing.id);
  }
  for (const raw of changes.buildingsUpsert) {
    processSingleBuildingUpsert(raw, buildingsMap, occupied, params, clips);
  }
  sweepPostUpsertBuildings(buildingsMap, params, clips);
  return sortedValuesById(buildingsMap);
}
