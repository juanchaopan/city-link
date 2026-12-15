import type {
  FacilityBrushPreview,
  FacilityDemolishPreview,
  PlaceFacilityPreview,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type { DataViewMode, ServiceViewSubMode } from '../game/build-catalog';
import type {
  FacilityInspectDetail,
  ReadonlyFacilityRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import type { ChunkCoord } from './chunk-atlas';
import { TOTAL_CHUNKS } from './map-camera';
import {
  computeServiceBlinkAlpha,
  drawEnvironmentOverlay,
  drawFacilityBuildPreviews,
  drawPublicServiceOverlay,
  drawRippleSources,
  drawSatisfactionOverlay,
  drawSelectedFacilityHighlight,
  drawUtilitiesOverlay,
  type OverlayRippleSource,
  type ServiceOverlayDrawTargets,
  SOURCE_RIPPLE_PERIOD_MS,
} from './service-overlay-draw';

export {
  computeServiceBlinkAlpha,
  MAX_ENV_RIPPLE_SOURCES,
  SATISFACTION_TIER_COLORS,
  SERVICE_BLINK_PERIOD_MS,
  SOURCE_RIPPLE_PERIOD_MS,
} from './service-overlay-draw';

/** D6 / D15 / D9 设施建造与拆除预览输入包。 */
export interface ServiceOverlayPreviewInput {
  readonly facilityPlacePreview?: PlaceFacilityPreview | null;
  readonly facilityBrushPreview?: FacilityBrushPreview | null;
  readonly facilityDemolishPreview?: FacilityDemolishPreview | null;
  readonly facilityValidHighlightTiles?: readonly number[];
}

/** E4 / E7 / E11 / E12 选中设施高亮输入。 */
export interface SelectedFacilityHighlight {
  readonly facility: ReadonlyFacilityRenderItem;
  readonly detail: FacilityInspectDetail;
}

/** F2 / F3 / F5 / F6 覆盖层统计（供性能与单测校验）。 */
export interface ServiceOverlayStats {
  readonly mode: DataViewMode;
  readonly serviceSubMode: ServiceViewSubMode;
  readonly renderedCount: number;
  readonly rippleSourceCount: number;
  readonly blinkAlpha: number;
  readonly frozenTimeMs: number | null;
  readonly hasFacilityPreview: boolean;
  readonly hasSelectedFacility: boolean;
}

interface SnapshotOverlayKey {
  readonly listVersion: number;
  readonly level: number;
  readonly buildings: ReadonlyRoadRenderSnapshot['buildings'];
  readonly wasteStatus: ReadonlyRoadRenderSnapshot['wasteStatus'];
  readonly serviceCoverageSummary: ReadonlyRoadRenderSnapshot['serviceCoverageSummary'];
  readonly satisfactionBreakdown: ReadonlyRoadRenderSnapshot['satisfactionBreakdown'];
  readonly disconnectedFacilityIds: ReadonlyRoadRenderSnapshot['disconnectedFacilityIds'];
  readonly averageSatisfactionTier: ReadonlyRoadRenderSnapshot['averageSatisfactionTier'];
  readonly envScoreGrid: ReadonlyRoadRenderSnapshot['envScoreGrid'];
  readonly envExhaustGrid: ReadonlyRoadRenderSnapshot['envExhaustGrid'];
}

function captureSnapshotOverlayKey(
  snapshot: ReadonlyRoadRenderSnapshot | null,
): SnapshotOverlayKey | null {
  if (!snapshot) return null;
  return {
    listVersion: snapshot.listVersion,
    level: snapshot.level,
    buildings: snapshot.buildings,
    wasteStatus: snapshot.wasteStatus,
    serviceCoverageSummary: snapshot.serviceCoverageSummary,
    satisfactionBreakdown: snapshot.satisfactionBreakdown,
    disconnectedFacilityIds: snapshot.disconnectedFacilityIds,
    averageSatisfactionTier: snapshot.averageSatisfactionTier,
    envScoreGrid: snapshot.envScoreGrid,
    envExhaustGrid: snapshot.envExhaustGrid,
  };
}

const SNAPSHOT_OVERLAY_KEY_FIELDS: readonly (keyof SnapshotOverlayKey)[] = [
  'listVersion',
  'level',
  'buildings',
  'wasteStatus',
  'serviceCoverageSummary',
  'satisfactionBreakdown',
  'disconnectedFacilityIds',
  'averageSatisfactionTier',
  'envScoreGrid',
  'envExhaustGrid',
];

function isSameSnapshotOverlayKey(
  prev: SnapshotOverlayKey | null,
  next: ReadonlyRoadRenderSnapshot | null,
): boolean {
  if (prev === null || next === null) return prev === null && next === null;
  return SNAPSHOT_OVERLAY_KEY_FIELDS.every((field) => prev[field] === next[field]);
}

/**
 * F2 / F2a / F2b（公共服务/学校/垃圾）、F3（水电燃气）、F5（满意度）、F6（环境）数据覆盖层，
 * 以及 D6 / D15 设施建造预览与 E4 / E7 / E11 / E12 选中高亮层。
 *
 * 只读 `game` 状态快照，零逐格 Sprite，按可见分块裁剪批量绘制。
 */
export class ServiceOverlay {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly staticGraphics = new Graphics();
  private readonly flashGraphics = new Graphics();
  private readonly rippleGraphics = new Graphics();
  private readonly previewGraphics = new Graphics();
  private readonly selectionGraphics = new Graphics();
  private readonly visibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private readonly nextVisibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private readonly rippleSources: OverlayRippleSource[] = [];
  private visibleChunks: readonly ChunkCoord[] = [];
  private hasVisibleChunks = false;
  private mode: DataViewMode = 'none';
  private serviceSubMode: ServiceViewSubMode = 'police';
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private lastDataSnapshotKey: SnapshotOverlayKey | null = null;
  private lastPreviewSnapshotKey: SnapshotOverlayKey | null = null;
  private lastSelectionSnapshotKey: SnapshotOverlayKey | null = null;
  private previewInput: ServiceOverlayPreviewInput | null = null;
  private selectedFacility: SelectedFacilityHighlight | null = null;
  private elapsedMs = 0;
  private frozenTimeMs: number | null = null;
  private renderedCount = 0;
  private hasFlashContent = false;
  private hasRippleContent = false;
  private dataDirty = false;
  private previewDirty = false;
  private selectionDirty = false;
  private destroyed = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.view.label = 'city-service-overlay';
    this.staticGraphics.label = 'city-service-overlay-static';
    this.flashGraphics.label = 'city-service-overlay-flash';
    this.rippleGraphics.label = 'city-service-overlay-ripple';
    this.previewGraphics.label = 'city-service-overlay-preview';
    this.selectionGraphics.label = 'city-service-overlay-selection';
    this.view.addChild(
      this.staticGraphics,
      this.flashGraphics,
      this.rippleGraphics,
      this.previewGraphics,
      this.selectionGraphics,
    );
  }

  getMode(): DataViewMode {
    return this.mode;
  }

  getServiceSubMode(): ServiceViewSubMode {
    return this.serviceSubMode;
  }

  /** 切换数据视图（F2 / F3 / F5 / F6 或关闭）。 */
  setDataView(mode: DataViewMode, serviceSubMode?: ServiceViewSubMode): void {
    if (this.destroyed) return;
    const nextSub = serviceSubMode ?? this.serviceSubMode;
    if (this.mode === mode && this.serviceSubMode === nextSub) return;
    this.mode = mode;
    this.serviceSubMode = nextSub;
    this.dataDirty = true;
    this.redrawDataIfNeeded();
  }

  /** 更新只读模拟快照（按数据脏键去重，未激活或核心数据未变时直接短路不重绘）。 */
  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed || this.snapshot === snapshot) return;
    this.snapshot = snapshot;
    if (
      this.isServiceOverlayViewActive() &&
      !isSameSnapshotOverlayKey(this.lastDataSnapshotKey, snapshot)
    ) {
      this.dataDirty = true;
      this.redrawDataIfNeeded();
    }
    this.refreshAuxLayersForSnapshot(snapshot);
  }

  private refreshAuxLayersForSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.previewInput && !isSameSnapshotOverlayKey(this.lastPreviewSnapshotKey, snapshot)) {
      this.previewDirty = true;
      this.redrawPreviewIfNeeded();
    }
    if (
      this.selectedFacility &&
      !isSameSnapshotOverlayKey(this.lastSelectionSnapshotKey, snapshot)
    ) {
      this.selectionDirty = true;
      this.redrawSelectionIfNeeded();
    }
  }

  /** 更新 D6 / D15 / D9 设施建造与拆除预览。 */
  setBuildPreview(preview: ServiceOverlayPreviewInput | null): void {
    if (this.destroyed) return;
    this.previewInput = preview;
    this.previewDirty = true;
    this.redrawPreviewIfNeeded();
  }

  /** 更新 E4 / E7 / E11 / E12 选中设施高亮。 */
  setSelectedFacility(highlight: SelectedFacilityHighlight | null): void {
    if (this.destroyed) return;
    this.selectedFacility = highlight;
    this.selectionDirty = true;
    this.redrawSelectionIfNeeded();
  }

  /** 固定呼吸闪烁与波纹扩散时钟（传 `null` 恢复实时动画；视觉快照测试用）。 */
  setFrozenTimeMs(timeMs: number | null): void {
    if (this.destroyed) return;
    this.frozenTimeMs = timeMs;
    this.applyBlinkAlpha();
    if (this.hasRippleContent) {
      this.redrawRipplesOnly();
    }
  }

  /** 更新可见分块列表，按需重绘视野内覆盖层。 */
  update(visibleChunks: readonly ChunkCoord[]): void {
    if (this.destroyed) return;
    const isFirst = !this.hasVisibleChunks;
    this.nextVisibilityMask.fill(0);
    for (const chunk of visibleChunks) {
      this.nextVisibilityMask[chunk.index] = 1;
    }
    let changed = isFirst;
    for (let i = 0; i < TOTAL_CHUNKS; i += 1) {
      const nextVal = this.nextVisibilityMask[i] ?? 0;
      if (this.visibilityMask[i] !== nextVal) {
        this.visibilityMask[i] = nextVal;
        changed = true;
      }
    }
    this.visibleChunks = visibleChunks;
    this.hasVisibleChunks = true;
    if (!changed || !this.isServiceOverlayViewActive()) return;
    this.dataDirty = true;
    this.redrawDataIfNeeded();
  }

  /** 帧步进：O(1) 调整缺失楼闪烁透明度，并在 F3 / F6 有扩散波纹时仅重绘波纹层。 */
  tick(deltaMs: number): void {
    if (this.destroyed || this.frozenTimeMs !== null || deltaMs <= 0) return;
    if (!this.hasFlashContent && !this.hasRippleContent) return;
    this.elapsedMs = (this.elapsedMs + deltaMs) % (SOURCE_RIPPLE_PERIOD_MS * 3);
    if (this.hasFlashContent) {
      this.applyBlinkAlpha();
    }
    if (this.hasRippleContent) {
      this.redrawRipplesOnly();
    }
  }

  private isServiceOverlayViewActive(): boolean {
    return (
      this.mode === 'service' ||
      this.mode === 'utilities' ||
      this.mode === 'satisfaction' ||
      this.mode === 'environment'
    );
  }

  private applyBlinkAlpha(): void {
    const t = this.frozenTimeMs ?? this.elapsedMs;
    this.flashGraphics.alpha = computeServiceBlinkAlpha(t);
  }

  private redrawRipplesOnly(): void {
    this.rippleGraphics.clear();
    if (this.rippleSources.length === 0) return;
    drawRippleSources(this.rippleGraphics, this.rippleSources, this.frozenTimeMs ?? this.elapsedMs);
  }

  private dispatchDataViewDraw(
    targets: ServiceOverlayDrawTargets,
    snapshot: ReadonlyRoadRenderSnapshot,
    visMask: Uint8Array | null,
    animTime: number,
  ): number {
    if (this.mode === 'service') {
      return drawPublicServiceOverlay(
        targets,
        this.terrain,
        snapshot,
        this.serviceSubMode,
        visMask,
      );
    }
    if (this.mode === 'utilities') {
      return drawUtilitiesOverlay(targets, this.terrain, snapshot, visMask, animTime);
    }
    if (this.mode === 'satisfaction') {
      return drawSatisfactionOverlay(targets, this.terrain, snapshot, visMask);
    }
    return drawEnvironmentOverlay(targets, this.terrain, snapshot, {
      visibleChunks: this.visibleChunks,
      visibilityMask: visMask,
      animTimeMs: animTime,
    });
  }

  private redrawDataIfNeeded(): void {
    if (!this.dataDirty) return;
    this.dataDirty = false;
    this.staticGraphics.clear();
    this.flashGraphics.clear();
    this.rippleGraphics.clear();
    this.rippleSources.length = 0;
    this.hasFlashContent = false;
    this.hasRippleContent = false;
    this.renderedCount = 0;

    if (!this.snapshot || !this.isServiceOverlayViewActive()) {
      this.lastDataSnapshotKey = null;
      return;
    }
    this.lastDataSnapshotKey = captureSnapshotOverlayKey(this.snapshot);
    const visMask = this.hasVisibleChunks ? this.visibilityMask : null;
    const animTime = this.frozenTimeMs ?? this.elapsedMs;
    const targets: ServiceOverlayDrawTargets = {
      staticG: this.staticGraphics,
      flashG: this.flashGraphics,
      rippleG: this.rippleGraphics,
      rippleSources: this.rippleSources,
      hasFlash: false,
      hasRipple: false,
    };

    this.renderedCount = this.dispatchDataViewDraw(targets, this.snapshot, visMask, animTime);
    this.hasFlashContent = targets.hasFlash;
    this.hasRippleContent = targets.hasRipple;
    if (this.hasFlashContent) this.applyBlinkAlpha();
  }

  private redrawPreviewIfNeeded(): void {
    if (!this.previewDirty) return;
    this.previewDirty = false;
    this.previewGraphics.clear();
    if (!this.previewInput) {
      this.lastPreviewSnapshotKey = null;
      return;
    }
    this.lastPreviewSnapshotKey = captureSnapshotOverlayKey(this.snapshot);
    drawFacilityBuildPreviews(this.previewGraphics, this.terrain, this.snapshot, {
      placePreview: this.previewInput.facilityPlacePreview,
      brushPreview: this.previewInput.facilityBrushPreview,
      demolishPreview: this.previewInput.facilityDemolishPreview,
      validHighlightTiles: this.previewInput.facilityValidHighlightTiles,
    });
  }

  private redrawSelectionIfNeeded(): void {
    if (!this.selectionDirty) return;
    this.selectionDirty = false;
    this.selectionGraphics.clear();
    if (!this.selectedFacility) {
      this.lastSelectionSnapshotKey = null;
      return;
    }
    this.lastSelectionSnapshotKey = captureSnapshotOverlayKey(this.snapshot);
    drawSelectedFacilityHighlight(
      this.selectionGraphics,
      this.terrain,
      this.snapshot,
      this.selectedFacility.facility,
      this.selectedFacility.detail,
    );
  }

  private hasActiveFacilityPreview(): boolean {
    const p = this.previewInput;
    if (!p) return false;
    return Boolean(
      p.facilityPlacePreview ??
      p.facilityBrushPreview ??
      p.facilityDemolishPreview ??
      (p.facilityValidHighlightTiles && p.facilityValidHighlightTiles.length > 0),
    );
  }

  getStats(): ServiceOverlayStats {
    const t = this.frozenTimeMs ?? this.elapsedMs;
    return {
      mode: this.mode,
      serviceSubMode: this.serviceSubMode,
      renderedCount: this.renderedCount,
      rippleSourceCount: this.rippleSources.length,
      blinkAlpha: computeServiceBlinkAlpha(t),
      frozenTimeMs: this.frozenTimeMs,
      hasFacilityPreview: this.hasActiveFacilityPreview(),
      hasSelectedFacility: this.selectedFacility !== null,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.rippleSources.length = 0;
    this.staticGraphics.destroy();
    this.flashGraphics.destroy();
    this.rippleGraphics.destroy();
    this.previewGraphics.destroy();
    this.selectionGraphics.destroy();
    this.view.destroy({ children: true });
  }
}
