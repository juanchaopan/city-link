/** 把路段的负荷换成地图上一条条有方向的车道；车流箭头和路上的车都沿着它走。 */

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
  tilesToWorldPath,
} from './path-geometry';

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
  /** 开到终点时最后一步的走向。 */
  readonly endDx: number;
  readonly endDy: number;
  readonly path: MeasuredPath;
  /** 这个方向的负荷（PCU/天）。 */
  readonly load: number;
  /** 这个方向分到的容量。 */
  readonly capacity: number;
  /** 每天开过的公交车次。 */
  readonly busTrips: number;
}

/** 每条在运营的公交线：走过的格子和每天的车次。 */
export interface BusService {
  readonly tiles: ReadonlySet<number>;
  readonly dailyTrips: number;
}

/** 按路段算出折线和三色分档。 */
export function buildTrafficLinkPaths(
  terrain: TerrainData,
  roads: readonly TransportRoad[],
  { links }: TrafficLoadView,
): TrafficLinkPath[] {
  const liftOf = createRoadLiftLookup(roads);
  return links.map(({ tiles, forward, backward, capacity }) => {
    const lift = resolveLinkLift(tiles, liftOf);
    return {
      tiles,
      points: tilesToWorldPath(terrain, tiles, () => lift),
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

function countBusTrips(tiles: Uint16Array, services: readonly BusService[]): number {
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
  traffic: Pick<TrafficLane, 'load' | 'capacity' | 'busTrips'>,
  mapSize: number,
): TrafficLane {
  const startTile = tiles[0] ?? 0;
  const endTile = tiles[tiles.length - 1] ?? 0;
  const beforeEnd = tiles[tiles.length - 2] ?? endTile;
  return {
    key: laneKeyOf(tiles),
    reverseKey: laneKeyOf([...tiles].reverse()),
    startTile,
    endTile,
    endDx: (endTile % mapSize) - (beforeEnd % mapSize),
    endDy: Math.floor(endTile / mapSize) - Math.floor(beforeEnd / mapSize),
    path: measurePath(offsetPath(points, LANE_OFFSET)),
    ...traffic,
  };
}

/** 有车开的方向各出一条车道。 */
export function buildTrafficLanes(
  links: readonly TrafficLinkPath[],
  services: readonly BusService[],
  mapSize: number,
): TrafficLane[] {
  return links.flatMap(({ tiles, points, forward, backward, capacity }) => {
    if (tiles.length < 2) return [];
    // 来回各开一趟，两个方向的车次相同
    const shared = { capacity: capacity / 2, busTrips: countBusTrips(tiles, services) };
    const list = Array.from(tiles);
    return [
      ...(forward > 0 ? [createLane(list, points, { ...shared, load: forward }, mapSize)] : []),
      ...(backward > 0
        ? [
            createLane(
              [...list].reverse(),
              [...points].reverse(),
              { ...shared, load: backward },
              mapSize,
            ),
          ]
        : []),
    ];
  });
}

/** 一点在不在范围里。 */
export function isInBounds(bounds: WorldBounds, { x, y }: WorldPoint): boolean {
  return x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY;
}

/** 折线的外框和范围有没有重叠；拖动地图时每帧对全部车道各算一次，所以不建临时数组。 */
export function touchesBounds(bounds: WorldBounds, points: readonly WorldPoint[]): boolean {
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
  return maxX >= bounds.minX && minX <= bounds.maxX && maxY >= bounds.minY && minY <= bounds.maxY;
}
