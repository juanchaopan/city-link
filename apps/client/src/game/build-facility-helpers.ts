import {
  type BalanceConfig,
  type CitySimState,
  createFacilityTerrainBatchCache,
  type DemolishPreview,
  type FacilityBrushPreview,
  type FacilityDemolishPreview,
  type FacilityFootprintRect,
  type FacilitySpec,
  type FacilitySyncDelta,
  type FacilityTerrainBatchCache,
  type FacilityUndoRecord,
  findExistingHubInGroup,
  getRailNetwork,
  hasCentralParkEmptyLand,
  isCoastalTerrain,
  isFacilityConnectedToRoad,
  isFlatTile,
  isWaterAt,
  normalizeTransportHubSubtype,
  type PlaceFacilityPreview,
  previewPlaceFacility,
  type RailStationKind,
  SIM_MAP_SIZE,
  type SimTerrainView,
  tileIndexOf,
  validateFacilityTerrain,
} from '@city-link/sim';
import type { BuildSyncBatchInput } from './build-sync-input';
import { collectTilesForRect } from './city-building-changes';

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

/** 平地上没有路和设施；有没有铁轨由调用方判断。 */
function isFlatTileFree(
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
    (state.facilityGrid[idx] ?? 0) === 0
  );
}

function hasRail(state: CitySimState, tile: number): boolean {
  return (state.railGrid[tile] ?? 0) > 0;
}

function addRectTilesToSet(out: Set<number>, rect: FacilityFootprintRect): void {
  for (const tile of collectTilesForRect(rect)) {
    if (out.size >= MAX_HIGHLIGHT_TILES) return;
    out.add(tile);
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
      const tile = tileIndexOf(x, y, SIM_MAP_SIZE);
      if (isFlatTileFree(state, terrain, x, y) && !hasRail(state, tile)) out.push(tile);
    }
  }
  return out;
}

function hasAnyRoadOrRailInRect(state: CitySimState, rect: FacilityFootprintRect): boolean {
  return collectTilesForRect(rect).some(
    (tile) =>
      (state.groundRoadGrid[tile] ?? 0) > 0 ||
      (state.elevatedRoadGrid[tile] ?? 0) > 0 ||
      hasRail(state, tile),
  );
}

function isSpecialAnchorValid(params: {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly spec: FacilitySpec;
  readonly rect: FacilityFootprintRect;
  readonly config: BalanceConfig;
  readonly terrainCache: FacilityTerrainBatchCache;
}): boolean {
  const { state, terrain, spec, rect, config, terrainCache } = params;
  if (hasAnyRoadOrRailInRect(state, rect)) return false;
  if (!validateFacilityTerrain(terrain, rect, spec.terrainRule, config, terrainCache).ok) {
    return false;
  }
  return spec.terrainRule !== 'empty_land_no_expropriate' || hasCentralParkEmptyLand(state, rect);
}

function intersectAirportUpgradeBounds(
  existing: FacilityFootprintRect,
  fp: { readonly width: number; readonly depth: number },
  base: TileViewportBounds,
): TileViewportBounds | null {
  const minX = Math.max(base.minX, existing.anchorX - (fp.width - 1));
  const maxX = Math.min(base.maxX, existing.anchorX + existing.width - 1);
  const minY = Math.max(base.minY, existing.anchorY - (fp.depth - 1));
  const maxY = Math.min(base.maxY, existing.anchorY + existing.depth - 1);
  return minX <= maxX && minY <= maxY ? { minX, maxX, minY, maxY } : null;
}

function resolveTransportHubAnchorBounds(
  state: CitySimState,
  spec: FacilitySpec,
  clamped: TileViewportBounds,
): TileViewportBounds | null {
  const fp = spec.footprint ?? { width: 1, depth: 1 };
  const base: TileViewportBounds = {
    minX: clamped.minX,
    maxX: Math.min(clamped.maxX, SIM_MAP_SIZE - fp.width),
    minY: clamped.minY,
    maxY: Math.min(clamped.maxY, SIM_MAP_SIZE - fp.depth),
  };
  if (base.minX > base.maxX || base.minY > base.maxY) return null;
  if (!spec.hubUniqueGroup) return base;

  const existing = findExistingHubInGroup(state, spec.hubUniqueGroup);
  if (!existing) return base;
  const canUpgradeDomestic =
    spec.canonicalSubtype === 'internationalAirport' &&
    normalizeTransportHubSubtype(existing.subtype, existing.level) === 'domesticAirport' &&
    existing.status === 'active';
  return canUpgradeDomestic ? intersectAirportUpgradeBounds(existing, fp, base) : null;
}

function canPlaceTransportHubAt(params: {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly spec: FacilitySpec;
  readonly rect: FacilityFootprintRect;
  readonly config: BalanceConfig;
  readonly terrainCache: FacilityTerrainBatchCache;
}): boolean {
  const { state, terrain, spec, rect, config, terrainCache } = params;
  const idx = tileIndexOf(rect.anchorX, rect.anchorY, SIM_MAP_SIZE);
  if (isWaterAt(terrain, idx) || !isFlatTile(terrain, rect.anchorX, rect.anchorY)) return false;
  if (hasAnyRoadOrRailInRect(state, rect)) return false;
  if (!isFacilityConnectedToRoad(state, rect, config)) return false;
  if (!validateFacilityTerrain(terrain, rect, spec.terrainRule, config, terrainCache).ok) {
    return false;
  }
  return previewPlaceFacility(
    state,
    terrain,
    {
      kind: 'transport_facility',
      subtype: spec.canonicalSubtype,
      level: spec.level,
      anchorX: rect.anchorX,
      anchorY: rect.anchorY,
      cityClimate: 'temperate',
    },
    config,
  ).valid;
}

function isHubEligibleForHighlight(
  state: CitySimState,
  terrain: SimTerrainView,
  spec: FacilitySpec,
): boolean {
  if (state.level < spec.unlockLevel) return false;
  return spec.canonicalSubtype !== 'internationalPort' || isCoastalTerrain(terrain);
}

/** 交通枢纽合法落点采样：先用平地/贴路/地形批量缓存预筛，再对候选格调用 `previewPlaceFacility` 终审。 */
function collectValidTransportHubTiles(
  state: CitySimState,
  terrain: SimTerrainView,
  spec: FacilitySpec,
  clamped: TileViewportBounds,
  config: BalanceConfig,
): number[] {
  if (!isHubEligibleForHighlight(state, terrain, spec)) return [];
  const scan = resolveTransportHubAnchorBounds(state, spec, clamped);
  if (!scan) return [];
  const fp = spec.footprint ?? { width: 1, depth: 1 };
  const terrainCache = createFacilityTerrainBatchCache();
  const tiles = new Set<number>();

  for (let y = scan.minY; y <= scan.maxY; y += 1) {
    if (tiles.size >= MAX_HIGHLIGHT_TILES) break;
    for (let x = scan.minX; x <= scan.maxX; x += 1) {
      if (tiles.size >= MAX_HIGHLIGHT_TILES) break;
      const rect: FacilityFootprintRect = {
        anchorX: x,
        anchorY: y,
        width: fp.width,
        depth: fp.depth,
      };
      if (canPlaceTransportHubAt({ state, terrain, spec, rect, config, terrainCache })) {
        addRectTilesToSet(tiles, rect);
      }
    }
  }
  return Array.from(tiles).sort((a, b) => a - b);
}

/**
 * 按视口范围采样当前设施的合法发亮格列表（D6 / D15）：
 * 水厂仅水边格、风电仅丘陵/海边格、码头仅通航河边+贴路、国际港仅沿海海边+贴路、
 * 机场平地+贴路（含国际机场覆盖国内机场）、湿地/温泉/雪山/古镇/海滨仅满足条件格、中央公园仅纯空地。
 */
export function collectValidFacilityTerrainTiles(
  state: CitySimState,
  terrain: SimTerrainView,
  spec: FacilitySpec,
  bounds: TileViewportBounds,
  config: BalanceConfig,
): number[] {
  const clamped = clampHighlightBounds(bounds);
  if (spec.kind === 'transport_facility') {
    return collectValidTransportHubTiles(state, terrain, spec, clamped, config);
  }
  if (spec.terrainRule === 'flat_land') {
    return collectFlatLandHighlights(state, terrain, clamped);
  }
  const fp = spec.footprint ?? { width: 1, depth: 1 };
  const maxAnchorX = Math.min(clamped.maxX, SIM_MAP_SIZE - fp.width);
  const maxAnchorY = Math.min(clamped.maxY, SIM_MAP_SIZE - fp.depth);
  const terrainCache = createFacilityTerrainBatchCache();
  const tiles = new Set<number>();

  for (let y = clamped.minY; y <= maxAnchorY && tiles.size < MAX_HIGHLIGHT_TILES; y += 1) {
    for (let x = clamped.minX; x <= maxAnchorX && tiles.size < MAX_HIGHLIGHT_TILES; x += 1) {
      const rect = { anchorX: x, anchorY: y, width: fp.width, depth: fp.depth };
      if (isSpecialAnchorValid({ state, terrain, spec, rect, config, terrainCache })) {
        addRectTilesToSet(tiles, rect);
      }
    }
  }
  return Array.from(tiles).sort((a, b) => a - b);
}

/** 车站的一种放法：沿铁轨的走向和垂直方向，以及铁轨在这个走向上的连接位（位序见 `ROAD_DIR8_DX`）。 */
interface TrackAxis {
  readonly along: readonly [number, number];
  readonly across: readonly [number, number];
  readonly backwardBit: number;
  readonly forwardBit: number;
}

const TRACK_AXES: readonly TrackAxis[] = [
  { along: [1, 0], across: [0, 1], backwardBit: 1 << 3, forwardBit: 1 << 4 },
  { along: [0, 1], across: [1, 0], backwardBit: 1 << 1, forwardBit: 1 << 6 },
];

/** 从一格开始沿走向数够车站长度的一排格子；`side` 是往垂直方向挪几行。 */
function listStationRow(
  origin: { readonly x: number; readonly y: number },
  axis: TrackAxis,
  length: number,
  side: number,
): { readonly x: number; readonly y: number; readonly tile: number }[] {
  return Array.from({ length }, (_, i) => {
    const x = origin.x + axis.along[0] * i + axis.across[0] * side;
    const y = origin.y + axis.along[1] * i + axis.across[1] * side;
    return { x, y, tile: tileIndexOf(x, y, SIM_MAP_SIZE) };
  }).filter(({ x, y }) => x >= 0 && y >= 0 && x < SIM_MAP_SIZE && y < SIM_MAP_SIZE);
}

/** 可以放货运站或客运站的铁轨格：一段够长、笔直、平坦的已完工铁轨，旁边至少有一侧空着。 */
export function collectRailStationTrackTiles(
  state: CitySimState,
  terrain: SimTerrainView,
  kind: RailStationKind,
  bounds: TileViewportBounds,
  config: BalanceConfig,
): number[] {
  const { layout } = getRailNetwork(state);
  const footprints = config.map.transportFootprints;
  const { width, depth } =
    kind === 'rail_freight_station'
      ? footprints.railFreightStation
      : footprints.railPassengerStation;
  const length = Math.max(width, depth);
  const isTrack = (tile: number, axis: TrackAxis, isLast: boolean): boolean => {
    const mask = layout.dirMasks.get(tile) ?? 0;
    const strays = mask & ~(axis.backwardBit | axis.forwardBit);
    const linked = isLast || (mask & axis.forwardBit) !== 0;
    return mask !== 0 && strays === 0 && linked && !layout.junctionTiles.has(tile);
  };
  const isRowClear = (row: ReturnType<typeof listStationRow>): boolean =>
    row.length === length && row.every(({ x, y }) => isFlatTileFree(state, terrain, x, y));

  const clamped = clampHighlightBounds(bounds);
  const tiles = new Set<number>();
  const visit = (x: number, y: number, axis: TrackAxis): void => {
    const track = listStationRow({ x, y }, axis, length, 0);
    if (!isRowClear(track)) return;
    if (!track.every(({ tile }, i) => isTrack(tile, axis, i === length - 1))) return;
    const hasFreeSide = [-1, 1].some((side) => {
      const row = listStationRow({ x, y }, axis, length, side);
      return isRowClear(row) && row.every(({ tile }) => !hasRail(state, tile));
    });
    if (hasFreeSide) for (const { tile } of track) tiles.add(tile);
  };
  for (const start of layout.dirMasks.keys()) {
    const x = start % SIM_MAP_SIZE;
    const y = Math.floor(start / SIM_MAP_SIZE);
    if (x < clamped.minX || x > clamped.maxX || y < clamped.minY || y > clamped.maxY) continue;
    for (const axis of TRACK_AXES) visit(x, y, axis);
  }
  return Array.from(tiles).sort((a, b) => a - b);
}
