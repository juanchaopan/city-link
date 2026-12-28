/** 把建造控制器的状态整理成绘制和界面读取的快照。 */

import { getFacilitySpec } from '@city-link/sim';
import {
  buildCatalogSnapshot,
  getBuildToolDisplayName,
  isRailStationTool,
  resolveFacilityPlaceToolSpec,
} from './build-catalog';
import {
  collectRailStationTrackTiles,
  collectValidFacilityTerrainTiles,
  type TileViewportBounds,
} from './build-facility-helpers';
import { buildPathHandles, listRoundaboutBlockedTiles } from './build-path-draft';
import type { BuildRuntime, CatalogCache, StoredUndoEntry } from './build-runtime';
import { viewTransitDraft } from './build-transit-draft';
import type { ActiveUndoInfo, ReadonlyBuildStateSnapshot } from './build-types';

type UndoTiming = Omit<ActiveUndoInfo, 'remainingMs' | 'totalWindowMs'>;

function readUndoTiming(entry: StoredUndoEntry): UndoTiming {
  if (entry.kind === 'action' || entry.kind === 'facility') {
    const { batchId, actionKind, startedAt, undoUntil, paid } = entry.record;
    return { batchId, actionKind, startedAt, undoUntil, paid };
  }
  if (entry.kind === 'mixed_demolish') {
    const { batchId, startedAt, undoUntil } = entry.actionRecord;
    return {
      batchId,
      actionKind: 'mixed_demolish',
      startedAt,
      undoUntil: Math.min(undoUntil, entry.zoneHandle.undoUntil),
      paid: 0,
    };
  }
  const { batchId, startedAt, undoUntil } = entry.handle;
  const paid = entry.kind === 'zone' ? entry.handle.paid : 0;
  return { batchId, actionKind: entry.kind, startedAt, undoUntil, paid };
}

/** 撤销窗口还剩多少毫秒；没有能撤销的操作时为 0。 */
export function getUndoRemainingMs(rt: BuildRuntime, nowMs: number): number {
  return rt.activeUndo ? Math.max(0, readUndoTiming(rt.activeUndo).undoUntil - nowMs) : 0;
}

/** 底部撤销按钮的状态；过了撤销窗口返回 null。 */
export function buildActiveUndoInfo(rt: BuildRuntime, nowMs: number): ActiveUndoInfo | null {
  if (!rt.activeUndo) return null;
  const timing = readUndoTiming(rt.activeUndo);
  if (nowMs > timing.undoUntil) return null;
  return {
    ...timing,
    remainingMs: Math.max(0, timing.undoUntil - nowMs),
    totalWindowMs: Math.max(1, timing.undoUntil - timing.startedAt),
  };
}

function isCatalogFresh(rt: BuildRuntime, cache: CatalogCache, nowMs: number): boolean {
  return (
    cache.simVersion === rt.session.getVersion() &&
    cache.buildVersion === rt.version &&
    (!cache.hasConstructingReward || cache.nowMs === nowMs)
  );
}

/** 托盘目录；城市和建造状态都没变时返回同一份。 */
export function getCachedCatalog(rt: BuildRuntime, nowMs: number): CatalogCache['catalog'] {
  const cache = rt.catalogCache;
  if (cache && isCatalogFresh(rt, cache, nowMs)) return cache.catalog;
  const { session } = rt;
  const catalog = buildCatalogSnapshot(
    session.getState(),
    session.getClimate(),
    session.getConfig(),
    nowMs,
    session.isCoastal(),
  );
  rt.catalogCache = {
    catalog,
    simVersion: session.getVersion(),
    buildVersion: rt.version,
    nowMs,
    hasConstructingReward: catalog.itemsByCategory.rewards.some(
      (item) => item.rewardStatus === 'constructing',
    ),
  };
  return catalog;
}

function collectHighlightTiles(
  rt: BuildRuntime,
  bounds: TileViewportBounds,
): readonly number[] | null {
  const { activeTool, session } = rt;
  const state = session.getState();
  const terrain = session.getTerrainView();
  const config = session.getConfig();
  if (isRailStationTool(activeTool)) {
    return collectRailStationTrackTiles(state, terrain, activeTool, bounds, config);
  }
  const toolSpec = resolveFacilityPlaceToolSpec(activeTool);
  const spec = toolSpec
    ? getFacilitySpec(toolSpec.kind, toolSpec.subtype, toolSpec.level, config)
    : undefined;
  return spec ? collectValidFacilityTerrainTiles(state, terrain, spec, bounds, config) : null;
}

function buildFacilityHighlightKey(rt: BuildRuntime, bounds: TileViewportBounds): string {
  const state = rt.session.getState();
  const { minX, maxX, minY, maxY } = bounds;
  return [
    rt.activeTool ?? '',
    state.level,
    state.roads.count,
    state.intersections.count,
    state.nextObjectId,
    state.railsVersion,
    state.facilitiesVersion,
    state.buildingsVersion,
    state.buildingStatusVersion,
    state.clearedForestTiles,
    state.zonePatches.length,
    minX,
    maxX,
    minY,
    maxY,
  ].join(':');
}

/** 视口里能放当前设施或车站的格子；工具、影响选址的城市结构和视口都没变时返回同一份。 */
export function resolveFacilityHighlightTiles(rt: BuildRuntime): readonly number[] {
  const bounds = rt.facilityHighlightViewport;
  if (!bounds) return [];
  const state = rt.session.getState();
  const key = buildFacilityHighlightKey(rt, bounds);
  if (rt.cachedHighlightState !== state || rt.cachedHighlightKey !== key) {
    rt.cachedHighlightState = state;
    rt.cachedHighlightKey = key;
    rt.cachedHighlightTiles = collectHighlightTiles(rt, bounds) ?? [];
  }
  return rt.cachedHighlightTiles;
}

function copyOrNull<T extends object>(value: T | null): T | null {
  return value ? { ...value } : null;
}

/** 生成一份只读快照。 */
export function buildStateSnapshot(rt: BuildRuntime, nowMs: number): ReadonlyBuildStateSnapshot {
  const catalog = getCachedCatalog(rt, nowMs);
  const activeDataView = rt.session.getDataViewState();
  return {
    version: rt.version,
    mode: rt.mode,
    selectedCategory: rt.selectedCategory,
    focusedCatalogItemId: rt.focusedCatalogItemId,
    activeTool: rt.activeTool,
    activeToolName: rt.activeTool
      ? getBuildToolDisplayName(rt.activeTool, rt.highwayElevated)
      : null,
    highwayElevated: rt.highwayElevated,
    interchangeTemplate: rt.interchangeTemplate,
    zoneDensityCap: rt.zoneDensityCap,
    isDrawingStroke: rt.isDrawingStroke,
    waypoints: rt.waypoints.map((pt) => ({ ...pt })),
    handles: buildPathHandles(rt),
    roadPreview: rt.roadPreview,
    railPreview: rt.railPreview,
    roundaboutBlockedTiles: listRoundaboutBlockedTiles(rt),
    railStationPreview: rt.railStationPreview,
    busPreview: rt.busPreview,
    metroPreview: rt.metroPreview,
    transitDraft: viewTransitDraft(rt),
    undergroundVisible: rt.activeTool === 'metro_line' || activeDataView.mode === 'metro',
    zoneBrushRect: copyOrNull(rt.zoneBrushRect),
    zonePreview: rt.zonePreview,
    facilityPlaceAnchor: copyOrNull(rt.facilityPlaceAnchor),
    facilityPlacePreview: rt.facilityPlacePreview,
    facilityBrushRect: copyOrNull(rt.facilityBrushRect),
    facilityBrushPreview: rt.facilityBrushPreview,
    facilityDemolishPreview: rt.facilityDemolishPreview,
    facilityValidHighlightTiles: resolveFacilityHighlightTiles(rt),
    activeDataView,
    clearForestRect: copyOrNull(rt.clearForestRect),
    clearForestPreview: rt.clearForestPreview,
    demolishRect: copyOrNull(rt.demolishRect),
    demolishPreview: rt.demolishPreview,
    zoneDemolishPreview: rt.zoneDemolishPreview,
    categories: catalog.categories,
    catalogItems: catalog.items,
    catalogByCategory: catalog.itemsByCategory,
    hasAnyNewTag: catalog.hasAnyNew,
    activeUndo: buildActiveUndoInfo(rt, nowMs),
  };
}
