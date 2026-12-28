/** 出行的起点和终点：每栋楼、每座设施的门口在路网的哪里，以及两个门口之间按哪种办法找路。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import {
  findRectRoadContact,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  i32At,
  lookupBuildingDenseSlot,
  u16At,
  u32At,
  u8At,
} from './sim-helpers';
import type { BuildingDenseIndex } from './sim-helpers';
import { ROAD_LAYER_KIND, SIM_MAP_SIZE } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileXOf, tileYOf } from './terrain-view';
import {
  findTileLinkPosition,
  getTileComponent,
  getTrafficNetwork,
  trafficZoneOfTile,
} from './traffic-network';
import type { TrafficNetwork } from './traffic-network';
import { TRAFFIC_ZONE_COUNT, TRAFFIC_ZONES_PER_SIDE } from './traffic-state';
import { finishSteps, forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

const NO_TILE = -1;

/** 一个门口。 */
export interface TrafficDoor {
  /** 门口所在的路面格，没有连着路时为 -1。 */
  readonly tile: number;
  /** 门口所在的路段，没有连着路时为 -1。 */
  readonly link: number;
  readonly zone: number;
  /** 所在的连通片，没有连着路时为 -1。 */
  readonly component: number;
}

/** 全城楼的门口。 */
export interface TrafficPlaces {
  readonly network: TrafficNetwork;
  readonly index: BuildingDenseIndex;
  /** 和 `index.all` 对应。 */
  readonly doors: readonly TrafficDoor[];
}

/** 每个大区汇总跨区车流用的路网片和代表节点；没有时为 -1。 */
export interface ZoneCenters {
  readonly component: Int32Array;
  readonly node: Int32Array;
}

/**
 * 两个门口之间怎么找路：`direct` 从门口到门口，`cross` 按大区汇总，`none` 没有路可走。
 *
 * 门口不在大区代表节点那片路网上时，跨区的出行也从门口到门口找路。
 */
export type TripRelation = 'direct' | 'cross' | 'none';

/** 给一个路面格建门口；不是地面普通道路时算没有连着路。 */
export function makeDoor(network: TrafficNetwork, tile: number): TrafficDoor {
  const component = tile < 0 ? -1 : getTileComponent(network, tile);
  return component < 0
    ? { tile: NO_TILE, link: -1, zone: 0, component }
    : {
        tile,
        link: u32At(network.tileLink, tile) - 1,
        zone: trafficZoneOfTile(tile),
        component,
      };
}

/** 给外部车流起止格建门口；地面普通路未命中时允许回退到同格高速路段（供高速边界口出货与过境车流接入）。 */
export function makeExternalDoor(network: TrafficNetwork, tile: number): TrafficDoor {
  const pos = findTileLinkPosition(network, tile, true);
  if (!pos) return { tile: NO_TILE, link: -1, zone: 0, component: -1 };
  const component = i32At(network.graph.nodeComponent, i32At(network.linkFrom, pos.link));
  return component < 0
    ? { tile: NO_TILE, link: -1, zone: 0, component }
    : { tile, link: pos.link, zone: trafficZoneOfTile(tile), component };
}

/** 查楼的门口要用的几张表；楼和路都没变时可以一直用。 */
interface DoorTables {
  readonly network: TrafficNetwork;
  readonly index: BuildingDenseIndex;
  readonly lookup: ReturnType<typeof getCachedRoadTileGraphLookup>;
}

/** 取当前的表；要先取路网，它会把改动过的路整理好，另外两张表才对得上。 */
function getDoorTables(state: CitySimState, config: BalanceConfig): DoorTables {
  const network = getTrafficNetwork(state, config);
  return {
    network,
    index: getBuildingDenseIndex(state),
    lookup: getCachedRoadTileGraphLookup(state),
  };
}

/** `index` 里第 `slot` 栋楼的门口。 */
function locateDoor(
  state: CitySimState,
  { network, index, lookup }: DoorTables,
  slot: number,
): TrafficDoor {
  const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
  return makeDoor(network, contact?.roadTile ?? NO_TILE);
}

/**
 * 一栋楼的车从哪个路面格进出；楼不存在或没有连着路时返回 undefined。
 *
 * 只查这一栋，画面用到哪栋查哪栋，不用等全城的门口都算完。
 */
export function findBuildingDoorTile(
  state: CitySimState,
  buildingId: number,
  config: BalanceConfig,
): number | undefined {
  const tables = getDoorTables(state, config);
  const slot = lookupBuildingDenseSlot(tables.index, buildingId);
  if (slot < 0) return undefined;
  const { tile } = locateDoor(state, tables, slot);
  return tile === NO_TILE ? undefined : tile;
}

const PLACES_CACHE = new WeakMap<BuildingDenseIndex, TrafficPlaces>();

/** 逐步查出当前全城楼的门口；楼和路都没变时复用上次的结果。中途楼或路变了，要丢掉重来。 */
export function* prepareTrafficPlaces(
  state: CitySimState,
  config: BalanceConfig,
): TrafficSteps<TrafficPlaces> {
  const tables = getDoorTables(state, config);
  const { network, index } = tables;
  const cached = PLACES_CACHE.get(index);
  if (cached?.network === network) return cached;
  yield;
  const doors: TrafficDoor[] = [];
  yield* forEachInSteps(index.count, (slot) => {
    doors.push(locateDoor(state, tables, slot));
  });
  const places = { network, index, doors };
  PLACES_CACHE.set(index, places);
  return places;
}

/** 当前全城楼的门口，一次做完。 */
export function getTrafficPlaces(state: CitySimState, config: BalanceConfig): TrafficPlaces {
  return finishSteps(prepareTrafficPlaces(state, config));
}

/** 一座设施的门口。 */
export function getFacilityDoor(
  state: CitySimState,
  network: TrafficNetwork,
  facility: SyncFacilityObject,
): TrafficDoor {
  const contact = findRectRoadContact(getCachedRoadTileGraphLookup(state), facility);
  return makeDoor(network, contact?.roadTile ?? NO_TILE);
}

/** 没有代表节点的大区表：所有出行都从门口到门口找路。 */
export function createNoCenters(): ZoneCenters {
  return {
    component: new Int32Array(TRAFFIC_ZONE_COUNT).fill(-1),
    node: new Int32Array(TRAFFIC_ZONE_COUNT).fill(-1),
  };
}

/** 判断两个门口之间按哪种办法找路；在同一段路上时不用绕到代表节点。 */
export function relateDoors(
  from: TrafficDoor,
  to: TrafficDoor,
  centers: ZoneCenters,
): TripRelation {
  const { component } = from;
  if (component < 0 || component !== to.component) return 'none';
  if (from.zone === to.zone || from.link === to.link) return 'direct';
  const isAtCenters =
    i32At(centers.component, from.zone) === component &&
    i32At(centers.node, from.zone) >= 0 &&
    i32At(centers.component, to.zone) === component &&
    i32At(centers.node, to.zone) >= 0;
  return isAtCenters ? 'cross' : 'direct';
}

/** 在一片路网里找离大区中心最近的地面节点，距离相同取编号小的。 */
function findCenterNode({ graph }: TrafficNetwork, zone: number, component: number): number {
  const zoneSize = SIM_MAP_SIZE / TRAFFIC_ZONES_PER_SIDE;
  const zoneX = zone % TRAFFIC_ZONES_PER_SIDE;
  const zoneY = Math.trunc(zone / TRAFFIC_ZONES_PER_SIDE);
  // 大区边长是偶数，中心落在格子的角上，坐标都乘二再比
  const centerX = zoneX * zoneSize * 2 + zoneSize - 1;
  const centerY = zoneY * zoneSize * 2 + zoneSize - 1;
  let best = -1;
  let bestDistance = Infinity;
  for (let node = 0; node < graph.nodeCount; node++) {
    if (i32At(graph.nodeComponent, node) !== component) continue;
    if (u8At(graph.nodeLayer, node) !== ROAD_LAYER_KIND.GROUND_NORMAL) continue;
    const tile = u16At(graph.nodeTile, node);
    const dx = tileXOf(tile) * 2 - centerX;
    const dy = tileYOf(tile) * 2 - centerY;
    const distance = dx * dx + dy * dy;
    if (distance >= bestDistance) continue;
    best = node;
    bestDistance = distance;
  }
  return best;
}

/** 按门口的车次给每个大区选代表：先选车次最多的那片路网，再选离中心最近的节点。 */
export class ZoneCenterPicker {
  private readonly tripsByComponent = Array.from(
    { length: TRAFFIC_ZONE_COUNT },
    () => new Map<number, number>(),
  );

  /** 记上一个门口的车次；没有车次的门口也要记，它的时间同样用得上。 */
  add({ zone, component }: TrafficDoor, trips: number): void {
    if (component < 0) return;
    const byComponent = this.tripsByComponent[zone];
    byComponent?.set(component, (byComponent.get(component) ?? 0) + trips);
  }

  /** 每选好一个大区停一次。 */
  *pick(network: TrafficNetwork): TrafficSteps<ZoneCenters> {
    const centers = createNoCenters();
    for (const [zone, byComponent] of this.tripsByComponent.entries()) {
      const [busiest] = [...byComponent].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      if (!busiest) continue;
      const centerNode = findCenterNode(network, zone, busiest[0]);
      if (centerNode >= 0) {
        centers.component[zone] = busiest[0];
        centers.node[zone] = centerNode;
      }
      yield;
    }
    return centers;
  }
}
