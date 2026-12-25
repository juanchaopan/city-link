/** 把路上的车画到地图上：放大到街道时才画，拉远到预画图时收起。 */

import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { WorldBounds } from './map-camera';
import { BODY_UNITS, type ParticleAtlas } from './particle-atlas';
import { ParticlePool } from './particle-pool';
import type { RoadPlan } from './road-approach';
import { EMPTY_NETWORK, StreetNetworkBuilder } from './street-network';
import { buildTrafficLinkPaths, listBusServices } from './traffic-paths';
import { vehicleWidthAt } from './vehicle-body';
import { VehicleFleet } from './vehicle-fleet';
import { VEHICLE_LENGTH } from './vehicle-spec';

/** 小车的几种车身颜色。 */
const CAR_COLORS = [0xffffff, 0xd9dde2, 0xd2553f, 0x3a7fc1, 0xf2c94c, 0x5b6670] as const;
const BUS_COLOR = 0xf0a030;
/** 一帧最多推进多久；切回前台时不会一下子跳很远。 */
const MAX_STEP_MS = 100;

/** 城里的状况，和由它算出的普通路几何。 */
interface VehicleScene {
  readonly snapshot: ReadonlyRoadRenderSnapshot;
  readonly plan: RoadPlan;
}

/** 路上的车；道路和交通结果换了新的一份时才更新路网。 */
export class VehicleLayer {
  private readonly terrain: TerrainData;
  private readonly fleet = new VehicleFleet();
  private readonly pool: ParticlePool;
  private readonly networkBuilder = new StreetNetworkBuilder();
  private scene: VehicleScene | null = null;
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

  /** 红绿灯和车共用的时钟，收起来时也照常走。 */
  get timeMs(): number {
    return this.frozenTimeMs ?? this.fleet.timeMs;
  }

  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null, plan: RoadPlan): void {
    this.scene = snapshot && { snapshot, plan };
    if (this.isActive && this.refreshNetwork()) this.settle();
  }

  /** 视野和显示状态变化；收起时不算路网也不开车。拖动时新露出的路由 `tick` 逐步补车。 */
  setView(bounds: WorldBounds, isActive: boolean): void {
    const wasActive = this.isActive;
    this.isActive = isActive;
    this.pool.view.visible = isActive;
    this.bounds = bounds;
    if (!isActive) return;
    this.refreshNetwork();
    if (wasActive) this.settle();
    else this.restart();
  }

  /** 时钟定在某一时刻，截图时用；传 null 恢复走动。 */
  setFrozenTime(timeMs: number | null): void {
    this.frozenTimeMs = timeMs;
    if (this.isActive) this.restart();
  }

  tick(deltaMs: number): void {
    if (this.frozenTimeMs !== null) return;
    const stepMs = Math.min(MAX_STEP_MS, deltaMs);
    if (!this.isActive) {
      this.fleet.skip(stepMs);
      return;
    }
    this.fleet.step(stepMs);
    this.redraw();
  }

  destroy(): void {
    this.pool.destroy();
  }

  /** 交通结果、道路或线路换了新的一份时更新路网，返回有没有更新。 */
  private refreshNetwork(): boolean {
    if (!this.scene) {
      const hadNetwork = this.networkSources.length > 0;
      this.networkSources = [];
      this.fleet.setNetwork(EMPTY_NETWORK);
      return hadNetwork;
    }
    const {
      plan,
      snapshot: { transport },
    } = this.scene;
    const { roads, transitLines } = transport.lists;
    const loads = transport.getTrafficLoads();
    const usage = transport.getTransitUsage();
    const sources = [plan, transitLines, loads, usage];
    if (sources.every((source, i) => source === this.networkSources[i])) return false;
    this.networkSources = sources;
    const { busPassengerCapacity } = BALANCE_CONFIG_V1.traffic.pcuConversion;
    const network = this.networkBuilder.update({
      plan,
      links: buildTrafficLinkPaths(this.terrain, roads, loads.links),
      services: listBusServices(transitLines, usage, busPassengerCapacity),
    });
    this.fleet.setNetwork(network);
    return true;
  }

  /** 路网或视野变化后接着开；一辆车都没有时重新铺满，时钟定住时从头开到那一刻。 */
  private settle(): void {
    if (this.frozenTimeMs !== null || this.fleet.vehicles.length === 0) {
      this.restart();
      return;
    }
    if (this.bounds) this.fleet.setBounds(this.bounds);
    this.redraw();
  }

  private restart(): void {
    if (this.bounds) this.fleet.setBounds(this.bounds);
    if (this.frozenTimeMs === null) this.fleet.refill();
    else this.fleet.runTo(this.frozenTimeMs);
    this.redraw();
  }

  private redraw(): void {
    this.pool.show(this.fleet.listSprites(), (look, { kind, paint, x, y, angle, alpha }) => {
      look.shape = kind;
      look.x = x;
      look.y = y;
      look.angle = angle;
      look.alpha = alpha;
      look.tint =
        kind === 'bus' ? BUS_COLOR : (CAR_COLORS[paint % CAR_COLORS.length] ?? CAR_COLORS[0]);
      look.scaleX = VEHICLE_LENGTH[kind] / BODY_UNITS[kind].length;
      look.scaleY = vehicleWidthAt(angle) / BODY_UNITS[kind].width;
    });
  }
}
