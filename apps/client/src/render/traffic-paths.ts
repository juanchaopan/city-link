/** 把路段的负荷换成地图上一条条有方向的车道；车流箭头，以及高速和匝道上的车都沿着它走。 */

import type { TrafficLoadView, TransitUsageView } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { classifyTrafficLoad, type TrafficLoadLevel } from '../game/traffic-load-levels';
import type { ReadonlyTransitLineItem, TransportRoad } from '../game/transport-view';
import type { WorldBounds, WorldPoint } from './map-camera';
import {
  createRoadLiftLookup,
  type MeasuredPath,
  measurePath,
  offsetPath,
  resolveLinkLift,
} from './path-geometry';
import { NO_RINGS, type RingCenters, tilesToRoadPath } from './ring-routing';

/** 车道离路中线多远；靠右行驶。 */
const LANE_OFFSET = 3;

/** 一段路，连同负荷分档。 */
export interface TrafficLinkPath {
  readonly tiles: Uint16Array;
  readonly points: readonly WorldPoint[];
  readonly level: TrafficLoadLevel;
  readonly forward: number;
  readonly backward: number;
  readonly capacity: number;
}

/** 一段路上一个方向的车道。 */
export interface TrafficLane {
  /** 起点格、下一格和终点格连成的名字，重新发布交通结果后还能对上同一条车道。 */
  readonly key: string;
  /** 同一段路反向车道的名字；反向没有车时，没有车道叫这个名字。 */
  readonly reverseKey: string;
  readonly startTile: number;
  readonly endTile: number;
  readonly path: MeasuredPath;
  /** 这个方向的负荷（PCU/天）。 */
  readonly load: number;
  /** 这个方向分到的容量。 */
  readonly capacity: number;
}

/** 每条在运营的公交线：走过的格子和每天的车次。 */
export interface BusService {
  readonly tiles: ReadonlySet<number>;
  readonly dailyTrips: number;
}

/**
 * 按路段算出折线和三色分档；给了环岛时，接着环岛的路段到环道为止。
 *
 * 折线读到时才算：普通路上的车不沿着它开，全城的路段大多用不上。
 */
export function buildTrafficLinkPaths(
  terrain: TerrainData,
  roads: readonly TransportRoad[],
  links: TrafficLoadView['links'],
  rings: RingCenters = NO_RINGS,
): TrafficLinkPath[] {
  let liftOf: ((tile: number) => number) | null = null;
  const tracePoints = (tiles: Uint16Array): readonly WorldPoint[] => {
    liftOf ??= createRoadLiftLookup(roads);
    const lift = resolveLinkLift(tiles, liftOf);
    return tilesToRoadPath(terrain, tiles, () => lift, rings);
  };
  return links.map(({ tiles, forward, backward, capacity }) => {
    let points: readonly WorldPoint[] | null = null;
    return {
      tiles,
      get points() {
        return (points ??= tracePoints(tiles));
      },
      level: classifyTrafficLoad(forward + backward, capacity),
      forward,
      backward,
      capacity,
    };
  });
}

/** 按客流算公交每天开多少趟：最挤一段的人除以一辆车坐多少人。 */
export function listBusServices(
  lines: readonly ReadonlyTransitLineItem[],
  usage: TransitUsageView,
  passengersPerBus: number,
): BusService[] {
  const linesById = new Map(lines.map((line) => [line.id, line]));
  return usage.lines.flatMap(({ lineId, peakSectionRiders }) => {
    const line = linesById.get(lineId);
    if (line?.mode !== 'bus' || peakSectionRiders <= 0) return [];
    const { path } = line.operating ?? line;
    return [{ tiles: new Set(path), dailyTrips: Math.ceil(peakSectionRiders / passengersPerBus) }];
  });
}

/** 一段路上每天开过的公交车次；整段都在线路上的才算。 */
export function countBusTrips(tiles: readonly number[], services: readonly BusService[]): number {
  return services
    .filter((service) => tiles.every((tile) => service.tiles.has(tile)))
    .reduce((sum, { dailyTrips }) => sum + dailyTrips, 0);
}

/** 沿着 `tiles` 开的车道叫什么。 */
function laneKeyOf(tiles: readonly number[]): string {
  return [tiles[0], tiles[1], tiles[tiles.length - 1]].join('-');
}

function createLane(
  tiles: readonly number[],
  points: readonly WorldPoint[],
  traffic: Pick<TrafficLane, 'load' | 'capacity'>,
): TrafficLane {
  return {
    key: laneKeyOf(tiles),
    reverseKey: laneKeyOf([...tiles].reverse()),
    startTile: tiles[0] ?? 0,
    endTile: tiles[tiles.length - 1] ?? 0,
    path: measurePath(offsetPath(points, LANE_OFFSET)),
    ...traffic,
  };
}

/** 有车开的方向各出一条车道。 */
export function buildTrafficLanes(links: readonly TrafficLinkPath[]): TrafficLane[] {
  return links.flatMap(({ tiles, points, forward, backward, capacity: total }) => {
    if (tiles.length < 2) return [];
    const capacity = total / 2;
    const list = Array.from(tiles);
    return [
      ...(forward > 0 ? [createLane(list, points, { load: forward, capacity })] : []),
      ...(backward > 0
        ? [createLane([...list].reverse(), [...points].reverse(), { load: backward, capacity })]
        : []),
    ];
  });
}

/** 一点在不在范围里。 */
export function isInBounds(bounds: WorldBounds, { x, y }: WorldPoint): boolean {
  return x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY;
}

/** 一串点的外框。 */
export function measureBounds(points: Iterable<WorldPoint>): WorldBounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return { minX, maxX, minY, maxY };
}

/** 两个范围有没有重叠。 */
export function touchesBounds(a: WorldBounds, b: WorldBounds): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

/** 范围往四面各放大一圈。 */
export function expandBounds(bounds: WorldBounds, margin: number): WorldBounds {
  return {
    minX: bounds.minX - margin,
    maxX: bounds.maxX + margin,
    minY: bounds.minY - margin,
    maxY: bounds.maxY + margin,
  };
}
