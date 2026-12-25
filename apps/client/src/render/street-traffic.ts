/** 每条路上有多少车：交通结果按格记下，哪条路用到时才查。 */

import { MAP_SIZE } from './map-camera';
import type { RoadPlan } from './road-approach';
import { reverseOf, type RoadLeg, type RoadNode } from './road-network';
import { DIRECTION_STEPS } from './road-tile-codes';
import type { RunTraffic } from './street-types';
import {
  buildTrafficLanes,
  type BusService,
  countBusTrips,
  type TrafficLane,
  type TrafficLinkPath,
} from './traffic-paths';

const DIRECTION_COUNT = DIRECTION_STEPS.length;

/** 从一格走一条腿到的格；中间隔着格角上的路口时，是对面的那一格。 */
function tileAcross({ to, direction }: RoadLeg): number {
  if (to.key === to.tile) return to.key;
  return to.legs.find((leg) => leg.direction === direction)?.to.key ?? to.key;
}

/** 从一格往一个方向走的一步。 */
const stepOf = (tile: number, direction: number): number => tile * DIRECTION_COUNT + direction;

/** 路段走到第 `i` 格的那一步；不是从邻格走过来的，返回 -1。 */
function stepInto(tiles: Uint16Array, i: number): number {
  const from = tiles[i - 1] ?? 0;
  const direction = DIRECTION_STEPS.indexOf((tiles[i] ?? 0) - from);
  return direction < 0 ? -1 : stepOf(from, direction);
}

function reverseStep(step: number): number {
  const direction = step % DIRECTION_COUNT;
  const tile = (step - direction) / DIRECTION_COUNT + (DIRECTION_STEPS[direction] ?? 0);
  return stepOf(tile, (direction + DIRECTION_COUNT / 2) % DIRECTION_COUNT);
}

/** 这一步走的是不是普通路。 */
function isOnRoad({ network: { nodes } }: RoadPlan, step: number): boolean {
  const direction = step % DIRECTION_COUNT;
  const node = nodes.get((step - direction) / DIRECTION_COUNT);
  if (!node) return false;
  for (const leg of node.legs) if (leg.direction === direction) return true;
  return false;
}

/** 最新一份交通结果，分成普通路上的每一步，和高速、匝道的车道。 */
export class StreetTraffic {
  /** 每换一份交通结果加一；路按它判断手里的数是不是旧的。 */
  version = 0;
  /** 高速和匝道的车道。 */
  freeLanes: readonly TrafficLane[] = [];
  /** 普通路上的每一步在 `links` 里是第几段，从 1 开始；负数是走的反方向，0 是没有。 */
  private readonly linkOfStep = new Int32Array(MAP_SIZE * MAP_SIZE * DIRECTION_COUNT);
  private links: readonly TrafficLinkPath[] = [];
  private services: readonly BusService[] = [];
  private freeByKey: ReadonlyMap<string, TrafficLane> = new Map();

  /** 每一步都在普通路上的路段归普通路；同一步有两段时，后面的是上层的高架。 */
  update(plan: RoadPlan, links: readonly TrafficLinkPath[], services: readonly BusService[]): void {
    this.version += 1;
    this.links = links;
    this.services = services;
    this.linkOfStep.fill(0);
    const freeLinks = links.filter(({ tiles }, i) => {
      if (!this.isFreeOnRoad(plan, tiles)) return true;
      this.claimSteps(tiles, i + 1);
      return false;
    });
    this.freeLanes = buildTrafficLanes(freeLinks);
    this.freeByKey = new Map(this.freeLanes.map((lane) => [lane.key, lane]));
  }

  measureFreeLane(key: string): RunTraffic {
    const { load = 0, capacity = 0 } = this.freeByKey.get(key) ?? {};
    return { load, capacity, busTrips: 0 };
  }

  /** 一条普通路上的负荷取最忙的一步；还没通车时没有。 */
  measureRoad(legs: readonly RoadLeg[]): RunTraffic {
    let load = 0;
    let capacity = 0;
    for (const leg of legs) {
      const index = this.linkOfStep[stepOf(tileAcross(reverseOf(leg)), leg.direction)] ?? 0;
      const link = this.links[Math.abs(index) - 1];
      if (!link) continue;
      const flow = index > 0 ? link.forward : link.backward;
      if (flow <= load) continue;
      load = flow;
      capacity = link.capacity / 2;
    }
    const tiles = [legs[0]?.from, ...legs.map(({ to }) => to)]
      .filter((node): node is RoadNode => node !== undefined && node.key === node.tile)
      .map(({ tile }) => tile);
    return { load, capacity, busTrips: countBusTrips(tiles, this.services) };
  }

  /** 每一步都走在普通路上，而且还没有归给别的路段。 */
  private isFreeOnRoad(plan: RoadPlan, tiles: Uint16Array): boolean {
    for (let i = 1; i < tiles.length; i += 1) {
      const step = stepInto(tiles, i);
      if (step < 0 || this.linkOfStep[step] !== 0 || !isOnRoad(plan, step)) return false;
    }
    return true;
  }

  private claimSteps(tiles: Uint16Array, index: number): void {
    for (let i = 1; i < tiles.length; i += 1) {
      const step = stepInto(tiles, i);
      this.linkOfStep[step] = index;
      this.linkOfStep[reverseStep(step)] = -index;
    }
  }
}
