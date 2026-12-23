/** 跨区车流：每次做一个起点大区，从代表节点找一次全城最短路，把这一轮的车次沿路加上去。 */

import { i32At } from './sim-helpers';
import type { DayContext } from './traffic-day-context';
import { addArcLoad, shareOfRound } from './traffic-loads';
import { NOT_REACHED } from './traffic-search';
import type { TrafficSearch } from './traffic-search';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';
import type { LinkLoads, TrafficDayProgress } from './traffic-state';
import type { TrafficSteps, TrafficWorkspace } from './traffic-workspace';

/** 沿一次最短路的树累加从起点开出去和开回起点的车次，再一次放到路上。 */
class TreeFlow {
  private readonly search: TrafficSearch;
  private readonly loads: LinkLoads;
  private readonly away: Float64Array;
  private readonly back: Float64Array;

  constructor(search: TrafficSearch, loads: LinkLoads) {
    this.search = search;
    this.loads = loads;
    this.away = new Float64Array(search.time.length);
    this.back = new Float64Array(search.time.length);
  }

  addAtNode(node: number, away: number, back: number): void {
    this.away[node] = (this.away[node] ?? 0) + away;
    this.back[node] = (this.back[node] ?? 0) + back;
  }

  addAtDoor(tile: number, away: number, back: number): void {
    const approach = this.search.approach(tile);
    if (!approach) return;
    if (approach.arcCode >= 0) this.addOnArc(approach.arcCode, away, back);
    this.addAtNode(approach.viaNode, away, back);
  }

  /** 从最远的节点往回加，每个节点的车次并到上一个节点；最先走到的是起点，不用再往回。 */
  place(): void {
    const { settled, settledCount, parentNode, parentArcCode } = this.search;
    for (let i = settledCount - 1; i > 0; i--) {
      const node = i32At(settled, i);
      const away = this.away[node] ?? 0;
      const back = this.back[node] ?? 0;
      if (away + back === 0) continue;
      this.addOnArc(i32At(parentArcCode, node), away, back);
      this.addAtNode(i32At(parentNode, node), away, back);
    }
  }

  private addOnArc(arcCode: number, away: number, back: number): void {
    addArcLoad(this.loads, arcCode, away);
    addArcLoad(this.loads, arcCode ^ 1, back);
  }
}

function isReached({ time }: TrafficSearch, node: number): boolean {
  return node >= 0 && i32At(time, node) !== NOT_REACHED;
}

/** 放这一轮从这个大区开出去的车次，以及本区各门口和代表节点之间的车次。 */
function placeRound(
  day: TrafficDayProgress,
  context: DayContext,
  search: TrafficSearch,
  { zone, rounds }: { readonly zone: number; readonly rounds: number },
): void {
  const share = (total: number): number => shareOfRound(total, day.completedRounds, rounds);
  const flow = new TreeFlow(search, day.placed);
  for (let target = 0; target < TRAFFIC_ZONE_COUNT; target++) {
    const trips = share(context.tripsBetween(zone, target));
    if (trips === 0) continue;
    const node = i32At(context.centers.node, target);
    if (isReached(search, node)) {
      flow.addAtNode(node, trips, 0);
      day.routedTrips += trips;
    } else {
      day.unroutedTrips += trips;
    }
  }
  for (const { door, outbound, inbound } of context.doorsByZone[zone] ?? []) {
    flow.addAtDoor(door.tile, share(inbound), share(outbound));
  }
  flow.place();
}

/** 记下代表节点到各大区、到本区各门口的时间和格数，第二天算开车时间用。 */
function recordTimes(
  { doors, zoneTimes, zoneTiles }: TrafficDayProgress,
  { centers, doorsByZone }: DayContext,
  search: TrafficSearch,
  zone: number,
): void {
  // 从门口开过来，代表节点这个路口也要等一次
  const startDelay = i32At(search.costs.nodeDelay, i32At(centers.node, zone));
  centers.node.forEach((node, target) => {
    if (!isReached(search, node)) return;
    const pair = zone * TRAFFIC_ZONE_COUNT + target;
    zoneTimes[pair] = i32At(search.time, node) + startDelay;
    zoneTiles[pair] = i32At(search.tiles, node);
  });
  for (const { row, door } of doorsByZone[zone] ?? []) {
    const approach = search.approach(door.tile);
    if (!approach) continue;
    doors.accessTime[row] = approach.time;
    doors.accessTiles[row] = approach.tiles;
  }
}

/** 做一个大区，全部算完才写状态；这个大区没有事可做时返回 false。 */
export function* assignZone(
  workspace: TrafficWorkspace,
  zone: number,
  rounds: number,
): TrafficSteps<boolean> {
  const { day } = workspace;
  const isLastRound = day.completedRounds === rounds - 1;
  const search = yield* workspace.searchCity({
    locate: ({ centers, doorsByZone }) => {
      // 前几轮不用管没有车次的大区；最后一轮要给每个门口算开车时间
      const isNeeded =
        isLastRound || doorsByZone[zone]?.some((door) => door.outbound + door.inbound > 0);
      return isNeeded ? i32At(centers.node, zone) : -1;
    },
    begin: (target, node) => {
      target.beginAtNode(node);
    },
  });
  if (!search) return false;
  const context = workspace.getContext();
  placeRound(day, context, search, { zone, rounds });
  if (isLastRound) recordTimes(day, context, search, zone);
  return true;
}
