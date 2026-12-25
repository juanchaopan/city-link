import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type ZoneBrushPreview,
  type ZoneOrBuildingDemolishPreview,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type {
  ReadonlyBuildingRenderItem,
  ReadonlyFacilityRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import {
  buildBakedBuildingColorLookup as buildBakedBuildingOnlyLookup,
  chunkIndexOfBuilding,
  drawBuildingOutlineSet,
  drawDetailedBuilding,
  drawDynamicBuildingStatusOverlay,
  drawTileSetHighlight,
  drawZoneBrushPreviewOverlay,
  drawZoneDemolishPreviewOverlay,
  fillBakedRectFootprint,
} from './building-draw';
import type { ChunkCoord } from './chunk-atlas';
import {
  chunkIndexOfFacility,
  computeDisconnectBlinkAlpha,
  drawDetailedFacility,
  drawDisconnectedFacilityWarnings,
  drawDynamicFacilityStatusOverlay,
  isBuildingLayerFacility,
  packBakedFacilityColor,
} from './facility-draw';
import { CHUNKS_PER_AXIS, MAP_SIZE, type MapRenderMode, TOTAL_CHUNKS } from './map-camera';
import { drawStation, isStationFacility, packBakedStationColor } from './station-draw';

export { computeBuildingFootprintQuad } from './building-draw';

const BAKED_TABLE_LEN = MAP_SIZE * MAP_SIZE;

/** 预画图里一座设施的颜色；不归楼宇层画的返回 -1。 */
function resolveBakedFacilityColor(fac: ReadonlyFacilityRenderItem): number {
  if (!isBuildingLayerFacility(fac)) return -1;
  return isStationFacility(fac) ? packBakedStationColor(fac) : packBakedFacilityColor(fac);
}

/** 构造预画分块图集 O(1) 楼宇与设施 2.5D 轮廓查找回调（定长 Int32Array，零每帧分配）。 */
export function buildBakedBuildingColorLookup(
  snapshot: ReadonlyRoadRenderSnapshot | null,
  reusableTable?: Int32Array,
): (tileIndex: number) => number {
  if (!snapshot || (snapshot.buildings.length === 0 && snapshot.facilities.length === 0)) {
    return () => -1;
  }
  const table =
    reusableTable?.length === BAKED_TABLE_LEN ? reusableTable : new Int32Array(BAKED_TABLE_LEN);
  if (snapshot.buildings.length > 0) {
    buildBakedBuildingOnlyLookup(snapshot, table);
  } else {
    table.fill(-1);
  }
  for (const fac of snapshot.facilities) {
    const packed = resolveBakedFacilityColor(fac);
    if (packed >= 0) fillBakedRectFootprint(table, fac, packed);
  }
  return (tileIndex) => table[tileIndex] ?? -1;
}

const SELECT_GOLD_COLOR = 0xffd147;
const EMPTY_ZONE_OUTLINE_COLOR = 0x4dd0e1;
const DANGER_RED_COLOR = 0xd2473a;

/** 楼宇与设施渲染层统计（用于性能回归与单测校验）。 */
export interface BuildingLayerStats {
  readonly activeChunkGraphicsCount: number;
  readonly visibleChunkGraphicsCount: number;
  readonly dirtyChunkCount: number;
  readonly buildingCount: number;
  readonly facilityCount: number;
  readonly hasZonePreview: boolean;
  readonly starFlashCount: number;
}

/** 楼宇动态覆盖层的建造/拆除预览入参。 */
export interface BuildingLayerPreviewInput {
  readonly zonePreview?: ZoneBrushPreview | null;
  readonly zoneDemolishPreview?: ZoneOrBuildingDemolishPreview | null;
  readonly extraDangerBuildingIds?: readonly number[];
}

function areNumberListsEqual(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

type ChunkDrawEntry =
  | {
      readonly kind: 'building';
      readonly depthKey: number;
      readonly id: number;
      readonly item: ReadonlyBuildingRenderItem;
    }
  | {
      readonly kind: 'facility';
      readonly depthKey: number;
      readonly id: number;
      readonly item: ReadonlyFacilityRenderItem;
    };

interface IndexedBuildings {
  readonly byChunk: Map<number, ChunkDrawEntry[]>;
  readonly byId: Map<number, ReadonlyBuildingRenderItem>;
  readonly nonActive: ReadonlyBuildingRenderItem[];
  readonly facilityCount: number;
}

function pushChunkEntry(
  map: Map<number, ChunkDrawEntry[]>,
  cIdx: number,
  entry: ChunkDrawEntry,
): void {
  const list = map.get(cIdx);
  if (list) list.push(entry);
  else map.set(cIdx, [entry]);
}

function indexBuildings(snapshot: ReadonlyRoadRenderSnapshot | null): IndexedBuildings {
  const byChunk = new Map<number, ChunkDrawEntry[]>();
  const byId = new Map<number, ReadonlyBuildingRenderItem>();
  const nonActive: ReadonlyBuildingRenderItem[] = [];
  if (!snapshot) return { byChunk, byId, nonActive, facilityCount: 0 };

  for (const b of snapshot.buildings) {
    byId.set(b.id, b);
    if (b.status !== 'active') nonActive.push(b);
    pushChunkEntry(byChunk, chunkIndexOfBuilding(b), {
      kind: 'building',
      depthKey: b.anchorX + b.anchorY,
      id: b.id,
      item: b,
    });
  }
  let facilityCount = 0;
  for (const fac of snapshot.facilities) {
    if (!isBuildingLayerFacility(fac)) continue;
    facilityCount += 1;
    pushChunkEntry(byChunk, chunkIndexOfFacility(fac), {
      kind: 'facility',
      depthKey: fac.anchorX + fac.anchorY,
      id: fac.id,
      item: fac,
    });
  }
  // 块内按等距画家顺序（anchorX + anchorY 从远到近）统一排序楼宇与设施，确保 2.5D 前后遮挡正确。
  for (const list of byChunk.values()) {
    list.sort((a, b) => a.depthKey - b.depthKey || a.id - b.id);
  }
  return { byChunk, byId, nonActive, facilityCount };
}

/** 画一座设施；车站没完工时和其他设施一样画工地底板。 */
function drawFacility(g: Graphics, terrain: TerrainData, fac: ReadonlyFacilityRenderItem): void {
  if (isStationFacility(fac) && fac.status !== 'constructing') drawStation(g, terrain, fac);
  else drawDetailedFacility(g, terrain, fac);
}

/**
 * 256×256 精细档 2.5D 模块化建筑渲染层与动态覆盖层。
 *
 * 严格按 16×16 分块延迟创建 `Graphics`（零逐格 Sprite），只读 `game` 状态快照，绝不修改 `game` 状态。
 */
export class BuildingLayer {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly config: BalanceConfig;
  private readonly builtChunkLayer = new Container();
  private readonly overlayGraphics = new Graphics();
  private readonly disconnectWarnGraphics = new Graphics();
  private readonly chunkGraphics = new Map<number, Graphics>();
  private readonly dirtyChunks = new Set<number>();
  private readonly visibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private readonly nextVisibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private indexedBuildingsRef: readonly ReadonlyBuildingRenderItem[] | null = null;
  private indexedFacilitiesRef: readonly ReadonlyFacilityRenderItem[] | null = null;
  private byChunk = new Map<number, ChunkDrawEntry[]>();
  private byId = new Map<number, ReadonlyBuildingRenderItem>();
  private nonActiveBuildings: ReadonlyBuildingRenderItem[] = [];
  private facilityCount = 0;
  private animElapsedMs = 0;
  private frozenTimeMs: number | null = null;
  private hasVisibleChunks = false;
  private zonePreview: ZoneBrushPreview | null = null;
  private zoneDemolishPreview: ZoneOrBuildingDemolishPreview | null = null;
  private extraDangerBuildingIds: readonly number[] = [];
  private selectedBuildingId: number | null = null;
  private selectedTiles: readonly number[] | null = null;
  private highlightedEmptyZoneTiles: readonly number[] | null = null;
  private visibleChunkGraphicsCount = 0;
  private overlayDirty = false;
  private disconnectWarnDirty = false;
  private hasDisconnectWarnGeometry = false;
  private destroyed = false;

  constructor(terrain: TerrainData, config: BalanceConfig = BALANCE_CONFIG_V1) {
    this.terrain = terrain;
    this.config = config;
    this.view.label = 'city-building-layer';
    this.builtChunkLayer.label = 'city-building-built-chunks';
    this.overlayGraphics.label = 'city-building-overlay';
    this.disconnectWarnGraphics.label = 'city-building-disconnect-warn';
    this.view.addChild(this.builtChunkLayer, this.overlayGraphics, this.disconnectWarnGraphics);
  }

  private syncBuildingIndicesIfNeeded(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    const nextBldRef = snapshot?.buildings ?? null;
    const nextFacRef = snapshot?.facilities ?? null;
    if (nextBldRef === this.indexedBuildingsRef && nextFacRef === this.indexedFacilitiesRef) return;
    const indexed = indexBuildings(snapshot);
    this.byChunk = indexed.byChunk;
    this.byId = indexed.byId;
    this.nonActiveBuildings = indexed.nonActive;
    this.facilityCount = indexed.facilityCount;
    this.indexedBuildingsRef = nextBldRef;
    this.indexedFacilitiesRef = nextFacRef;
  }

  private applyDisconnectWarnAlpha(): void {
    this.disconnectWarnGraphics.alpha = computeDisconnectBlinkAlpha(
      this.frozenTimeMs ?? this.animElapsedMs,
    );
  }

  /** 设置未连路红标闪烁冻结时钟（视觉回归测试用，传 `null` 恢复实时动画）。 */
  setFrozenTimeMs(timeMs: number | null): void {
    if (this.destroyed) return;
    this.frozenTimeMs = timeMs;
    this.applyDisconnectWarnAlpha();
    if ((this.snapshot?.budgetEmojiEvents.length ?? 0) > 0) {
      this.overlayDirty = true;
      this.redrawOverlayIfNeeded();
    }
  }

  /** 推进未连路红标 O(1) alpha 闪烁与 800 ms 预算浮动表情动态叠层时钟。 */
  tick(deltaMs: number): void {
    const snap = this.snapshot;
    if (this.destroyed || this.frozenTimeMs !== null || deltaMs <= 0 || !snap) return;
    const hasDisconnected = snap.disconnectedFacilityIds.length > 0;
    const hasBudgetEmoji = snap.budgetEmojiEvents.length > 0;
    if (!hasDisconnected && !hasBudgetEmoji) return;
    this.animElapsedMs += deltaMs;
    if (hasDisconnected) this.applyDisconnectWarnAlpha();
    if (hasBudgetEmoji) {
      this.overlayDirty = true;
      this.redrawOverlayIfNeeded();
    }
  }

  /** 仅刷新动态覆盖层（施工进度环、搬空红框、升星闪光、预览虚影与高亮），不标脏分块。 */
  refreshOverlay(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed) return;
    this.snapshot = snapshot;
    this.syncBuildingIndicesIfNeeded(snapshot);
    this.overlayDirty = true;
    this.disconnectWarnDirty = true;
    this.redrawOverlayIfNeeded();
    this.redrawDisconnectWarnIfNeeded();
  }

  /** 更新只读模拟快照，标脏变更分块与动态覆盖层；显式空数组 `[]` 仅刷新动态覆盖层。 */
  setSnapshot(
    snapshot: ReadonlyRoadRenderSnapshot | null,
    dirtyChunks?: readonly { cx: number; cy: number }[],
  ): void {
    if (this.destroyed) return;
    if (dirtyChunks?.length === 0) {
      this.refreshOverlay(snapshot);
      return;
    }
    const prevKeys = new Set(this.byChunk.keys());
    this.snapshot = snapshot;
    this.indexedBuildingsRef = null;
    this.indexedFacilitiesRef = null;
    this.syncBuildingIndicesIfNeeded(snapshot);

    if (dirtyChunks && dirtyChunks.length > 0) {
      for (const c of dirtyChunks) {
        this.markChunkDirty(c.cx, c.cy);
      }
    } else {
      for (const key of prevKeys) this.dirtyChunks.add(key);
      for (const key of this.byChunk.keys()) this.dirtyChunks.add(key);
    }

    this.overlayDirty = true;
    this.disconnectWarnDirty = true;
    this.redrawOverlayIfNeeded();
    this.redrawDisconnectWarnIfNeeded();
  }

  /** 一次性更新分区画刷虚影、推土机拆分区/楼红框与额外征收/拆除建筑 ID，并仅重绘一次覆盖层。 */
  setBuildPreview(preview: BuildingLayerPreviewInput | null): void {
    if (this.destroyed) return;
    const nextZonePreview = preview?.zonePreview ?? null;
    const nextZoneDemolishPreview = preview?.zoneDemolishPreview ?? null;
    const nextExtraDangerIds = preview?.extraDangerBuildingIds ?? [];
    if (this.isSameBuildPreview(nextZonePreview, nextZoneDemolishPreview, nextExtraDangerIds)) {
      return;
    }
    this.zonePreview = nextZonePreview;
    this.zoneDemolishPreview = nextZoneDemolishPreview;
    this.extraDangerBuildingIds = nextExtraDangerIds;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  private isSameBuildPreview(
    zonePreview: ZoneBrushPreview | null,
    zoneDemolishPreview: ZoneOrBuildingDemolishPreview | null,
    extraDangerBuildingIds: readonly number[],
  ): boolean {
    return (
      this.zonePreview === zonePreview &&
      this.zoneDemolishPreview === zoneDemolishPreview &&
      areNumberListsEqual(this.extraDangerBuildingIds, extraDangerBuildingIds)
    );
  }

  /** 设置选中楼宇或农田金边高亮（E1/E2/E6）。 */
  setSelectedBuilding(buildingId: number | null, tiles?: readonly number[]): void {
    if (this.destroyed) return;
    const nextTiles = tiles ?? null;
    if (
      this.selectedBuildingId === buildingId &&
      areNumberListsEqual(this.selectedTiles, nextTiles)
    ) {
      return;
    }
    this.selectedBuildingId = buildingId;
    this.selectedTiles = nextTiles;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 设置空分区同块轮廓高亮（E12）。 */
  setHighlightedEmptyZoneTiles(tiles: readonly number[] | null): void {
    if (this.destroyed) return;
    if (areNumberListsEqual(this.highlightedEmptyZoneTiles, tiles)) return;
    this.highlightedEmptyZoneTiles = tiles;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 标脏指定 16×16 分块，等待可见时按需重绘。 */
  markChunkDirty(cx: number, cy: number): void {
    if (this.destroyed) return;
    if (cx < 0 || cx >= CHUNKS_PER_AXIS || cy < 0 || cy >= CHUNKS_PER_AXIS) return;
    this.dirtyChunks.add(cy * CHUNKS_PER_AXIS + cx);
  }

  private updateVisibilityMask(visibleChunks: readonly ChunkCoord[]): boolean {
    const first = !this.hasVisibleChunks;
    this.nextVisibilityMask.fill(0);
    for (const chunk of visibleChunks) {
      this.nextVisibilityMask[chunk.index] = 1;
    }
    let changed = first;
    for (let i = 0; i < TOTAL_CHUNKS; i += 1) {
      const nextVal = this.nextVisibilityMask[i] ?? 0;
      if (this.visibilityMask[i] !== nextVal) {
        this.visibilityMask[i] = nextVal;
        changed = true;
      }
    }
    this.hasVisibleChunks = true;
    return changed;
  }

  private markOverlaysDirtyOnVisChange(): void {
    if (this.nonActiveBuildings.length > 0 || (this.snapshot?.budgetEmojiEvents.length ?? 0) > 0) {
      this.overlayDirty = true;
    }
    if (
      this.hasDisconnectWarnGeometry ||
      (this.snapshot?.disconnectedFacilityIds.length ?? 0) > 0
    ) {
      this.disconnectWarnDirty = true;
    }
  }

  /** 按可见分块与渲染模式裁剪分块并按需重绘脏块。 */
  update(visibleChunks: readonly ChunkCoord[], renderMode: MapRenderMode): void {
    if (this.destroyed) return;
    if (this.updateVisibilityMask(visibleChunks)) {
      this.markOverlaysDirtyOnVisChange();
    }
    this.redrawOverlayIfNeeded();
    this.redrawDisconnectWarnIfNeeded();

    if (renderMode === 'baked') {
      this.builtChunkLayer.visible = false;
      this.visibleChunkGraphicsCount = 0;
      return;
    }

    this.builtChunkLayer.visible = true;
    for (const chunk of visibleChunks) {
      if (this.dirtyChunks.has(chunk.index)) {
        this.rebuildChunkGraphics(chunk.index);
      }
    }

    let visibleCount = 0;
    for (const [idx, g] of this.chunkGraphics) {
      const isVis = this.visibilityMask[idx] === 1;
      g.visible = isVis;
      if (isVis) visibleCount += 1;
    }
    this.visibleChunkGraphicsCount = visibleCount;
  }

  private redrawDisconnectWarnIfNeeded(): void {
    if (!this.disconnectWarnDirty) return;
    this.disconnectWarnDirty = false;
    const snap = this.snapshot;
    if (!snap || snap.disconnectedFacilityIds.length === 0) {
      if (this.hasDisconnectWarnGeometry) {
        this.disconnectWarnGraphics.clear();
        this.hasDisconnectWarnGeometry = false;
      }
      return;
    }
    this.disconnectWarnGraphics.clear();
    this.hasDisconnectWarnGeometry = drawDisconnectedFacilityWarnings(
      this.disconnectWarnGraphics,
      this.terrain,
      snap,
      this.hasVisibleChunks ? this.visibilityMask : undefined,
    );
    if (this.hasDisconnectWarnGeometry) {
      this.applyDisconnectWarnAlpha();
    }
  }

  private redrawOverlayIfNeeded(): void {
    if (!this.overlayDirty) return;
    this.overlayDirty = false;
    const g = this.overlayGraphics;
    g.clear();

    if (this.snapshot) {
      drawDynamicBuildingStatusOverlay(g, this.terrain, this.snapshot, this.config, {
        buildings: this.nonActiveBuildings,
        visibilityMask: this.hasVisibleChunks ? this.visibilityMask : undefined,
      });
      drawDynamicFacilityStatusOverlay(g, this.terrain, this.snapshot, {
        visibilityMask: this.hasVisibleChunks ? this.visibilityMask : undefined,
        skipDisconnectWarnings: true,
      });
    }
    if (this.zonePreview) {
      drawZoneBrushPreviewOverlay(g, this.terrain, this.snapshot, this.zonePreview, this.byId);
    }
    if (this.zoneDemolishPreview) {
      drawZoneDemolishPreviewOverlay(
        g,
        this.terrain,
        this.snapshot,
        this.zoneDemolishPreview,
        this.byId,
      );
    }
    if (this.snapshot && this.extraDangerBuildingIds.length > 0) {
      drawBuildingOutlineSet(g, this.terrain, this.snapshot, new Set(this.extraDangerBuildingIds), {
        strokeColor: DANGER_RED_COLOR,
        fillAlpha: 0.24,
        byId: this.byId,
      });
    }
    this.drawSelectionHighlights(g);
  }

  private drawSelectionHighlights(g: Graphics): void {
    if (this.highlightedEmptyZoneTiles && this.highlightedEmptyZoneTiles.length > 0) {
      drawTileSetHighlight(
        g,
        this.terrain,
        this.highlightedEmptyZoneTiles,
        EMPTY_ZONE_OUTLINE_COLOR,
        0.22,
      );
    }
    if (this.selectedBuildingId !== null && this.snapshot) {
      drawBuildingOutlineSet(g, this.terrain, this.snapshot, new Set([this.selectedBuildingId]), {
        strokeColor: SELECT_GOLD_COLOR,
        fillAlpha: 0.18,
        byId: this.byId,
      });
    } else if (this.selectedTiles && this.selectedTiles.length > 0) {
      drawTileSetHighlight(g, this.terrain, this.selectedTiles, SELECT_GOLD_COLOR, 0.2);
    }
  }

  private rebuildChunkGraphics(chunkIdx: number): void {
    this.dirtyChunks.delete(chunkIdx);
    const list = this.byChunk.get(chunkIdx);
    const existing = this.chunkGraphics.get(chunkIdx);

    if (!list || list.length === 0) {
      if (existing) {
        existing.removeFromParent();
        existing.destroy();
        this.chunkGraphics.delete(chunkIdx);
      }
      return;
    }

    const g = existing ?? new Graphics();
    if (!existing) {
      this.chunkGraphics.set(chunkIdx, g);
      this.builtChunkLayer.addChild(g);
    }
    g.clear();
    const climate = this.terrain.header.climate;
    for (const entry of list) {
      if (entry.kind === 'building') {
        drawDetailedBuilding(g, this.terrain, entry.item, climate);
      } else {
        drawFacility(g, this.terrain, entry.item);
      }
    }
  }

  getStats(): BuildingLayerStats {
    return {
      activeChunkGraphicsCount: this.chunkGraphics.size,
      visibleChunkGraphicsCount: this.visibleChunkGraphicsCount,
      dirtyChunkCount: this.dirtyChunks.size,
      buildingCount: this.snapshot?.buildings.length ?? 0,
      facilityCount: this.facilityCount,
      hasZonePreview: Boolean(this.zonePreview ?? this.zoneDemolishPreview),
      starFlashCount: this.snapshot?.starUpgradeFlashes.length ?? 0,
    };
  }

  /** 彻底销毁全部动态分块 Graphics 与叠层容器。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const g of this.chunkGraphics.values()) {
      g.destroy();
    }
    this.chunkGraphics.clear();
    this.dirtyChunks.clear();
    this.overlayGraphics.destroy();
    this.disconnectWarnGraphics.destroy();
    this.view.destroy({ children: true });
  }
}
