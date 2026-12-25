/** 把路上的车画到地图上：放大到街道时才画，拉远到预画图时收起。 */

import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { WorldBounds } from './map-camera';
import { type ParticleAtlas, ParticlePool } from './particle-pool';
import { buildTrafficLanes, buildTrafficLinkPaths, listBusServices } from './traffic-paths';
import { VehicleFleet } from './vehicle-fleet';

/** 小车的几种车身颜色。 */
const CAR_COLORS = [0xffffff, 0xd9dde2, 0xd2553f, 0x3a7fc1, 0xf2c94c, 0x5b6670] as const;
const BUS_COLOR = 0xf0a030;
const VEHICLE_SCALE = 0.72;
/** 一帧最多推进多久；切回前台时不会一下子跳很远。 */
const MAX_STEP_MS = 100;

/** 路上的车；交通结果重新发布时才重建车道。 */
export class VehicleLayer {
  private readonly terrain: TerrainData;
  private readonly fleet = new VehicleFleet();
  private readonly pool: ParticlePool;
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private networkSources: readonly unknown[] = [];
  private bounds: WorldBounds | null = null;
  private isActive = false;
  private frozenTimeMs: number | null = null;

  constructor(terrain: TerrainData, atlas: ParticleAtlas) {
    this.terrain = terrain;
    this.pool = new ParticlePool(atlas);
    this.pool.view.label = 'city-vehicles';
    this.pool.view.visible = false;
  }

  get view(): ParticlePool['view'] {
    return this.pool.view;
  }

  get vehicleCount(): number {
    return this.isActive ? this.fleet.vehicles.length : 0;
  }

  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    this.snapshot = snapshot;
    if (this.isActive && this.refreshNetwork()) this.restart();
  }

  /** 视野和显示状态变化；收起时不算车道也不推进。拖动时新露出的路由 `tick` 逐步补车。 */
  setView(bounds: WorldBounds, isActive: boolean): void {
    const wasActive = this.isActive;
    this.isActive = isActive;
    this.pool.view.visible = isActive;
    this.bounds = bounds;
    if (!isActive) return;
    const hasNewNetwork = this.refreshNetwork();
    if (!wasActive || hasNewNetwork || this.frozenTimeMs !== null) {
      this.restart();
      return;
    }
    this.fleet.setBounds(bounds);
    this.redraw();
  }

  /** 时钟定在某一时刻，截图时用；传 null 恢复走动。 */
  setFrozenTime(timeMs: number | null): void {
    this.frozenTimeMs = timeMs;
    if (this.isActive) this.restart();
  }

  tick(deltaMs: number): void {
    if (!this.isActive || this.frozenTimeMs !== null) return;
    this.fleet.step(Math.min(MAX_STEP_MS, deltaMs));
    this.redraw();
  }

  destroy(): void {
    this.pool.destroy();
  }

  /** 交通结果、道路、路口或线路换了新的一份时重建车道，返回有没有重建。 */
  private refreshNetwork(): boolean {
    const { snapshot } = this;
    if (!snapshot) {
      const hadNetwork = this.networkSources.length > 0;
      this.networkSources = [];
      this.fleet.setNetwork([], new Set());
      return hadNetwork;
    }
    const { intersections, transport } = snapshot;
    const { roads, transitLines } = transport.lists;
    const loads = transport.getTrafficLoads();
    const usage = transport.getTransitUsage();
    const sources = [roads, intersections, transitLines, loads, usage];
    if (sources.every((source, i) => source === this.networkSources[i])) return false;
    this.networkSources = sources;
    const { busPassengerCapacity } = BALANCE_CONFIG_V1.traffic.pcuConversion;
    const lanes = buildTrafficLanes(
      buildTrafficLinkPaths(this.terrain, roads, loads),
      listBusServices(transitLines, usage, busPassengerCapacity),
      this.terrain.header.mapSize,
    );
    const signals = intersections.filter(({ kind }) => kind === 'signal');
    this.fleet.setNetwork(lanes, new Set(signals.map(({ tileIndex }) => tileIndex)));
    return true;
  }

  /** 按当前视野补足车辆；时钟定住时从头开到那一刻。 */
  private restart(): void {
    if (this.bounds) this.fleet.setBounds(this.bounds);
    if (this.frozenTimeMs === null) this.fleet.refill();
    else this.fleet.runTo(this.frozenTimeMs);
    this.redraw();
  }

  private redraw(): void {
    this.pool.show(this.fleet.vehicles, (look, vehicle) => {
      const { x, y, angle, alpha } = this.fleet.poseOf(vehicle);
      look.shape = vehicle.kind;
      look.x = x;
      look.y = y;
      look.angle = angle;
      look.alpha = alpha;
      look.tint =
        vehicle.kind === 'bus'
          ? BUS_COLOR
          : (CAR_COLORS[vehicle.paint % CAR_COLORS.length] ?? CAR_COLORS[0]);
      look.scale = VEHICLE_SCALE;
    });
  }
}
