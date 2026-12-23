/**
 * 每个大区的门口和代表节点之间走哪些路段，以及跨区的车在哪些路段上来回走、要抵消多少。
 *
 * 跨区的一批车分三段放上路：门口到代表节点、代表节点之间、代表节点到门口。相邻两段常常先沿一段路
 * 开过去，马上又沿同一段路开回来；这样的来回对路网没有意义，两个方向各减去同样多的车次。
 *
 * 出行表只记大区之间的车次，不记每个门口的车各去哪个大区，所以按“各门口的车去各大区的比例都相同”估计
 * 来回走的有多少。门口全在代表节点同一侧时准确；每次抵消都是一进一出，不影响各节点进出相等。
 */

import { floorDiv } from './fixed-math';
import { i32At } from './sim-helpers';
import type { DayContext, ZoneDoor } from './traffic-day-context';
import type { TrafficRouter } from './traffic-router';
import type { TrafficSearch } from './traffic-search';
import type { TrafficSteps } from './traffic-steps';

/** 从代表节点开往各门口的方向上，一段路后面的门口和就在这段路上的门口，每天的车次。 */
export interface ArcAccess {
  beyondOutbound: number;
  beyondInbound: number;
  onOutbound: number;
  onInbound: number;
}

const NO_ACCESS: Readonly<ArcAccess> = {
  beyondOutbound: 0,
  beyondInbound: 0,
  onOutbound: 0,
  onInbound: 0,
};

/** 一个大区的门口和代表节点之间的车次。 */
export class ZoneAccess {
  readonly arcs = new Map<number, ArcAccess>();
  outbound = 0;
  inbound = 0;

  /** 查一段路；没有门口要经过它时各项都是 0。 */
  at(arcCode: number): Readonly<ArcAccess> {
    return this.arcs.get(arcCode) ?? NO_ACCESS;
  }

  addDoor({ outbound, inbound }: ZoneDoor): void {
    this.outbound += outbound;
    this.inbound += inbound;
  }

  open(arcCode: number): ArcAccess {
    let arc = this.arcs.get(arcCode);
    if (!arc) {
      arc = { ...NO_ACCESS };
      this.arcs.set(arcCode, arc);
    }
    return arc;
  }
}

/** 一批车次里属于其中一部分的有多少，向下取整。 */
export function takeShare(trips: number, part: number, total: number): number {
  return part === 0 ? 0 : floorDiv(trips * part, total);
}

/** 从起点沿最短路的树往外开的车次：先记在终点的节点上，再从最远的节点往回并。 */
export class TreeTrips {
  private readonly search: TrafficSearch;
  private readonly trips: Float64Array;

  constructor(search: TrafficSearch) {
    this.search = search;
    this.trips = new Float64Array(search.time.length);
  }

  add(node: number, trips: number): void {
    this.trips[node] = (this.trips[node] ?? 0) + trips;
  }

  /** 从远到近依次给出有车经过的每一段；最先走到的节点是起点，不用再往回。 */
  forEachArc(visit: (arcCode: number, trips: number) => void): void {
    const { settled, settledCount, parentNode, parentArcCode } = this.search;
    for (let i = settledCount - 1; i > 0; i--) {
      const node = i32At(settled, i);
      const trips = this.trips[node] ?? 0;
      if (trips === 0) continue;
      visit(i32At(parentArcCode, node), trips);
      this.add(i32At(parentNode, node), trips);
    }
  }
}

function buildZoneAccess(
  router: TrafficRouter,
  center: number,
  zoneDoors: readonly ZoneDoor[],
): ZoneAccess {
  const access = new ZoneAccess();
  if (center < 0) return access;
  const doors = zoneDoors.map(({ door }) => door);
  const search = router.searchNearNode(center, doors);
  const outbound = new TreeTrips(search);
  const inbound = new TreeTrips(search);
  for (const zoneDoor of zoneDoors) {
    const approach = search.approach(zoneDoor.door.tile);
    if (!approach) continue;
    access.addDoor(zoneDoor);
    outbound.add(approach.viaNode, zoneDoor.outbound);
    inbound.add(approach.viaNode, zoneDoor.inbound);
    if (approach.arcCode < 0) continue;
    const arc = access.open(approach.arcCode);
    arc.onOutbound += zoneDoor.outbound;
    arc.onInbound += zoneDoor.inbound;
  }
  outbound.forEachArc((arcCode, trips) => {
    access.open(arcCode).beyondOutbound = trips;
  });
  inbound.forEachArc((arcCode, trips) => {
    access.open(arcCode).beyondInbound = trips;
  });
  return access;
}

/** 逐个大区算门口和代表节点之间的路，下标是大区编号。 */
export function* prepareZoneAccess(
  { centers, doorsByZone }: DayContext,
  router: TrafficRouter,
): TrafficSteps<readonly ZoneAccess[]> {
  const zones: ZoneAccess[] = [];
  for (const [zone, zoneDoors] of doorsByZone.entries()) {
    zones.push(buildZoneAccess(router, i32At(centers.node, zone), zoneDoors));
    if (zoneDoors.length > 0) yield;
  }
  return zones;
}
