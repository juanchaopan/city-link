/** 跨区车流：每次做一个起点大区，从代表节点找一次全城最短路，把这一轮的车次沿路加上去。 */

import { i32At } from './sim-helpers';
import type { DayContext } from './traffic-day-context';
import { addArcTrips, shareOfRound } from './traffic-loads';
import { NOT_REACHED } from './traffic-search';
import type { TrafficSearch } from './traffic-search';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';
import type { TrafficDayProgress } from './traffic-state';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';
import type { TrafficFrame, TrafficWorkspace } from './traffic-workspace';
import { takeShare, TreeTrips } from './traffic-zone-access';
import type { ZoneAccess } from './traffic-zone-access';

/** 一步处理几个大区的门口车次。 */
const ACCESS_ZONES_PER_STEP = 8;
/** 一步处理开往几个大区的车次。 */
const TARGETS_PER_STEP = 32;

/** 这一轮要做的一个大区。 */
interface ZoneJob {
  readonly zone: number;
  readonly isLastRound: boolean;
  /** 一批车次里这一轮放多少。 */
  readonly share: (total: number) => number;
}

function isReached({ time }: TrafficSearch, node: number): boolean {
  return node >= 0 && i32At(time, node) !== NOT_REACHED;
}

/** 做一个大区时每段路要加减的车次，下标的含义同 `TrafficNetwork.arcCode`；全部算完才加到负荷上。 */
class ArcChanges {
  readonly trips: Float64Array;

  constructor(linkCount: number) {
    this.trips = new Float64Array(linkCount * 2);
  }

  add(arcCode: number, trips: number): void {
    this.trips[arcCode] = (this.trips[arcCode] ?? 0) + trips;
  }
}

/** 放这一轮各门口和代表节点之间的车次；全城各大区一起放，后面抵消来回时两段都已经在路上。 */
function placeAccess(
  changes: ArcChanges,
  zones: readonly ZoneAccess[],
  { share }: ZoneJob,
): TrafficSteps {
  const placeZone = (zone: number): void => {
    for (const [arcCode, leg] of zones[zone]?.arcs ?? []) {
      changes.add(arcCode, share(leg.beyondInbound + leg.onInbound));
      changes.add(arcCode ^ 1, share(leg.beyondOutbound + leg.onOutbound));
    }
  };
  return forEachInSteps(zones.length, placeZone, ACCESS_ZONES_PER_STEP);
}

/** 把从一个大区开出去的车次放到代表节点之间的路上，并抵消两头和门口那一段来回走的部分。 */
class TrunkPlacer {
  routedTrips = 0;
  unroutedTrips = 0;
  private readonly changes: ArcChanges;
  private readonly search: TrafficSearch;
  private readonly from: ZoneAccess;
  private readonly trunk: TreeTrips;
  /** 快到终点时来回走的车次，按路段记。 */
  private readonly turnedBack = new Map<number, number>();

  constructor(changes: ArcChanges, search: TrafficSearch, from: ZoneAccess) {
    this.changes = changes;
    this.search = search;
    this.from = from;
    this.trunk = new TreeTrips(search);
  }

  /** 加上开往一个大区的车次；`center` 是那个大区的代表节点。 */
  addTarget(center: number, trips: number, to: ZoneAccess): void {
    if (trips === 0) return;
    if (!isReached(this.search, center)) {
      this.unroutedTrips += trips;
      return;
    }
    this.routedTrips += trips;
    this.trunk.add(center, trips);
    this.cancelArrivals(center, trips, to);
  }

  place(): void {
    this.trunk.forEachArc((arcCode, trips) => {
      const passing = trips - (this.turnedBack.get(arcCode) ?? 0);
      const { beyondOutbound, onOutbound } = this.from.at(arcCode);
      const beyond = takeShare(passing, beyondOutbound, this.from.outbound);
      // 起点就在这段路上时直接朝目的地开，只去掉先开到代表节点的那一趟
      const on = takeShare(passing, onOutbound, this.from.outbound);
      this.changes.add(arcCode, passing - beyond);
      this.changes.add(arcCode ^ 1, -beyond - on);
    });
  }

  /** 从终点的代表节点往回看，哪几段路要再倒着开一次。 */
  private cancelArrivals(center: number, trips: number, to: ZoneAccess): void {
    const { parentArcCode, parentNode } = this.search;
    for (let node = center; ; node = i32At(parentNode, node)) {
      const arcCode = i32At(parentArcCode, node);
      if (arcCode < 0) return;
      const { beyondInbound, onInbound } = to.at(arcCode ^ 1);
      const beyond = takeShare(trips, beyondInbound, to.inbound);
      // 终点就在这段路上时开到就停：主干的一段留下，只去掉倒着开的；起点在更前面的车走不到这里
      const on = takeShare(trips, onInbound, to.inbound);
      const passing = on - takeShare(on, this.from.at(arcCode).beyondOutbound, this.from.outbound);
      this.changes.add(arcCode ^ 1, -beyond - passing);
      if (beyond === 0) return;
      this.turnedBack.set(arcCode, (this.turnedBack.get(arcCode) ?? 0) + beyond);
    }
  }
}

/** 一个大区算好、还没写进当天进度的结果。 */
interface ZoneResult {
  readonly context: DayContext;
  readonly changes: ArcChanges;
  /** 找到的路和从这个大区开出去的车次；没有车要开出去时为 null。 */
  readonly trunk: { readonly search: TrafficSearch; readonly placer: TrunkPlacer } | null;
}

/** 算一个大区；没有事可做时返回 null。 */
function* computeZone(
  workspace: TrafficWorkspace,
  frame: TrafficFrame,
  job: ZoneJob,
): TrafficSteps<ZoneResult | null> {
  const { context, router } = frame;
  const { zone, isLastRound, share } = job;
  const access = yield* workspace.prepareAccess(frame);
  const from = access[zone];
  const center = i32At(context.centers.node, zone);
  // 前几轮不用管没有车次的大区；最后一轮要给每个门口算开车时间
  const hasTrunk = center >= 0 && (isLastRound || (from?.outbound ?? 0) > 0);
  if (!hasTrunk && zone !== 0) return null;
  const changes = new ArcChanges(router.costs.network.linkCount);
  if (zone === 0) yield* placeAccess(changes, access, job);
  if (!hasTrunk || !from) return { context, changes, trunk: null };
  const search = yield* router.searchFromNode(center);
  const placer = new TrunkPlacer(changes, search, from);
  const addTarget = (target: number): void => {
    const to = access[target];
    if (!to) return;
    const trips = share(context.tripsBetween(zone, target));
    placer.addTarget(i32At(context.centers.node, target), trips, to);
  };
  yield* forEachInSteps(access.length, addTarget, TARGETS_PER_STEP);
  placer.place();
  yield;
  return { context, changes, trunk: { search, placer } };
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
  const share = (total: number): number => shareOfRound(total, day.completedRounds, rounds);
  const result = yield* workspace.compute((frame) =>
    computeZone(workspace, frame, { zone, isLastRound, share }),
  );
  if (result) addArcTrips(day.placed, result.changes.trips);
  if (result?.trunk) {
    const { search, placer } = result.trunk;
    day.routedTrips += placer.routedTrips;
    day.unroutedTrips += placer.unroutedTrips;
    if (isLastRound) recordTimes(day, result.context, search, zone);
  }
  day.completedZones = zone + 1;
  return result !== null;
}
