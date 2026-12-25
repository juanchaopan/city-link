/** 在同一组通行时间下反复找路：从一个节点或门口到全城，或者从一个门口到一批门口。 */

import { i32At } from './sim-helpers';
import type { TrafficCosts } from './traffic-costs';
import type { TrafficNetwork } from './traffic-network';
import type { TrafficDoor } from './traffic-places';
import { TrafficSearch } from './traffic-search';
import type { RoadRoute } from './traffic-search';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

const ROUTES_PER_STEP = 32;

/** 各门口所在路段的两头；两头都走到以后，到门口最快的走法就定了。 */
function listDoorEnds(
  { linkFrom, linkTo }: TrafficNetwork,
  doors: readonly TrafficDoor[],
): readonly number[] {
  const nodes = new Set<number>();
  for (const { link } of doors) {
    if (link < 0) continue;
    nodes.add(i32At(linkFrom, link));
    nodes.add(i32At(linkTo, link));
  }
  return [...nodes];
}

/** 找路的两个对象，反复使用；返回的结果在下一次找路之前有效。 */
export class TrafficRouter {
  readonly costs: TrafficCosts;
  private readonly nearby: TrafficSearch;
  private readonly citywide: TrafficSearch;

  constructor(costs: TrafficCosts) {
    this.costs = costs;
    this.nearby = new TrafficSearch(costs);
    this.citywide = new TrafficSearch(costs);
  }

  /** 从一个节点找到全城。 */
  *searchFromNode(node: number): TrafficSteps<TrafficSearch> {
    this.citywide.beginAtNode(node);
    while (!this.citywide.runBatch()) yield;
    return this.citywide;
  }

  /** 从一个路面格找到全城。 */
  *searchFromTile(tile: number): TrafficSteps<TrafficSearch> {
    this.citywide.beginAtTile(tile, null);
    while (!this.citywide.runBatch()) yield;
    return this.citywide;
  }

  /** 从一个节点找到离它不远的几个门口为止。 */
  searchNearNode(node: number, doors: readonly TrafficDoor[]): TrafficSearch {
    const ends = listDoorEnds(this.costs.network, doors);
    this.nearby.beginAtNode(node);
    while (!this.nearby.runBatchTowards(ends));
    return this.nearby;
  }

  /** 从一个门口到各个门口的路，走不通的是 undefined：去本区的先只在本区里找，其余在全城找。 */
  *findRoutes(
    home: TrafficDoor,
    targets: readonly TrafficDoor[],
  ): TrafficSteps<readonly (RoadRoute | undefined)[]> {
    const { nearby } = this;
    this.searchZone(
      home,
      targets.filter(({ zone }) => zone === home.zone),
    );
    const isNearby = ({ tile, zone }: TrafficDoor): boolean =>
      zone === home.zone && nearby.approach(tile) !== undefined;
    const remote = targets.filter((target) => !isNearby(target));
    const search = remote.length === 0 ? nearby : yield* this.searchTowards(home, remote);
    const routes: (RoadRoute | undefined)[] = [];
    const findRoute = (i: number): void => {
      const target = targets[i];
      if (target) routes.push((isNearby(target) ? nearby : search).routeTo(target.tile));
    };
    yield* forEachInSteps(targets.length, findRoute, ROUTES_PER_STEP);
    return routes;
  }

  /** 只走门口所在的大区，范围很小，一口气找完。 */
  private searchZone(home: TrafficDoor, targets: readonly TrafficDoor[]): void {
    const ends = listDoorEnds(this.costs.network, targets);
    this.nearby.beginAtTile(home.tile, home.zone);
    while (!this.nearby.runBatchTowards(ends));
  }

  /** 从一个门口往全城找，走到这些门口为止。 */
  private *searchTowards(
    home: TrafficDoor,
    targets: readonly TrafficDoor[],
  ): TrafficSteps<TrafficSearch> {
    const ends = listDoorEnds(this.costs.network, targets);
    this.citywide.beginAtTile(home.tile, null);
    while (!this.citywide.runBatchTowards(ends)) yield;
    return this.citywide;
  }
}
