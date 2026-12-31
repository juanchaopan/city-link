/** 把线路、交通视图、路上的车、红绿灯和地下视图合成一组，由地图统一驱动。 */

import type { TrafficFlowLine } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { type Container, Graphics } from 'pixi.js';
import type { DataViewMode } from '../game/build-catalog';
import type { GraphicsQuality } from '../game/client-settings';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { EntranceArrows } from './entrance-arrows';
import type { MapCamera, WorldBounds } from './map-camera';
import { ParticleAtlas } from './particle-atlas';
import type { RoadPlan } from './road-approach';
import type { RoadLayerPreviewInput } from './road-overlay-draw';
import { SignalLamps } from './signal-lamps';
import { TrafficOverlay, type TrafficSubMode } from './traffic-overlay';
import { TransitLayer } from './transit-layer';
import { VehicleLayer } from './vehicle-layer';

/** 看地下时地面还看得见多少，用多久变过去。 */
export const UNDERGROUND_GROUND_ALPHA = 0.25;
export const UNDERGROUND_REVEAL_MS = 300;
/** 看公交客流时地面道路淡到多少。 */
const TRANSIT_USAGE_ROAD_ALPHA = 0.4;
/** 地下的底色。 */
const UNDERGROUND_COLOR = 0x223444;

export interface TransportLayerStats {
  readonly vehicleCount: number;
  readonly arrowCount: number;
  /** 楼里的出入口箭头。 */
  readonly entranceArrowCount: number;
  /** 地下显现了多少，0 到 1。 */
  readonly undergroundProgress: number;
}

/** 镜头现在看到的范围，以及是不是近到画精细图或街道档。 */
interface VisibleArea {
  readonly bounds: WorldBounds;
  readonly isDetailed: boolean;
  readonly isStreetOrCloser: boolean;
}

/** 线路、交通和地下视图的全部图层。 */
export class TransportLayers {
  /**
   * 盖在整个地面上的地下底色。
   *
   * 地面由许多重叠的分块组成，逐个调透明度会露出接缝和楼的背面；盖一层底色得到同样的深浅，又没有接缝。
   */
  readonly groundCover = new Graphics().rect(0, 0, 1, 1).fill({ color: UNDERGROUND_COLOR });
  readonly transit: TransitLayer;
  readonly traffic: TrafficOverlay;
  readonly entrances: EntranceArrows;
  readonly vehicles: VehicleLayer;
  /** 和车共用时钟，由楼的图层画出来。 */
  readonly lamps = new SignalLamps();
  private readonly atlas = new ParticleAtlas();
  private readonly roads: Container;
  private dataView: DataViewMode = 'none';
  private trafficSubMode: TrafficSubMode = 'all';
  private preview: RoadLayerPreviewInput | null = null;
  private visibleArea: VisibleArea | null = null;
  private graphicsQuality: GraphicsQuality = 'standard';
  private undergroundProgress = 0;
  private isTimeFrozen = false;

  /** `roads` 是道路层，看公交客流时变淡。 */
  constructor(terrain: TerrainData, roads: Container) {
    this.roads = roads;
    this.groundCover.label = 'city-underground-cover';
    this.transit = new TransitLayer(terrain, () => {
      this.settleUnderground();
      this.refreshVehicleView();
    });
    this.traffic = new TrafficOverlay(terrain, this.atlas);
    this.entrances = new EntranceArrows(terrain);
    this.vehicles = new VehicleLayer(terrain, this.atlas);
    this.applyUnderground();
  }

  /** `plan` 是由同一份快照算出的普通路几何。 */
  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null, plan: RoadPlan): void {
    this.transit.setSnapshot(snapshot);
    this.traffic.setSnapshot(snapshot);
    this.entrances.setSnapshot(snapshot);
    this.vehicles.setSnapshot(snapshot, plan);
    this.lamps.setPlan(plan);
    this.syncLampClock();
  }

  setPreview(preview: RoadLayerPreviewInput | null): void {
    this.preview = preview;
    this.transit.setPreview(preview);
    this.applyMode();
  }

  setDataView(mode: DataViewMode): void {
    this.dataView = mode;
    this.applyMode();
  }

  setTrafficSubMode(subMode: TrafficSubMode): void {
    this.trafficSubMode = subMode;
    this.applyMode();
  }

  setFlowLines(lines: readonly TrafficFlowLine[] | null): void {
    this.traffic.setFlowLines(lines);
  }

  /** 按画质档位控制远景车辆与粒子：流畅档仅在街道档及以上显示路上的车。 */
  setGraphicsQuality(quality: GraphicsQuality): void {
    if (this.graphicsQuality === quality) return;
    this.graphicsQuality = quality;
    this.refreshVehicleView();
  }

  /** 全部动效定在某一时刻，截图时用；传 null 恢复走动。 */
  setFrozenTime(timeMs: number | null): void {
    this.isTimeFrozen = timeMs !== null;
    this.transit.setTimeFrozen(this.isTimeFrozen);
    this.traffic.setFrozenTime(timeMs);
    this.vehicles.setFrozenTime(timeMs);
    this.syncLampClock();
    this.settleUnderground();
  }

  /** 镜头变化后更新底色的范围、箭头和车辆。 */
  updateView(camera: MapCamera): void {
    const { renderMode, zoomTier } = camera.getState();
    const bounds = camera.getViewportWorldBounds();
    const isStreetOrCloser = zoomTier === 'street' || zoomTier === 'closeup';
    this.visibleArea = { bounds, isDetailed: renderMode === 'detailed', isStreetOrCloser };
    this.groundCover.position.set(bounds.minX, bounds.minY);
    this.groundCover.scale.set(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
    this.transit.setRenderMode(renderMode);
    this.traffic.setView(bounds, zoomTier !== 'overview');
    this.entrances.setView(bounds, isStreetOrCloser);
    this.refreshVehicleView();
  }

  tick(deltaMs: number): void {
    this.transit.tick(deltaMs);
    this.traffic.tick(deltaMs);
    this.vehicles.tick(deltaMs);
    this.syncLampClock();
    this.advanceUnderground(deltaMs);
  }

  getStats(): TransportLayerStats {
    return {
      vehicleCount: this.vehicles.vehicleCount,
      arrowCount: this.traffic.arrowCount,
      entranceArrowCount: this.entrances.arrowCount,
      undergroundProgress: this.undergroundProgress,
    };
  }

  destroy(): void {
    this.transit.destroy();
    this.traffic.destroy();
    this.entrances.destroy();
    this.vehicles.destroy();
    this.lamps.destroy();
    this.groundCover.destroy();
    this.atlas.destroy();
  }

  /** 灯和车看同一个钟，车停下来时灯也停。 */
  private syncLampClock(): void {
    this.lamps.setTime(this.vehicles.timeMs);
  }

  private showsUnderground(): boolean {
    return (
      this.dataView === 'metro' ||
      this.preview?.undergroundVisible === true ||
      this.transit.isMetroLineSelected
    );
  }

  /** 交通视图里由箭头和线路表示车流，再画车会挡住颜色。 */
  private showsVehicles(): boolean {
    return this.dataView !== 'traffic' && !this.showsUnderground();
  }

  /** 按镜头、画质和当前视图决定画不画路上的车；镜头还没定时不画。 */
  private refreshVehicleView(): void {
    const { visibleArea } = this;
    if (!visibleArea) return;
    const zoomAllowed =
      this.graphicsQuality === 'smooth' ? visibleArea.isStreetOrCloser : visibleArea.isDetailed;
    this.vehicles.setView(visibleArea.bounds, zoomAllowed && this.showsVehicles());
  }

  private applyMode(): void {
    const isTraffic = this.dataView === 'traffic';
    const isUsage = isTraffic && this.trafficSubMode === 'transit';
    const isDrawingBus = this.preview?.transitDraft?.mode === 'bus';
    const showsRoadTraffic = isTraffic && this.trafficSubMode === 'all';
    this.traffic.setLoadsVisible(showsRoadTraffic);
    this.entrances.setOpen(showsRoadTraffic);
    this.transit.setBusLineDisplay(isUsage ? 'usage' : isDrawingBus ? 'routes' : 'hidden');
    this.roads.alpha = isUsage ? TRANSIT_USAGE_ROAD_ALPHA : 1;
    this.settleUnderground();
  }

  private advanceUnderground(deltaMs: number): void {
    const target = this.showsUnderground() ? 1 : 0;
    if (this.isTimeFrozen || this.undergroundProgress === target) return;
    const step = deltaMs / UNDERGROUND_REVEAL_MS;
    this.undergroundProgress =
      target === 1
        ? Math.min(1, this.undergroundProgress + step)
        : Math.max(0, this.undergroundProgress - step);
    this.applyUnderground();
  }

  /** 时钟定住时不走动画，直接到显现完的样子。 */
  private settleUnderground(): void {
    if (!this.isTimeFrozen) return;
    this.undergroundProgress = this.showsUnderground() ? 1 : 0;
    this.applyUnderground();
  }

  private applyUnderground(): void {
    const progress = this.undergroundProgress;
    const { undergroundView } = this.transit;
    this.groundCover.alpha = progress * (1 - UNDERGROUND_GROUND_ALPHA);
    this.groundCover.visible = progress > 0;
    undergroundView.alpha = progress;
    undergroundView.visible = progress > 0;
  }
}
