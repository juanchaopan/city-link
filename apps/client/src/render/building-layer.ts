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
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import {
  drawBuildingOutlineSet,
  drawDetailedBuilding,
  drawDynamicBuildingStatusOverlay,
  drawTileSetHighlight,
  drawZoneBrushPreviewOverlay,
  drawZoneDemolishPreviewOverlay,
} from './building-draw';
import type { ChunkCoord } from './chunk-atlas';
import { CHUNK_TILES, CHUNKS_PER_AXIS, type MapRenderMode, TOTAL_CHUNKS } from './map-camera';

export { buildBakedBuildingColorLookup, computeBuildingFootprintQuad } from './building-draw';

const SELECT_GOLD_COLOR = 0xffd147;
const EMPTY_ZONE_OUTLINE_COLOR = 0x4dd0e1;
const DANGER_RED_COLOR = 0xd2473a;

/** 楼宇渲染层统计（用于性能回归与单测校验）。 */
export interface BuildingLayerStats {
  readonly activeChunkGraphicsCount: number;
  readonly visibleChunkGraphicsCount: number;
  readonly dirtyChunkCount: number;
  readonly buildingCount: number;
  readonly hasZonePreview: boolean;
  readonly starFlashCount: number;
}

function chunkIndexOfBuilding(b: ReadonlyBuildingRenderItem): number {
  const cx = Math.max(0, Math.min(CHUNKS_PER_AXIS - 1, Math.floor(b.anchorX / CHUNK_TILES)));
  const cy = Math.max(0, Math.min(CHUNKS_PER_AXIS - 1, Math.floor(b.anchorY / CHUNK_TILES)));
  return cy * CHUNKS_PER_AXIS + cx;
}

function indexBuildingsByChunk(
  snapshot: ReadonlyRoadRenderSnapshot | null,
): Map<number, ReadonlyBuildingRenderItem[]> {
  const byChunk = new Map<number, ReadonlyBuildingRenderItem[]>();
  if (!snapshot || snapshot.buildings.length === 0) return byChunk;

  for (const b of snapshot.buildings) {
    const cIdx = chunkIndexOfBuilding(b);
    const list = byChunk.get(cIdx);
    if (list) list.push(b);
    else byChunk.set(cIdx, [b]);
  }
  // 块内按等距画家顺序（anchorX + anchorY 从远到近）排序，确保 2.5D 前后遮挡正确。
  for (const list of byChunk.values()) {
    list.sort((a, b) => a.anchorX + a.anchorY - (b.anchorX + b.anchorY) || a.id - b.id);
  }
  return byChunk;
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
  private readonly chunkGraphics = new Map<number, Graphics>();
  private readonly dirtyChunks = new Set<number>();
  private readonly visibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private byChunk = new Map<number, ReadonlyBuildingRenderItem[]>();
  private zonePreview: ZoneBrushPreview | null = null;
  private zoneDemolishPreview: ZoneOrBuildingDemolishPreview | null = null;
  private extraDangerBuildingIds: readonly number[] = [];
  private selectedBuildingId: number | null = null;
  private selectedTiles: readonly number[] | null = null;
  private highlightedEmptyZoneTiles: readonly number[] | null = null;
  private visibleChunkGraphicsCount = 0;
  private overlayDirty = false;
  private destroyed = false;

  constructor(terrain: TerrainData, config: BalanceConfig = BALANCE_CONFIG_V1) {
    this.terrain = terrain;
    this.config = config;
    this.view.label = 'city-building-layer';
    this.builtChunkLayer.label = 'city-building-built-chunks';
    this.overlayGraphics.label = 'city-building-overlay';
    this.view.addChild(this.builtChunkLayer, this.overlayGraphics);
  }

  /** 仅刷新动态覆盖层（施工进度环、搬空红框、升星闪光、预览虚影与高亮），不标脏分块。 */
  refreshOverlay(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed) return;
    this.snapshot = snapshot;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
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
    this.byChunk = indexBuildingsByChunk(snapshot);

    if (dirtyChunks && dirtyChunks.length > 0) {
      for (const c of dirtyChunks) {
        this.markChunkDirty(c.cx, c.cy);
      }
    } else {
      for (const key of prevKeys) this.dirtyChunks.add(key);
      for (const key of this.byChunk.keys()) this.dirtyChunks.add(key);
    }

    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 设置 D5 分区画刷预览虚影。 */
  setZoneBrushPreview(preview: ZoneBrushPreview | null): void {
    if (this.destroyed) return;
    this.zonePreview = preview;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 设置推土机“分区 + 楼”拆除预览红框。 */
  setZoneDemolishPreview(preview: ZoneOrBuildingDemolishPreview | null): void {
    if (this.destroyed) return;
    this.zoneDemolishPreview = preview;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 同步道路/推土机征收或拆除建筑 ID，确保红框绘制在楼宇立体图形之上。 */
  setExtraDangerBuildingIds(ids: readonly number[]): void {
    if (this.destroyed) return;
    this.extraDangerBuildingIds = ids;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 设置选中楼宇或农田金边高亮（E1/E2/E6）。 */
  setSelectedBuilding(buildingId: number | null, tiles?: readonly number[]): void {
    if (this.destroyed) return;
    this.selectedBuildingId = buildingId;
    this.selectedTiles = tiles ?? null;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 设置空分区同块轮廓高亮（E12）。 */
  setHighlightedEmptyZoneTiles(tiles: readonly number[] | null): void {
    if (this.destroyed) return;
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

  /** 按可见分块与渲染模式裁剪分块并按需重绘脏块。 */
  update(visibleChunks: readonly ChunkCoord[], renderMode: MapRenderMode): void {
    if (this.destroyed) return;
    this.redrawOverlayIfNeeded();

    if (renderMode === 'baked') {
      this.builtChunkLayer.visible = false;
      this.visibleChunkGraphicsCount = 0;
      return;
    }

    this.builtChunkLayer.visible = true;
    this.visibilityMask.fill(0);
    for (const chunk of visibleChunks) {
      this.visibilityMask[chunk.index] = 1;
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

  private redrawOverlayIfNeeded(): void {
    if (!this.overlayDirty) return;
    this.overlayDirty = false;
    const g = this.overlayGraphics;
    g.clear();

    if (this.snapshot) {
      drawDynamicBuildingStatusOverlay(g, this.terrain, this.snapshot, this.config);
    }
    if (this.zonePreview) {
      drawZoneBrushPreviewOverlay(g, this.terrain, this.snapshot, this.zonePreview);
    }
    if (this.zoneDemolishPreview) {
      drawZoneDemolishPreviewOverlay(g, this.terrain, this.snapshot, this.zoneDemolishPreview);
    }
    if (this.snapshot && this.extraDangerBuildingIds.length > 0) {
      drawBuildingOutlineSet(g, this.terrain, this.snapshot, new Set(this.extraDangerBuildingIds), {
        strokeColor: DANGER_RED_COLOR,
        fillAlpha: 0.24,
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
    for (const b of list) {
      drawDetailedBuilding(g, this.terrain, b, climate);
    }
  }

  getStats(): BuildingLayerStats {
    return {
      activeChunkGraphicsCount: this.chunkGraphics.size,
      visibleChunkGraphicsCount: this.visibleChunkGraphicsCount,
      dirtyChunkCount: this.dirtyChunks.size,
      buildingCount: this.snapshot?.buildings.length ?? 0,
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
    this.view.destroy({ children: true });
  }
}
