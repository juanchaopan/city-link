import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type ZoneBrushPreview,
  type ZoneOrBuildingDemolishPreview,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type {
  ReadonlyFacilityRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import {
  BuildingChunks,
  type BuildingIndex,
  indexBuildings,
  type StreetPropSource,
} from './building-chunks';
import {
  buildBakedBuildingColorLookup as buildBakedBuildingOnlyLookup,
  drawBuildingOutlineSet,
  drawDynamicBuildingStatusOverlay,
  drawTileSetHighlight,
  drawZoneBrushPreviewOverlay,
  drawZoneDemolishPreviewOverlay,
  fillBakedRectFootprint,
} from './building-draw';
import type { ChunkCoord, ScreenTest } from './chunk-bounds';
import {
  computeDisconnectBlinkAlpha,
  drawDisconnectedFacilityWarnings,
  drawDynamicFacilityStatusOverlay,
  isBuildingLayerFacility,
  packBakedFacilityColor,
} from './facility-draw';
import { CHUNKS_PER_AXIS, MAP_SIZE, type MapRenderMode, TOTAL_CHUNKS } from './map-camera';
import { isStationFacility, packBakedStationColor } from './station-draw';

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
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * 256×256 精细档 2.5D 模块化建筑渲染层与动态覆盖层。
 *
 * 楼和街边的灯杆按 16×16 分块延迟创建 `Graphics`（零逐格 Sprite），只读 `game` 状态快照，绝不修改 `game` 状态。
 */
export class BuildingLayer {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly config: BalanceConfig;
  private readonly builtChunks: BuildingChunks;
  private readonly overlayGraphics = new Graphics();
  private readonly disconnectWarnGraphics = new Graphics();
  private readonly visibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private readonly nextVisibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private index: BuildingIndex = indexBuildings(null);
  private indexedSources: readonly unknown[] = [];
  private animElapsedMs = 0;
  private frozenTimeMs: number | null = null;
  private hasVisibleChunks = false;
  private zonePreview: ZoneBrushPreview | null = null;
  private zoneDemolishPreview: ZoneOrBuildingDemolishPreview | null = null;
  private extraDangerBuildingIds: readonly number[] = [];
  private selectedBuildingId: number | null = null;
  private selectedTiles: readonly number[] | null = null;
  private highlightedEmptyZoneTiles: readonly number[] | null = null;
  private overlayDirty = false;
  private disconnectWarnDirty = false;
  private hasDisconnectWarnGeometry = false;
  private destroyed = false;

  constructor(terrain: TerrainData, config: BalanceConfig = BALANCE_CONFIG_V1) {
    this.terrain = terrain;
    this.config = config;
    this.builtChunks = new BuildingChunks(terrain);
    this.view.label = 'city-building-layer';
    this.overlayGraphics.label = 'city-building-overlay';
    this.disconnectWarnGraphics.label = 'city-building-disconnect-warn';
    this.view.addChild(this.builtChunks.view, this.overlayGraphics, this.disconnectWarnGraphics);
  }

  /** 和楼一起画的灯杆从哪里取。 */
  setStreetProps(source: StreetPropSource): void {
    this.builtChunks.setProps(source);
  }

  private syncIndex(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    const sources = [snapshot?.buildings, snapshot?.facilities];
    const isIndexed =
      this.indexedSources.length > 0 && sources.every((s, i) => s === this.indexedSources[i]);
    if (isIndexed) return;
    this.indexedSources = sources;
    this.index = indexBuildings(snapshot);
    this.builtChunks.setIndex(this.index);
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
    this.syncIndex(snapshot);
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
    if (dirtyChunks?.length !== 0) this.indexedSources = [];
    this.refreshOverlay(snapshot);
    if (dirtyChunks) for (const { cx, cy } of dirtyChunks) this.markChunkDirty(cx, cy);
    else this.builtChunks.markAllDirty();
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
    this.builtChunks.markDirty(cy * CHUNKS_PER_AXIS + cx);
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
    if (this.index.nonActive.length > 0 || (this.snapshot?.budgetEmojiEvents.length ?? 0) > 0) {
      this.overlayDirty = true;
    }
    if (
      this.hasDisconnectWarnGeometry ||
      (this.snapshot?.disconnectedFacilityIds.length ?? 0) > 0
    ) {
      this.disconnectWarnDirty = true;
    }
  }

  /**
   * 覆盖层画附近全部分块的；楼只画好并显示落在屏幕上的分块，其余的留给 `prepareNext`。
   */
  update(
    nearbyChunks: readonly ChunkCoord[],
    renderMode: MapRenderMode,
    isOnScreen?: ScreenTest,
  ): void {
    if (this.destroyed) return;
    if (this.updateVisibilityMask(nearbyChunks)) {
      this.markOverlaysDirtyOnVisChange();
    }
    this.redrawOverlayIfNeeded();
    this.redrawDisconnectWarnIfNeeded();
    if (renderMode === 'baked') this.builtChunks.hide();
    else this.builtChunks.show(nearbyChunks, isOnScreen);
  }

  /** 画好屏幕外的一个分块，返回有没有画。 */
  prepareNext(): boolean {
    return !this.destroyed && this.builtChunks.prepareNext();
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
    const { byId, nonActive } = this.index;
    g.clear();

    if (this.snapshot) {
      drawDynamicBuildingStatusOverlay(g, this.terrain, this.snapshot, this.config, {
        buildings: nonActive,
        visibilityMask: this.hasVisibleChunks ? this.visibilityMask : undefined,
      });
      drawDynamicFacilityStatusOverlay(g, this.terrain, this.snapshot, {
        visibilityMask: this.hasVisibleChunks ? this.visibilityMask : undefined,
        skipDisconnectWarnings: true,
      });
    }
    if (this.zonePreview) {
      drawZoneBrushPreviewOverlay(g, this.terrain, this.snapshot, this.zonePreview, byId);
    }
    if (this.zoneDemolishPreview) {
      drawZoneDemolishPreviewOverlay(
        g,
        this.terrain,
        this.snapshot,
        this.zoneDemolishPreview,
        byId,
      );
    }
    if (this.snapshot && this.extraDangerBuildingIds.length > 0) {
      drawBuildingOutlineSet(g, this.terrain, this.snapshot, new Set(this.extraDangerBuildingIds), {
        strokeColor: DANGER_RED_COLOR,
        fillAlpha: 0.24,
        byId,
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
        byId: this.index.byId,
      });
    } else if (this.selectedTiles && this.selectedTiles.length > 0) {
      drawTileSetHighlight(g, this.terrain, this.selectedTiles, SELECT_GOLD_COLOR, 0.2);
    }
  }

  getStats(): BuildingLayerStats {
    const { active, visible, dirty } = this.builtChunks.stats;
    return {
      activeChunkGraphicsCount: active,
      visibleChunkGraphicsCount: visible,
      dirtyChunkCount: dirty,
      buildingCount: this.snapshot?.buildings.length ?? 0,
      facilityCount: this.index.facilityCount,
      hasZonePreview: Boolean(this.zonePreview ?? this.zoneDemolishPreview),
      starFlashCount: this.snapshot?.starUpgradeFlashes.length ?? 0,
    };
  }

  /** 彻底销毁全部动态分块 Graphics 与叠层容器。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.builtChunks.destroy();
    this.overlayGraphics.destroy();
    this.disconnectWarnGraphics.destroy();
    this.view.destroy({ children: true });
  }
}
