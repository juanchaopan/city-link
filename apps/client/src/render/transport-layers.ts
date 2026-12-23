/** 把线路、交通视图、路上的车和地下视图合成一组，由地图统一驱动。 */

import type { TrafficFlowLine } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { type Container, Graphics } from 'pixi.js';
import type { DataViewMode } from '../game/build-catalog';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { MapCamera } from './map-camera';
import { ParticleAtlas } from './particle-pool';
import type { RoadLayerPreviewInput } from './road-overlay-draw';
import { TrafficOverlay, type TrafficSubMode } from './traffic-overlay';
import { TransitLayer } from './transit-layer';
import { VehicleLayer } from './vehicle-layer';

/** 看地下时地面留多少透明度，用多久变过去。 */
export const UNDERGROUND_GROUND_ALPHA = 0.25;
export const UNDERGROUND_REVEAL_MS = 300;
/** 看公交客流时地面道路淡到多少。 */
const TRANSIT_USAGE_ROAD_ALPHA = 0.4;
/** 地面变淡以后透出来的底色。 */
const UNDERGROUND_BACKDROP = 0x223444;

export interface TransportLayerStats {
  readonly vehicleCount: number;
  readonly arrowCount: number;
  /** 地下显现了多少，0 到 1。 */
  readonly undergroundProgress: number;
}

/** 地图上会被地下视图和客流分项变淡的部分。 */
export interface DimmableLayers {
  /** 地形、道路和楼。 */
  readonly ground: Container;
  readonly roads: Container;
}

/** 线路、交通和地下视图的全部图层。 */
export class TransportLayers {
  readonly backdrop = new Graphics();
  readonly transit: TransitLayer;
  readonly traffic: TrafficOverlay;
  readonly vehicles: VehicleLayer;
  private readonly atlas = new ParticleAtlas();
  private readonly dimmable: DimmableLayers;
  private dataView: DataViewMode = 'none';
  private trafficSubMode: TrafficSubMode = 'all';
  private preview: RoadLayerPreviewInput | null = null;
  private undergroundProgress = 0;
  private isTimeFrozen = false;

  constructor(terrain: TerrainData, dimmable: DimmableLayers) {
    this.dimmable = dimmable;
    this.transit = new TransitLayer(terrain);
    this.traffic = new TrafficOverlay(terrain, this.atlas);
    this.vehicles = new VehicleLayer(terrain, this.atlas);
    this.applyUnderground();
  }

  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    this.transit.setSnapshot(snapshot);
    this.traffic.setSnapshot(snapshot);
    this.vehicles.setSnapshot(snapshot);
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

  /** 全部动效定在某一时刻，截图时用；传 null 恢复走动。 */
  setFrozenTime(timeMs: number | null): void {
    this.isTimeFrozen = timeMs !== null;
    this.transit.setTimeFrozen(this.isTimeFrozen);
    this.traffic.setFrozenTime(timeMs);
    this.vehicles.setFrozenTime(timeMs);
    this.settleUnderground();
  }

  /** 镜头变化后更新底色大小、箭头和车辆。 */
  updateView(camera: MapCamera): void {
    const { renderMode, zoomTier } = camera.getState();
    const { width, height } = camera.getViewport();
    const bounds = camera.getViewportWorldBounds();
    this.backdrop.clear().rect(0, 0, width, height).fill({ color: UNDERGROUND_BACKDROP });
    this.transit.setRenderMode(renderMode);
    this.traffic.setView(bounds, zoomTier !== 'overview');
    this.vehicles.setView(bounds, renderMode === 'detailed' && !this.showsUnderground());
  }

  tick(deltaMs: number): void {
    this.transit.tick(deltaMs);
    this.traffic.tick(deltaMs);
    this.vehicles.tick(deltaMs);
    this.advanceUnderground(deltaMs);
  }

  getStats(): TransportLayerStats {
    return {
      vehicleCount: this.vehicles.vehicleCount,
      arrowCount: this.traffic.arrowCount,
      undergroundProgress: this.undergroundProgress,
    };
  }

  destroy(): void {
    this.transit.destroy();
    this.traffic.destroy();
    this.vehicles.destroy();
    this.backdrop.destroy();
    this.atlas.destroy();
  }

  private showsUnderground(): boolean {
    return this.dataView === 'metro' || this.preview?.undergroundVisible === true;
  }

  private applyMode(): void {
    const isTraffic = this.dataView === 'traffic';
    const isUsage = isTraffic && this.trafficSubMode === 'transit';
    const isDrawingBus = this.preview?.transitDraft?.mode === 'bus';
    this.traffic.setLoadsVisible(isTraffic && this.trafficSubMode === 'all');
    this.transit.setBusLineDisplay(isUsage ? 'usage' : isDrawingBus ? 'routes' : 'hidden');
    this.dimmable.roads.alpha = isUsage ? TRANSIT_USAGE_ROAD_ALPHA : 1;
    if (this.isTimeFrozen) this.settleUnderground();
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

  /** 不走动画，直接到显现完的样子。 */
  private settleUnderground(): void {
    if (!this.isTimeFrozen) return;
    this.undergroundProgress = this.showsUnderground() ? 1 : 0;
    this.applyUnderground();
  }

  private applyUnderground(): void {
    const progress = this.undergroundProgress;
    this.dimmable.ground.alpha = 1 - progress * (1 - UNDERGROUND_GROUND_ALPHA);
    this.transit.undergroundView.alpha = progress;
    this.transit.undergroundView.visible = progress > 0;
    this.backdrop.alpha = progress;
    this.backdrop.visible = progress > 0;
  }
}
