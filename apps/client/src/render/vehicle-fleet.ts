/** 路上的车：按视野里的负荷分配数量，沿车道开、过路口、绕环岛，开出视野就回收。 */

import { commitWaiting, findLaneHead, requestGrant, revokeOnRed } from './crossing-control';
import type { WorldBounds } from './map-camera';
import { EMPTY_NETWORK } from './street-network';
import type { StreetNetwork, StreetRun, StreetVehicle } from './street-types';
import type { TrackPose } from './track-path';
import { expandBounds, isInBounds, touchesBounds } from './traffic-paths';
import { holdChangedCrossings, migrateVehicles } from './vehicle-migration';
import { detachVehicle, moveVehicle, poseOfVehicle } from './vehicle-motion';
import { avoidBlockedExit, pickNextRun, type Random, refreshRoute } from './vehicle-routes';
import { countVehiclesForRuns, spawnVehicle } from './vehicle-spawning';
import type { VehicleKind } from './vehicle-spec';

/** 车开出视野多远才回收，免得贴着边忽隐忽现。 */
const RECYCLE_MARGIN = 32;
/** 出现和消失各用多久。 */
const FADE_IN_MS = 400;
const FADE_OUT_MS = 300;
/** 每一步最多试着补几辆，重新铺满时除外。 */
const SPAWN_TRIES_PER_STEP = 6;
/** 重新铺满时每个空位试几次。 */
const REFILL_TRIES = 4;
/** 每一小步最长多久。 */
const MAX_STEP_MS = 50;
/** 画指定时刻的画面时，从多久以前开始开，足够车流排好队。 */
const WARM_UP_MS = 28_000;
/** 出口放不下，等这么久就换一条路走。 */
const REROUTE_MS = 3_000;
/** 在停车线后面怎么都走不了，等这么久就淡出，把位置让出来。 */
const STUCK_MS = 90_000;
/** 离路头不到这么远、又没有路可走时淡出。 */
const DEAD_END_REACH = 4;
/** 比这慢就算停着。 */
const STANDING_SPEED = 1;
const RANDOM_SEED = 20_331;

/** 一辆车画成什么样、画在哪里。 */
export interface VehicleSprite extends TrackPose {
  readonly kind: VehicleKind;
  readonly paint: number;
  readonly alpha: number;
}

/** 脚下的路已经变了的车，停在原地淡出，不再占路。 */
interface FadingVehicle {
  readonly vehicle: StreetVehicle;
  readonly pose: TrackPose;
  leftMs: number;
}

/** 固定种子的随机数，同样的时钟总得到同样的画面。 */
function createSeededRandom(seed: number): Random {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** 车队；只算位置，不碰画面。 */
export class VehicleFleet {
  private random = createSeededRandom(RANDOM_SEED);
  private readonly moving: StreetVehicle[] = [];
  private fading: FadingVehicle[] = [];
  private network = EMPTY_NETWORK;
  private bounds: WorldBounds | null = null;
  private visibleRuns: readonly StreetRun[] = [];
  private targetCount = 0;
  private clockMs = 0;

  /** 正在路上开的车。 */
  get vehicles(): readonly StreetVehicle[] {
    return this.moving;
  }

  /** 红绿灯和车共用的时钟。 */
  get timeMs(): number {
    return this.clockMs;
  }

  /** 换上新的路网；脚下的路没变的车接着开，其余的淡出。负荷变化时重新算车数。 */
  setNetwork(network: StreetNetwork): void {
    if (network !== this.network) this.migrate(network);
    this.refreshVisibleRuns();
  }

  /** 视野变化：开出视野的车回收，车数按视野里的负荷重算。 */
  setBounds(bounds: WorldBounds): void {
    this.bounds = bounds;
    this.refreshVisibleRuns();
    this.recycle();
  }

  /** 往后推进一段时间。 */
  step(deltaMs: number): void {
    for (let rest = deltaMs; rest > 0; rest -= MAX_STEP_MS) {
      this.advance(Math.min(rest, MAX_STEP_MS));
    }
  }

  /** 车收起来的时候只走时钟，红绿灯照常变。 */
  skip(deltaMs: number): void {
    this.clockMs += deltaMs;
  }

  /** 清空后从头开到指定时刻；同样的路网、视野和时刻总是同一幅画面。 */
  runTo(timeMs: number): void {
    this.random = createSeededRandom(RANDOM_SEED);
    this.clockMs = timeMs - WARM_UP_MS;
    this.refill();
    this.step(WARM_UP_MS);
  }

  /** 清空后一次铺到该有的数量，刚进入视野时用。 */
  refill(): void {
    this.keep(() => false);
    this.fading = [];
    for (const crossing of this.network.crossings.values()) {
      crossing.opensAtMs = Number.NEGATIVE_INFINITY;
    }
    this.spawn(this.targetCount * REFILL_TRIES);
    for (const vehicle of this.moving) vehicle.ageMs = FADE_IN_MS;
  }

  /** 要画的全部车，包括正在淡出的。 */
  listSprites(): VehicleSprite[] {
    return [
      ...this.moving.map((vehicle) => {
        const { kind, paint, ageMs, vanishMs } = vehicle;
        const fadeOut = (vanishMs ?? FADE_OUT_MS) / FADE_OUT_MS;
        const alpha = Math.max(0, Math.min(1, ageMs / FADE_IN_MS, fadeOut));
        return { kind, paint, ...poseOfVehicle(vehicle), alpha };
      }),
      ...this.fading.map(({ vehicle: { kind, paint }, pose, leftMs }) => {
        return { kind, paint, ...pose, alpha: Math.max(0, leftMs / FADE_OUT_MS) };
      }),
    ];
  }

  private advance(deltaMs: number): void {
    this.clockMs += deltaMs;
    for (const fading of this.fading) fading.leftMs -= deltaMs;
    this.fading = this.fading.filter(({ leftMs }) => leftMs > 0);
    this.controlCrossings(deltaMs);
    for (const vehicle of this.moving) {
      vehicle.ageMs += deltaMs;
      if (vehicle.vanishMs !== null) vehicle.vanishMs -= deltaMs;
      if (moveVehicle(vehicle, deltaMs)) this.planAhead(vehicle);
    }
    this.retire(deltaMs);
    this.recycle();
    this.spawn(SPAWN_TRIES_PER_STEP);
  }

  private controlCrossings(deltaMs: number): void {
    for (const vehicle of this.moving) {
      revokeOnRed(vehicle, this.clockMs);
      commitWaiting(vehicle, this.clockMs);
      if (vehicle.phase !== 'road' || findLaneHead(vehicle.lane) !== vehicle) continue;
      requestGrant(vehicle, this.clockMs, deltaMs);
      if (vehicle.blockedMs < REROUTE_MS) continue;
      vehicle.blockedMs = 0;
      avoidBlockedExit(vehicle, this.random);
    }
  }

  /** 离开一个路口后，提前选好下下个路口。 */
  private planAhead(vehicle: StreetVehicle): void {
    vehicle.nextRun = vehicle.runAfter;
    vehicle.runAfter = pickNextRun(vehicle.nextRun, vehicle.halfLength, this.random);
  }

  /** 没有路可走、一直走不了，或者比该有的多出来的车淡出。 */
  private retire(deltaMs: number): void {
    const staying = this.moving.filter(({ vanishMs }) => vanishMs === null);
    let surplus = staying.length - this.targetCount;
    for (const vehicle of staying) {
      if (vehicle.phase !== 'road') continue;
      const { lane, at, halfLength, nextRun, speed } = vehicle;
      const isWaiting = speed < STANDING_SPEED && lane.vehicles[0] === vehicle;
      vehicle.waitedMs = isWaiting ? vehicle.waitedMs + deltaMs : 0;
      const isAtEnd = nextRun === null && lane.path.length - at - halfLength < DEAD_END_REACH;
      if (surplus <= 0 && !isAtEnd && vehicle.waitedMs < STUCK_MS) continue;
      surplus -= 1;
      vehicle.vanishMs = FADE_OUT_MS;
    }
  }

  private migrate(network: StreetNetwork): void {
    const lost = migrateVehicles(this.moving, network);
    const untilMs = this.clockMs + FADE_OUT_MS;
    holdChangedCrossings(this.network, network, { lost, untilMs });
    this.network = network;
    const gone = new Set(lost.map(({ vehicle }) => vehicle));
    const kept = this.moving.filter((vehicle) => !gone.has(vehicle));
    this.moving.length = 0;
    this.moving.push(...kept);
    for (const { vehicle, pose } of lost) {
      this.fading.push({ vehicle, pose, leftMs: vehicle.vanishMs ?? FADE_OUT_MS });
    }
    for (const vehicle of kept) refreshRoute(vehicle, network.runsByKey, this.random);
  }

  /** 负荷读到时才算，所以先看在不在视野里。 */
  private refreshVisibleRuns(): void {
    const { bounds } = this;
    this.visibleRuns = bounds
      ? this.network.runs.filter((run) => touchesBounds(bounds, run.bounds) && run.traffic.load > 0)
      : [];
    this.targetCount = countVehiclesForRuns(this.visibleRuns);
  }

  private keep(shouldKeep: (vehicle: StreetVehicle) => boolean): void {
    const kept: StreetVehicle[] = [];
    for (const vehicle of this.moving) {
      if (shouldKeep(vehicle)) kept.push(vehicle);
      else detachVehicle(vehicle);
    }
    if (kept.length === this.moving.length) return;
    this.moving.length = 0;
    this.moving.push(...kept);
  }

  /** 收掉淡出完的和开出视野的车。 */
  private recycle(): void {
    const { bounds } = this;
    if (!bounds) return;
    const area = expandBounds(bounds, RECYCLE_MARGIN);
    this.keep((vehicle) => {
      const isShown = vehicle.vanishMs === null || vehicle.vanishMs > 0;
      return isShown && isInBounds(area, poseOfVehicle(vehicle));
    });
  }

  private spawn(maxTries: number): void {
    const { bounds } = this;
    if (!bounds) return;
    const wanted = this.targetCount - this.fading.length;
    for (let i = 0; i < maxTries && this.moving.length < wanted; i += 1) {
      const vehicle = spawnVehicle(this.visibleRuns, bounds, this.random);
      if (vehicle) this.moving.push(vehicle);
    }
  }
}
