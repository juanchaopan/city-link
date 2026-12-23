/** 路上的车：按视野里的负荷分配数量，沿车道开、等红灯、转到下一条车道，开出视野就回收。 */

import type { WorldBounds } from './map-camera';
import { samplePath } from './path-geometry';
import { isInBounds, touchesBounds, type TrafficLane } from './traffic-paths';

/** 全城同时最多画多少辆。 */
export const MAX_VEHICLES = 100;
/** 红绿灯一个周期多长；前一半放横向，后一半放纵向，各自最后留一段全红。 */
export const SIGNAL_CYCLE_MS = 8_000;
const SIGNAL_GREEN_MS = 3_400;

/** 装满的车道上平均隔多远一辆（世界像素）。 */
const FULL_LANE_SPACING = 40;
/** 前后两辆至少隔多远。 */
const MIN_GAP = 15;
/** 停车线离路口中心多远。 */
const STOP_LINE_DISTANCE = 13;
/** 车开出视野多远才回收，免得贴着边忽隐忽现。 */
const RECYCLE_MARGIN = 32;
/** 刚出现的车用多久变清楚。 */
const FADE_IN_MS = 400;
/** 每一步最多试着补几辆，重新铺满时除外。 */
const SPAWN_TRIES_PER_STEP = 6;
/** 重新铺满时每个空位试几次。 */
const REFILL_TRIES = 4;
/** 固定时钟下每一步多长。 */
const FIXED_STEP_MS = 50;
const RANDOM_SEED = 20_331;

/** 车的种类。 */
export type VehicleKind = 'car' | 'bus';

/** 每秒开多远（世界像素）。 */
const SPEED_PER_SECOND: Readonly<Record<VehicleKind, number>> = { car: 34, bus: 26 };

/** 路上的一辆车。 */
export interface Vehicle {
  readonly kind: VehicleKind;
  /** 车身颜色的随机编号。 */
  readonly paint: number;
  readonly lane: TrafficLane;
  /** 离车道起点多远。 */
  readonly distance: number;
  /** 出现了多久。 */
  readonly ageMs: number;
}

type MovingVehicle = { -readonly [K in keyof Vehicle]: Vehicle[K] };

/** 一辆车画在哪里。 */
export interface VehiclePose {
  readonly x: number;
  readonly y: number;
  readonly angle: number;
  readonly alpha: number;
}

/** 固定种子的随机数，同样的时钟总得到同样的画面。 */
function createSeededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** 这个方向现在是不是绿灯。 */
export function isGreenLight(lane: Pick<TrafficLane, 'endDx' | 'endDy'>, timeMs: number): boolean {
  const isHorizontal = Math.abs(lane.endDx) >= Math.abs(lane.endDy);
  const phase = (timeMs + (isHorizontal ? 0 : SIGNAL_CYCLE_MS / 2)) % SIGNAL_CYCLE_MS;
  return phase < SIGNAL_GREEN_MS;
}

/** 视野里该有多少辆车：每条车道按长度和负荷占容量的比例算，合计不超过上限。 */
export function countVehiclesForLanes(lanes: readonly TrafficLane[]): number {
  const wanted = lanes.reduce((sum, { path, load, capacity }) => {
    const fullness = capacity > 0 ? Math.min(1, load / capacity) : 1;
    return sum + (path.length / FULL_LANE_SPACING) * fullness;
  }, 0);
  return Math.min(MAX_VEHICLES, Math.ceil(wanted));
}

function expand(bounds: WorldBounds, margin: number): WorldBounds {
  return {
    minX: bounds.minX - margin,
    maxX: bounds.maxX + margin,
    minY: bounds.minY - margin,
    maxY: bounds.maxY + margin,
  };
}

/** 车队；只算位置，不碰画面。 */
export class VehicleFleet {
  private random = createSeededRandom(RANDOM_SEED);
  private readonly moving: MovingVehicle[] = [];
  private lanes: readonly TrafficLane[] = [];
  private lanesByKey: ReadonlyMap<string, TrafficLane> = new Map();
  private lanesByStart: ReadonlyMap<number, readonly TrafficLane[]> = new Map();
  private signalTiles: ReadonlySet<number> = new Set();
  private bounds: WorldBounds | null = null;
  private visibleLanes: readonly TrafficLane[] = [];
  private targetCount = 0;
  private timeMs = 0;

  get vehicles(): readonly Vehicle[] {
    return this.moving;
  }

  /** 换上新发布的车道；还在的车道上的车接着开，车道没了的车回收。 */
  setNetwork(lanes: readonly TrafficLane[], signalTiles: ReadonlySet<number>): void {
    this.lanes = lanes;
    this.signalTiles = signalTiles;
    this.lanesByKey = new Map(lanes.map((lane) => [lane.key, lane]));
    const byStart = new Map<number, TrafficLane[]>();
    for (const lane of lanes) {
      const list = byStart.get(lane.startTile);
      if (list) list.push(lane);
      else byStart.set(lane.startTile, [lane]);
    }
    this.lanesByStart = byStart;
    this.keep((vehicle) => {
      const lane = this.lanesByKey.get(vehicle.lane.key);
      if (lane) vehicle.lane = lane;
      return lane !== undefined;
    });
    this.refreshVisibleLanes();
  }

  /** 视野变化：开出视野的车回收，车数按视野里的负荷重算。 */
  setBounds(bounds: WorldBounds): void {
    this.bounds = bounds;
    this.refreshVisibleLanes();
    this.recycle();
  }

  /** 往后推进一段时间。 */
  step(deltaMs: number): void {
    this.timeMs += deltaMs;
    this.moveAll(deltaMs);
    this.recycle();
    this.spawn(SPAWN_TRIES_PER_STEP);
  }

  /** 清空后从头开到指定时刻；同样的路网、视野和时刻总是同一幅画面。 */
  runTo(timeMs: number): void {
    this.moving.length = 0;
    this.random = createSeededRandom(RANDOM_SEED);
    this.timeMs = 0;
    this.refill();
    while (this.timeMs < timeMs) this.step(Math.min(FIXED_STEP_MS, timeMs - this.timeMs));
  }

  /** 一次铺到该有的数量，刚进入视野时用。 */
  refill(): void {
    this.spawn(this.targetCount * REFILL_TRIES);
    for (const vehicle of this.moving) vehicle.ageMs = FADE_IN_MS;
  }

  /** 一辆车现在画在哪里。 */
  poseOf(vehicle: Vehicle): VehiclePose {
    const { x, y, angle } = samplePath(vehicle.lane.path, vehicle.distance);
    return { x, y, angle, alpha: Math.min(1, vehicle.ageMs / FADE_IN_MS) };
  }

  private refreshVisibleLanes(): void {
    const { bounds } = this;
    this.visibleLanes = bounds
      ? this.lanes.filter(({ path }) => touchesBounds(bounds, path.points))
      : [];
    this.targetCount = countVehiclesForLanes(this.visibleLanes);
  }

  private keep(shouldKeep: (vehicle: MovingVehicle) => boolean): void {
    const kept = this.moving.filter(shouldKeep);
    this.moving.length = 0;
    this.moving.push(...kept);
  }

  private recycle(): void {
    const { bounds } = this;
    if (!bounds) return;
    const area = expand(bounds, RECYCLE_MARGIN);
    this.keep((vehicle) => isInBounds(area, samplePath(vehicle.lane.path, vehicle.distance)));
    if (this.moving.length > this.targetCount) this.moving.length = this.targetCount;
  }

  private moveAll(deltaMs: number): void {
    const arrived = new Set<MovingVehicle>();
    for (const vehicle of this.moving) {
      vehicle.ageMs += deltaMs;
      const travel = (SPEED_PER_SECOND[vehicle.kind] * deltaMs) / 1_000;
      const next = Math.min(vehicle.distance + travel, this.furthestStop(vehicle));
      vehicle.distance = Math.max(vehicle.distance, next);
      if (vehicle.distance >= vehicle.lane.path.length && !this.enterNextLane(vehicle)) {
        arrived.add(vehicle);
      }
    }
    if (arrived.size > 0) this.keep((vehicle) => !arrived.has(vehicle));
  }

  /** 这一步最远能开到哪里：前车后面，或红灯的停车线。 */
  private furthestStop(vehicle: MovingVehicle): number {
    const { lane, distance } = vehicle;
    const stopLine = lane.path.length - STOP_LINE_DISTANCE;
    const mustWait =
      distance <= stopLine &&
      this.signalTiles.has(lane.endTile) &&
      !isGreenLight(lane, this.timeMs);
    return this.moving.reduce(
      (limit, other) =>
        other !== vehicle && other.lane === lane && other.distance > distance
          ? Math.min(limit, other.distance - MIN_GAP)
          : limit,
      mustWait ? stopLine : lane.path.length,
    );
  }

  /** 到头后转进下一条车道，不原路掉头；没有路可走时返回 false。 */
  private enterNextLane(vehicle: MovingVehicle): boolean {
    const { endTile, startTile, endDx, endDy } = vehicle.lane;
    const options = (this.lanesByStart.get(endTile) ?? []).filter(
      (lane) => lane.endTile !== startTile || lane.endDx !== -endDx || lane.endDy !== -endDy,
    );
    const next = this.pickLane(options, ({ load }) => load);
    if (!next || !this.hasRoom(next, 0)) return false;
    vehicle.lane = next;
    vehicle.distance = 0;
    return true;
  }

  private pickLane(
    lanes: readonly TrafficLane[],
    weightOf: (lane: TrafficLane) => number,
  ): TrafficLane | undefined {
    const total = lanes.reduce((sum, lane) => sum + weightOf(lane), 0);
    let rest = this.random() * total;
    return lanes.find((lane) => (rest -= weightOf(lane)) < 0);
  }

  private hasRoom(lane: TrafficLane, distance: number): boolean {
    return this.moving.every(
      (other) => other.lane !== lane || Math.abs(other.distance - distance) >= MIN_GAP,
    );
  }

  private spawn(maxTries: number): void {
    const { bounds } = this;
    if (!bounds) return;
    for (let i = 0; i < maxTries && this.moving.length < this.targetCount; i += 1) {
      const lane = this.pickLane(this.visibleLanes, ({ load, path }) => load * path.length);
      if (!lane) return;
      const distance = this.random() * lane.path.length;
      const isBus = this.random() * (lane.busTrips + lane.load) < lane.busTrips;
      const paint = Math.floor(this.random() * 0x1_0000);
      const isVisible = isInBounds(bounds, samplePath(lane.path, distance));
      if (!isVisible || !this.hasRoom(lane, distance)) continue;
      this.moving.push({ kind: isBus ? 'bus' : 'car', paint, lane, distance, ageMs: 0 });
    }
  }
}
