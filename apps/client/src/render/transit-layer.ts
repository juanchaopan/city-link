/** 公交站牌、公交线、地下的地铁线，以及铁路、车站和线路的虚影。 */

import type { FlowTier, TransitUsageView } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type { TransitTapRejection } from '../game/build-controller';
import type {
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import type {
  ReadonlyTransitLineItem,
  TransitRouteShape,
  TransportRoad,
} from '../game/transport-view';
import type { MapRenderMode, WorldPoint } from './map-camera';
import { createRoadLiftLookup, tileWorldOf } from './path-geometry';
import { collectRingCenters, NO_RINGS, type RingCenters, tilesToRoadPath } from './ring-routing';
import type { RoadLayerPreviewInput } from './road-overlay-draw';
import {
  drawBrokenLinkIcon,
  drawBusStopSign,
  drawMetroStationDisc,
  drawTransitRibbon,
  METRO_PATH_LIFT,
  metroTilesToWorldPath,
  resolveRibbonColor,
} from './transit-draw';
import {
  drawBusGhost,
  drawMetroGhost,
  drawRailGhost,
  drawRailStationGhost,
  drawTapRejection,
} from './transport-preview-draw';

/** 被拒绝的点击闪多久，闪几下。 */
const REJECTION_DURATION_MS = 900;
const REJECTION_BLINKS = 3;
/** 没完工的线、正在改的原线路，以及选中一条线时的其他线，都画淡一些。 */
const FADED_ALPHA = 0.45;

/** 公交线什么时候画：不画、画出走向、按客流画粗细。 */
export type BusLineDisplay = 'hidden' | 'routes' | 'usage';

/** 画线用到的数据；每一份都还是同一个对象时不用重画。 */
interface LineSources {
  readonly transitLines: readonly ReadonlyTransitLineItem[];
  readonly roads: readonly TransportRoad[];
  readonly intersections: readonly ReadonlyIntersectionRenderItem[];
  readonly usage: TransitUsageView | null;
}

const NO_SOURCES: LineSources = { transitLines: [], roads: [], intersections: [], usage: null };

function areSameSources(a: LineSources, b: LineSources): boolean {
  return (Object.keys(a) as (keyof LineSources)[]).every((key) => a[key] === b[key]);
}

/** 现在载客的走向：改线施工期间还是原来的走向。 */
function servedShape(line: ReadonlyTransitLineItem): TransitRouteShape {
  return line.operating ?? line;
}

/** 公交站牌、线路和虚影；只在内容变化时重画，不逐帧重建。 */
export class TransitLayer {
  /** 画在楼上面的部分。 */
  readonly surfaceView = new Container();
  /** 地面变淡以后露出来的地下部分。 */
  readonly undergroundView = new Container();
  private readonly terrain: TerrainData;
  private readonly onSelectionChanged: () => void;
  private readonly busLines = new Graphics();
  private readonly busStops = new Graphics();
  private readonly surfacePreview = new Graphics();
  private readonly rejectionMark = new Graphics();
  private readonly metroLines = new Graphics();
  private readonly metroPreview = new Graphics();
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private sources = NO_SOURCES;
  private liftOf: (tile: number) => number = () => 0;
  private rings: RingCenters = NO_RINGS;
  private usageTiers: ReadonlyMap<number, FlowTier> = new Map();
  private busDisplay: BusLineDisplay = 'hidden';
  private selectedLineId: number | null = null;
  private editedLineId: number | null = null;
  private rejection: TransitTapRejection | null = null;
  private rejectionAgeMs = 0;
  private isTimeFrozen = false;

  /** `onSelectionChanged` 在选中的线变了以后调用。 */
  constructor(terrain: TerrainData, onSelectionChanged: () => void) {
    this.terrain = terrain;
    this.onSelectionChanged = onSelectionChanged;
    this.surfaceView.label = 'city-transit-surface';
    this.undergroundView.label = 'city-transit-underground';
    this.surfaceView.addChild(
      this.busLines,
      this.busStops,
      this.surfacePreview,
      this.rejectionMark,
    );
    this.undergroundView.addChild(this.metroLines, this.metroPreview);
  }

  /** 选中的是不是地铁线；要露出地下才看得见。 */
  get isMetroLineSelected(): boolean {
    return this.sources.transitLines.some(
      ({ id, mode }) => id === this.selectedLineId && mode === 'metro',
    );
  }

  /** 线路、道路、路口或客流换了新的一份时重画。 */
  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    this.snapshot = snapshot;
    this.refreshSources();
  }

  /** 切换公交线的画法。 */
  setBusLineDisplay(display: BusLineDisplay): void {
    if (this.busDisplay === display) return;
    this.busDisplay = display;
    if (!this.refreshSources()) this.redrawLines();
  }

  /** 选中一条线（E9）：不在线路视图里也画出它的走向，其他线变淡。 */
  setSelectedLine(lineId: number | null): void {
    if (this.selectedLineId === lineId) return;
    this.selectedLineId = lineId;
    this.redrawLines();
    this.onSelectionChanged();
  }

  /** 更新虚影；正在改的线画淡，好看清新走向。 */
  setPreview(preview: RoadLayerPreviewInput | null): void {
    this.drawPreviews(preview);
    this.updateRejection(preview?.transitDraft?.rejection ?? null);
    const editedLineId = preview?.transitDraft?.lineId ?? null;
    if (editedLineId === this.editedLineId) return;
    this.editedLineId = editedLineId;
    this.redrawLines();
  }

  /** 缩小到预画图时站牌太密，不画。 */
  setRenderMode(renderMode: MapRenderMode): void {
    this.busStops.visible = renderMode === 'detailed';
  }

  /** 时间定住时，被拒绝的图标一直亮着，截图才稳定。 */
  setTimeFrozen(isFrozen: boolean): void {
    this.isTimeFrozen = isFrozen;
    this.applyRejectionVisibility();
  }

  /** 推进被拒绝图标的闪烁。 */
  tick(deltaMs: number): void {
    if (!this.rejection || this.isTimeFrozen) return;
    this.rejectionAgeMs += deltaMs;
    this.applyRejectionVisibility();
  }

  destroy(): void {
    this.surfaceView.destroy({ children: true });
    this.undergroundView.destroy({ children: true });
  }

  private readSources(): LineSources {
    if (!this.snapshot) return NO_SOURCES;
    const { transport, intersections } = this.snapshot;
    const { roads, transitLines } = transport.lists;
    return {
      roads,
      transitLines,
      intersections,
      usage: this.busDisplay === 'usage' ? transport.getTransitUsage() : null,
    };
  }

  /** 数据换了新的一份就重画，返回有没有重画。 */
  private refreshSources(): boolean {
    const previous = this.sources;
    const next = this.readSources();
    if (areSameSources(previous, next)) return false;
    this.sources = next;
    if (next.roads !== previous.roads) this.liftOf = createRoadLiftLookup(next.roads);
    this.rings = collectRingCenters(next.intersections);
    this.usageTiers = new Map(next.usage?.lines.map(({ lineId, tier }) => [lineId, tier]));
    this.redrawLines();
    return true;
  }

  /** 公交沿路面走，经过环岛时绕着环道。 */
  private traceBusPath(tiles: ArrayLike<number>): WorldPoint[] {
    return tilesToRoadPath(this.terrain, tiles, this.liftOf, this.rings);
  }

  private drawPreviews(preview: RoadLayerPreviewInput | null): void {
    this.surfacePreview.clear();
    this.metroPreview.clear();
    if (!preview) return;
    const { railPreview, railStationPreview, busPreview, metroPreview, handles } = preview;
    const g = this.surfacePreview;
    if (railPreview) {
      const blockedTiles = new Set(preview.roundaboutBlockedTiles);
      drawRailGhost(g, this.terrain, railPreview, { handles, blockedTiles });
    }
    if (railStationPreview) drawRailStationGhost(g, this.terrain, railStationPreview);
    if (busPreview) {
      drawBusGhost(g, this.terrain, busPreview, this.traceBusPath(busPreview.pathTiles));
    }
    if (metroPreview) drawMetroGhost(this.metroPreview, this.terrain, metroPreview, handles);
  }

  private updateRejection(rejection: TransitTapRejection | null): void {
    if (rejection === this.rejection) return;
    this.rejection = rejection;
    this.rejectionAgeMs = 0;
    this.rejectionMark.clear();
    if (rejection) drawTapRejection(this.rejectionMark, this.terrain, rejection);
    this.applyRejectionVisibility();
  }

  private applyRejectionVisibility(): void {
    const progress = this.rejectionAgeMs / REJECTION_DURATION_MS;
    const isLit = Math.floor(progress * REJECTION_BLINKS * 2) % 2 === 0;
    this.rejectionMark.visible = this.isTimeFrozen || (progress < 1 && isLit);
  }

  private redrawLines(): void {
    for (const g of [this.busLines, this.busStops, this.metroLines]) g.clear();
    for (const line of this.sources.transitLines) {
      if (line.mode === 'bus') this.drawBusLine(line);
      else this.drawMetroLine(line);
    }
    this.drawStations();
  }

  private alphaOf(line: ReadonlyTransitLineItem): number {
    const isOtherSelected = this.selectedLineId !== null && line.id !== this.selectedLineId;
    const isFaded =
      isOtherSelected || line.id === this.editedLineId || line.status === 'constructing';
    return isFaded ? FADED_ALPHA : 1;
  }

  private drawBusLine(line: ReadonlyTransitLineItem): void {
    if (this.busDisplay === 'hidden' && line.id !== this.selectedLineId) return;
    drawTransitRibbon(this.busLines, this.traceBusPath(servedShape(line).path), {
      mode: 'bus',
      color: resolveRibbonColor(line),
      alpha: this.alphaOf(line),
      ...(this.busDisplay === 'usage' ? { tier: this.usageTiers.get(line.id) ?? 0 } : {}),
    });
  }

  private drawMetroLine(line: ReadonlyTransitLineItem): void {
    drawTransitRibbon(
      this.metroLines,
      metroTilesToWorldPath(this.terrain, servedShape(line).path),
      {
        mode: 'metro',
        color: resolveRibbonColor(line),
        alpha: this.alphaOf(line),
      },
    );
  }

  /** 站画在全部线上面；几条线合用的站只画一次。 */
  private drawStations(): void {
    for (const mode of ['bus', 'metro'] as const) {
      const linesByStop = new Map<number, ReadonlyTransitLineItem[]>();
      for (const line of this.sources.transitLines) {
        if (line.mode !== mode) continue;
        for (const stop of new Set(servedShape(line).stops)) {
          linesByStop.set(stop, [...(linesByStop.get(stop) ?? []), line]);
        }
      }
      for (const [stop, lines] of linesByStop) this.drawStation(stop, lines);
    }
  }

  private drawStation(stop: number, lines: readonly ReadonlyTransitLineItem[]): void {
    const [first] = lines;
    if (!first) return;
    const color = resolveRibbonColor(first);
    const isBus = first.mode === 'bus';
    const g = isBus ? this.busStops : this.metroLines;
    const at = tileWorldOf(this.terrain, stop, isBus ? 0 : METRO_PATH_LIFT);
    if (isBus) drawBusStopSign(g, at, color);
    else drawMetroStationDisc(g, at, { color, isInterchange: lines.length > 1 });
    if (lines.some(({ suspended }) => suspended)) drawBrokenLinkIcon(g, at);
  }
}
