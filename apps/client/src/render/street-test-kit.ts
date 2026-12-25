/** 测试红绿灯和车用的路网：在草图城里给每条路派上车流，再核对车有没有碰上。 */

import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { MAP_SIZE, type WorldBounds } from './map-camera';
import {
  createFlatTerrain,
  planSnapshot,
  type Point,
  ROAD_SHAPES,
  type RoadShape,
  sketch,
  snapshotRoads,
} from './road-test-kit';
import { StreetNetworkBuilder } from './street-network';
import type { StreetLane, StreetNetwork, StreetRun, StreetVehicle } from './street-types';
import { buildTrafficLinkPaths, type BusService, type TrafficLinkPath } from './traffic-paths';
import { bodiesOverlap, type VehicleBody, vehicleWidthAt } from './vehicle-body';
import { VehicleFleet } from './vehicle-fleet';
import { poseOfVehicle } from './vehicle-motion';
import { STOP_LINE_GAP, VEHICLE_LENGTH } from './vehicle-spec';

export const EVERYWHERE: WorldBounds = { minX: -9e3, maxX: 9e3, minY: -9e3, maxY: 9e3 };
export const STEP_MS = 50;
export const CENTER: Point = [40, 40];
/** 每个方向的容量；默认派满。 */
const LANE_CAPACITY = 1_000;
/** 两辆车的中心左右隔开这么远，怎么摆都碰不上。 */
const FAR_APART = 12;

/** 每条路上都开的公交车，车次多到各种路口都有公交车经过。 */
export const BUSY_BUSES: readonly BusService[] = [
  {
    tiles: new Set(Array.from({ length: MAP_SIZE * MAP_SIZE }, (_, tile) => tile)),
    dailyTrips: 600,
  },
];

/** 每条路两个方向都有 `load` 这么多车。 */
export function listLoadedLinks(
  { roads, transport }: ReadonlyRoadRenderSnapshot,
  load: number,
): TrafficLinkPath[] {
  const links = transport.getTrafficLoads().links.map((link) => ({
    ...link,
    forward: load,
    backward: load,
    capacity: LANE_CAPACITY * 2,
  }));
  return buildTrafficLinkPaths(createFlatTerrain(), roads, links);
}

export interface StreetTraffic {
  readonly load?: number;
  readonly services?: readonly BusService[];
  /** 普通路以外的路段，比如匝道。 */
  readonly extraLinks?: readonly TrafficLinkPath[];
}

export function buildStreets(
  snapshot: ReadonlyRoadRenderSnapshot,
  { load = LANE_CAPACITY, services = [], extraLinks = [] }: StreetTraffic = {},
): StreetNetwork {
  return new StreetNetworkBuilder().update({
    plan: planSnapshot(snapshot),
    links: [...listLoadedLinks(snapshot, load), ...extraLinks],
    services,
  });
}

export function shapeOf(name: string): RoadShape {
  const shape = ROAD_SHAPES.find((candidate) => candidate.name === name);
  if (!shape) throw new Error(`没有叫${name}的路口形状`);
  return shape;
}

export function snapshotShape({ roads, isRoundabout }: RoadShape): ReadonlyRoadRenderSnapshot {
  return snapshotRoads(roads, CENTER, isRoundabout ? [[0, 0]] : []);
}

/** 横竖各几条路织成的一片街区，每隔 `gap` 格一个路口；每第三条是四车道。 */
export function snapshotGrid(
  count: number,
  gap: number,
  roundabouts: readonly Point[] = [],
): ReadonlyRoadRenderSnapshot {
  const end = (count - 1) * gap;
  const roads = Array.from({ length: count }, (_, i) => {
    const grade = i % 3 === 1 ? 'four_lane' : 'two_lane';
    return [
      sketch(grade, [0, i * gap], [end, i * gap]),
      sketch(grade, [i * gap, 0], [i * gap, end]),
    ];
  }).flat();
  return snapshotRoads(roads, CENTER, roundabouts);
}

/** 铺满车的车队，看得见全部的路。 */
export function createFleet(network: StreetNetwork): VehicleFleet {
  const fleet = new VehicleFleet();
  fleet.setNetwork(network);
  fleet.setBounds(EVERYWHERE);
  fleet.refill();
  return fleet;
}

/** 停在停车线后面的一辆小车，马上要开去 `next`。 */
export function parkAtLine(lane: StreetLane, next: StreetRun | null): StreetVehicle {
  const halfLength = VEHICLE_LENGTH.car / 2;
  const vehicle: StreetVehicle = {
    kind: 'car',
    paint: 0,
    halfLength,
    phase: 'road',
    lane,
    at: lane.path.length - STOP_LINE_GAP[lane.slot] - halfLength,
    speed: 0,
    movement: null,
    isCommitted: true,
    nextRun: next,
    runAfter: null,
    waitedMs: 0,
    blockedMs: 0,
    ageMs: 0,
    vanishMs: null,
  };
  lane.vehicles.push(vehicle);
  return vehicle;
}

function bodyOf(vehicle: StreetVehicle): VehicleBody {
  const pose = poseOfVehicle(vehicle);
  return { pose, length: vehicle.halfLength * 2, width: vehicleWidthAt(pose.angle) };
}

/** 车在哪里，写成看得懂的一行。 */
function describePlace({ phase, at, lane, movement }: StreetVehicle): string {
  const place = movement ? `${movement.from.run.key}>${movement.to.run.key}` : lane.run.key;
  return `${phase} ${place} ${lane.slot} @${at.toFixed(1)}`;
}

/** 碰上的车，一对一行；没有时为空。 */
export function describeOverlaps(vehicles: readonly StreetVehicle[]): string[] {
  const placed = vehicles
    .map((vehicle) => ({ vehicle, body: bodyOf(vehicle) }))
    .sort((a, b) => a.body.pose.x - b.body.pose.x);
  const problems: string[] = [];
  placed.forEach((a, i) => {
    for (const b of placed.slice(i + 1)) {
      if (b.body.pose.x - a.body.pose.x > FAR_APART) return;
      if (!bodiesOverlap(a.body, b.body)) continue;
      problems.push(`${describePlace(a.vehicle)} 碰上 ${describePlace(b.vehicle)}`);
    }
  });
  return problems;
}

/** 一步一步往前开，每一步之后调用 `check`。 */
export function drive(
  fleet: VehicleFleet,
  durationMs: number,
  check: (timeMs: number) => void,
): void {
  for (let elapsed = 0; elapsed < durationMs; elapsed += STEP_MS) {
    fleet.step(STEP_MS);
    check(fleet.timeMs);
  }
}
