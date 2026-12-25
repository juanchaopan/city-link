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

export const NO_TRAFFIC: RunTraffic = { load: 0, capacity: 0, busTrips: 0 };
const DIRECTION_COUNT = DIRECTION_STEPS.length;

/** 从一格走一条腿到的格；中间隔着格角上的路口时，是对面的那一格。 */
function tileAcross({ to, direction }: RoadLeg): number {
  if (to.key === to.tile) return to.key;
  return to.legs.find((leg) => leg.direction === direction)?.to.key ?? to.key;
}

/** 从一格往一个方向走的一步。 */
const stepOf = (tile: number, direction: number): number => tile * DIRECTION_COUNT + direction;

/** 路段依次走过的每一步；有不是走到邻格的，返回 null。 */
function listSteps(tiles: Uint16Array): number[] | null {
  const steps: number[] = [];
  for (let i = 1; i < tiles.length; i += 1) {
    const from = tiles[i - 1] ?? 0;
    const direction = DIRECTION_STEPS.indexOf((tiles[i] ?? 0) - from);
    if (direction < 0) return null;
    steps.push(stepOf(from, direction));
  }
  return steps;
}

function reverseStep(step: number): number {
  const direction = step % DIRECTION_COUNT;
  const tile = (step - direction) / DIRECTION_COUNT + (DIRECTION_STEPS[direction] ?? 0);
  return stepOf(tile, (direction + DIRECTION_COUNT / 2) % DIRECTION_COUNT);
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
  update(
    { network: { nodes } }: RoadPlan,
    links: readonly TrafficLinkPath[],
    services: readonly BusService[],
  ): void {
    this.version += 1;
    this.links = links;
    this.services = services;
    this.linkOfStep.fill(0);
    const isRoadStep = (step: number): boolean => {
      if (this.linkOfStep[step] !== 0) return false;
      const direction = step % DIRECTION_COUNT;
      const legs = nodes.get((step - direction) / DIRECTION_COUNT)?.legs;
      return legs?.some((leg) => leg.direction === direction) ?? false;
    };
    const freeLinks = links.filter(({ tiles }, i) => {
      const steps = listSteps(tiles);
      if (!steps?.every(isRoadStep)) return true;
      for (const step of steps) {
        this.linkOfStep[step] = i + 1;
        this.linkOfStep[reverseStep(step)] = -(i + 1);
      }
      return false;
    });
    this.freeLanes = buildTrafficLanes(freeLinks);
    this.freeByKey = new Map(this.freeLanes.map((lane) => [lane.key, lane]));
  }

  measureFreeLane(key: string): RunTraffic {
    const { load, capacity } = this.freeByKey.get(key) ?? NO_TRAFFIC;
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
}
