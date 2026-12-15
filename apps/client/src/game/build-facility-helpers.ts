import {
  type ActionFailure,
  type BalanceConfig,
  type CitySimState,
  type DemolishPreview,
  type FacilityActionFailure,
  type FacilityBrushPreview,
  type FacilityDemolishPreview,
  type FacilitySpec,
  type FacilitySyncDelta,
  type FacilityUndoRecord,
  hasCentralParkEmptyLand,
  isFlatTile,
  isWaterAt,
  type PlaceFacilityPreview,
  SIM_MAP_SIZE,
  type SimTerrainView,
  tileIndexOf,
  validateFacilityTerrain,
} from '@city-link/sim';
import type { BuildSyncBatchInput } from './build-zone-helpers';
import { collectTilesForRect } from './city-sim-bridge';

const MAX_HIGHLIGHT_SPAN = 48;
const MAX_HIGHLIGHT_TILES = 2_048;

/** 视口格坐标范围（用于按视口采样合法地形发亮格，避免全图每帧 65536 次重算）。 */
export interface TileViewportBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/** 将 `libs/sim` 产出的 `FacilitySyncDelta` 转换为 `SyncController.enqueueLocalChanges` 入参。 */
export function facilitySyncDeltaToBatchInput(
  delta: FacilitySyncDelta,
  options?: { readonly flushImmediately?: boolean },
): BuildSyncBatchInput {
  return {
    moneyDelta: delta.moneyDelta,
    expenseReported: delta.expenseReported,
    changes: {
      objectsUpsert: delta.objectsUpsert,
      objectsRemove: delta.objectsRemove,
      buildingsUpsert: delta.buildingsUpsert,
      buildingsRemove: delta.buildingsRemove,
      constructionsUpsert: delta.constructionsUpsert,
      constructionsCancel: {
        cancelledIds: delta.cancelledConstructionIds,
        clientCancelledBorderConstructionIds: [],
      },
      clearedForestTiles: delta.clearedForestTiles,
    },
    ...(delta.rolledBackForestTiles !== undefined
      ? { rolledBackForestTiles: delta.rolledBackForestTiles }
      : {}),
    ...(options?.flushImmediately ? { flushImmediately: true } : {}),
  };
}

/** 将 `FacilityActionFailure` 归一化为控制器对外统一的 `ActionFailure`。 */
export function mapFacilityFailureToActionFailure(failure: FacilityActionFailure): ActionFailure {
  if (failure.errorCode === 'LEVEL_LOCKED') {
    return { ok: false, errorCode: 'LEVEL_LOCKED' };
  }
  if (failure.errorCode === 'INSUFFICIENT_FUNDS') {
    return {
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: failure.requiredMoney,
      shortfall: failure.shortfall,
    };
  }
  if (failure.errorCode === 'UNDO_EXPIRED') {
    return { ok: false, errorCode: 'UNDO_EXPIRED' };
  }
  if (failure.errorCode === 'UNDO_NOT_APPLICABLE') {
    return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  }
  if (failure.errorCode === 'CONSTRUCTION_NOT_FOUND') {
    return { ok: false, errorCode: 'CONSTRUCTION_NOT_FOUND' };
  }
  if (failure.errorCode === 'CANNOT_CANCEL_DEMOLISH') {
    return { ok: false, errorCode: 'CANNOT_CANCEL_DEMOLISH' };
  }
  if (failure.errorCode === 'CONSTRUCTION_ALREADY_FINISHED') {
    return { ok: false, errorCode: 'CONSTRUCTION_ALREADY_FINISHED' };
  }
  return { ok: false, errorCode: 'INVALID_PLAN' };
}

/** 收集定点设施放置/换厂涉及的全部标脏格索引。 */
export function collectFacilityPlaceDirtyTiles(
  state: CitySimState,
  preview: PlaceFacilityPreview,
): number[] {
  const tiles: number[] = [...preview.clearedForestTiles];
  if (preview.rect) {
    tiles.push(...collectTilesForRect(preview.rect));
  }
  if (preview.replacedFacilityId !== undefined) {
    const oldFac = state.facilities.get(preview.replacedFacilityId);
    if (oldFac) tiles.push(...collectTilesForRect(oldFac));
  }
  for (const bId of preview.expropriatedBuildingIds) {
    const b = state.buildings.get(bId);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

/** 收集公园/垃圾用地刷子涉及的全部标脏格索引。 */
export function collectFacilityBrushDirtyTiles(
  state: CitySimState,
  preview: FacilityBrushPreview,
): number[] {
  const tiles: number[] = [...preview.validTiles, ...preview.clearedForestTiles];
  for (const bId of preview.expropriatedBuildingIds) {
    const b = state.buildings.get(bId);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

/** 收集设施 10 秒撤销涉及的全部标脏格索引。 */
export function collectFacilityUndoDirtyTiles(
  state: CitySimState,
  record: FacilityUndoRecord,
): number[] {
  const tiles: number[] = [...record.clearedForestTiles];
  for (const snap of record.facilitySnapshots) {
    const current = state.facilities.get(snap.id);
    if (current) tiles.push(...collectTilesForRect(current));
    if (snap.previous) tiles.push(...collectTilesForRect(snap.previous));
  }
  for (const snap of record.buildingSnapshots) {
    const b = state.buildings.get(snap.id);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

/** 将单座设施拆除预览包装为兼容既有 `DemolishPreview` 形状的对象。 */
export function wrapFacilityDemolishAsDemolishPreview(
  preview: FacilityDemolishPreview,
): DemolishPreview {
  const fac = preview.facility;
  const impact = preview.impact;
  return {
    valid: preview.valid,
    canAfford: true,
    canConfirm: preview.canConfirm,
    shortfall: 0,
    roadSegmentIds: [],
    facilityIds: fac ? [fac.id] : [],
    buildingIds: [],
    disconnectedBuildingIds: impact ? [...impact.affectedBuildingIds] : [],
    disconnectedBuildingCount: impact?.affectedBuildingCount ?? 0,
    disconnectedPopulation: impact?.affectedPopulation ?? 0,
    demolishedBuildingPopulation: 0,
    totalAffectedPopulation: impact?.affectedPopulation ?? 0,
    totalCost: 0,
    undoWindowSec: preview.undoWindowSec,
  };
}

function clampHighlightBounds(bounds: TileViewportBounds): TileViewportBounds {
  const rawMinX = Math.max(0, Math.min(SIM_MAP_SIZE - 1, Math.floor(bounds.minX)));
  const rawMaxX = Math.max(rawMinX, Math.min(SIM_MAP_SIZE - 1, Math.ceil(bounds.maxX)));
  const rawMinY = Math.max(0, Math.min(SIM_MAP_SIZE - 1, Math.floor(bounds.minY)));
  const rawMaxY = Math.max(rawMinY, Math.min(SIM_MAP_SIZE - 1, Math.ceil(bounds.maxY)));

  const cx = Math.floor((rawMinX + rawMaxX) / 2);
  const cy = Math.floor((rawMinY + rawMaxY) / 2);
  const half = Math.floor(MAX_HIGHLIGHT_SPAN / 2);
  return {
    minX: Math.max(rawMinX, cx - half),
    maxX: Math.min(rawMaxX, cx + half),
    minY: Math.max(rawMinY, cy - half),
    maxY: Math.min(rawMaxY, cy + half),
  };
}

function isFlatTileUnblocked(
  state: CitySimState,
  terrain: SimTerrainView,
  x: number,
  y: number,
): boolean {
  const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
  if (isWaterAt(terrain, idx) || !isFlatTile(terrain, x, y)) return false;
  return (
    (state.groundRoadGrid[idx] ?? 0) === 0 &&
    (state.elevatedRoadGrid[idx] ?? 0) === 0 &&
    (state.railGrid[idx] ?? 0) === 0 &&
    (state.facilityGrid[idx] ?? 0) === 0
  );
}

function addRectTilesToSet(
  out: Set<number>,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
): void {
  for (let dy = 0; dy < rect.depth; dy += 1) {
    for (let dx = 0; dx < rect.width; dx += 1) {
      if (out.size >= MAX_HIGHLIGHT_TILES) return;
      out.add(tileIndexOf(rect.anchorX + dx, rect.anchorY + dy, SIM_MAP_SIZE));
    }
  }
}

function collectFlatLandHighlights(
  state: CitySimState,
  terrain: SimTerrainView,
  clamped: TileViewportBounds,
): number[] {
  const out: number[] = [];
  for (let y = clamped.minY; y <= clamped.maxY && out.length < MAX_HIGHLIGHT_TILES; y += 1) {
    for (let x = clamped.minX; x <= clamped.maxX && out.length < MAX_HIGHLIGHT_TILES; x += 1) {
      if (isFlatTileUnblocked(state, terrain, x, y)) {
        out.push(tileIndexOf(x, y, SIM_MAP_SIZE));
      }
    }
  }
  return out;
}

function hasAnyRoadOrRailInRect(
  state: CitySimState,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
): boolean {
  for (let dy = 0; dy < rect.depth; dy += 1) {
    const row = (rect.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx += 1) {
      const idx = row + rect.anchorX + dx;
      if (
        (state.groundRoadGrid[idx] ?? 0) > 0 ||
        (state.elevatedRoadGrid[idx] ?? 0) > 0 ||
        (state.railGrid[idx] ?? 0) > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function isSpecialAnchorValid(
  state: CitySimState,
  terrain: SimTerrainView,
  spec: FacilitySpec,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  config: BalanceConfig,
): boolean {
  if (hasAnyRoadOrRailInRect(state, rect)) return false;
  if (!validateFacilityTerrain(terrain, rect, spec.terrainRule, config).ok) return false;
  return spec.terrainRule !== 'empty_land_no_expropriate' || hasCentralParkEmptyLand(state, rect);
}

/**
 * 按视口范围采样当前设施的合法发亮格列表（D6 / D15）：
 * 水厂仅水边格、风电仅丘陵/海边格、湿地/温泉/雪山/古镇/海滨仅满足条件格、中央公园仅纯空地。
 */
export function collectValidFacilityTerrainTiles(
  state: CitySimState,
  terrain: SimTerrainView,
  spec: FacilitySpec,
  bounds: TileViewportBounds,
  config: BalanceConfig,
): number[] {
  const clamped = clampHighlightBounds(bounds);
  if (spec.terrainRule === 'flat_land') {
    return collectFlatLandHighlights(state, terrain, clamped);
  }
  const fp = spec.footprint ?? { width: 1, depth: 1 };
  const maxAnchorX = Math.min(clamped.maxX, SIM_MAP_SIZE - fp.width);
  const maxAnchorY = Math.min(clamped.maxY, SIM_MAP_SIZE - fp.depth);
  const tiles = new Set<number>();

  for (let y = clamped.minY; y <= maxAnchorY && tiles.size < MAX_HIGHLIGHT_TILES; y += 1) {
    for (let x = clamped.minX; x <= maxAnchorX && tiles.size < MAX_HIGHLIGHT_TILES; x += 1) {
      const rect = { anchorX: x, anchorY: y, width: fp.width, depth: fp.depth };
      if (isSpecialAnchorValid(state, terrain, spec, rect, config)) {
        addRectTilesToSet(tiles, rect);
      }
    }
  }
  return Array.from(tiles).sort((a, b) => a - b);
}
