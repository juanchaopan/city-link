/** 由道路几何和交通结果拼出车开的路网：每条路的两头接到路口、环岛或接头上。 */

import { ComputedMap } from './computed-map';
import { CrossingSite } from './crossing-site';
import { ConflictFinder } from './movement-conflicts';
import type { RoadPlan } from './road-approach';
import { reverseOf, type RoadLeg, type RoadNode } from './road-network';
import { chunkIndexOfTile } from './road-projection';
import { type RoadRunShape, traceRunsThrough } from './road-runs';
import { type CrossingPlace, FreeRun, type PlacedRun, RoadRun, runKeyOf } from './street-runs';
import { StreetTraffic } from './street-traffic';
import type { StreetNetwork, StreetRun } from './street-types';
import {
  type BusService,
  touchesBounds,
  type TrafficLane,
  type TrafficLinkPath,
} from './traffic-paths';

/** 算路网要用的全部内容。 */
export interface StreetNetworkSource {
  readonly plan: RoadPlan;
  readonly links: readonly TrafficLinkPath[];
  readonly services: readonly BusService[];
}

export const EMPTY_NETWORK: StreetNetwork = {
  runs: [],
  runsByKey: new Map(),
  crossings: new Map(),
  changedCrossingKeys: [],
  listUsedCrossings: () => [],
  listRunsIn: () => [],
  findRunAt: () => undefined,
};

function isSameLane(a: TrafficLane, b: TrafficLane | undefined): boolean {
  if (a.path.length !== b?.path.length) return false;
  return a.path.points.every(({ x, y }, i) => {
    const other = b.path.points[i];
    return x === other?.x && y === other.y;
  });
}

/** 路网的一版；之后再改动，这一版里的路和路口还是原来的。停车线放不下的路不在里面。 */
function publishNetwork(
  runs: ReadonlyMap<string, PlacedRun>,
  sites: ReadonlyMap<string, CrossingSite>,
): Omit<StreetNetwork, 'changedCrossingKeys' | 'findRunAt'> {
  const all = [...runs.values()];
  const findRun = (key: string): StreetRun | undefined => {
    const run = runs.get(key);
    return run?.isDrivable ? run : undefined;
  };
  return {
    get runs() {
      return all.filter(({ isDrivable }) => isDrivable);
    },
    runsByKey: new ComputedMap(findRun, () => runs.keys()),
    crossings: new ComputedMap(
      (key: string) => sites.get(key)?.crossing ?? undefined,
      () => sites.keys(),
    ),
    listUsedCrossings: () => [...sites.values()].flatMap(({ usedCrossing }) => usedCrossing ?? []),
    listRunsIn: (bounds) =>
      all.filter((run) => touchesBounds(bounds, run.bounds) && run.isDrivable),
  };
}

/** 路网里哪里变了。 */
interface StreetChange {
  /** 里面的路可能变了的分块。 */
  readonly chunks: ReadonlySet<number>;
  /** 开始接或不再接高速、匝道的格子。 */
  readonly ports: ReadonlySet<number>;
  /** 最新的高速和匝道。 */
  readonly freeLanes: ReadonlyMap<string, TrafficLane>;
}

/** 正在改的路网：拿掉变了的路，补上新的，再重接它们两头的路口。 */
class StreetAssembly {
  private readonly traffic: StreetTraffic;
  private readonly runs = new Map<string, PlacedRun>();
  private readonly sites = new Map<CrossingPlace, CrossingSite>();
  private readonly changedSites = new Set<CrossingSite>();
  private readonly finder = new ConflictFinder();

  constructor(traffic: StreetTraffic) {
    this.traffic = traffic;
  }

  /** 拿掉经过变了的地方的路，和走线变了的高速和匝道；返回拿掉的路经过的点。 */
  dropChanged(plan: RoadPlan, { chunks, ports, freeLanes }: StreetChange): number[] {
    const isChanged = (tile: number): boolean =>
      chunks.has(chunkIndexOfTile(tile)) || ports.has(tile);
    const isStale = (run: PlacedRun): boolean => {
      if (run instanceof RoadRun) return run.passesAny(({ tile }) => isChanged(tile));
      const isMoved = isChanged(run.start.tile) || isChanged(run.finish.tile);
      return isMoved || !(run instanceof FreeRun && isSameLane(run.lane, freeLanes.get(run.key)));
    };
    const stale = [...this.runs.values()].filter(isStale);
    for (const run of stale) this.drop(plan, run);
    return stale.flatMap(({ nodeKeys }) => nodeKeys);
  }

  addRoads(plan: RoadPlan, portTiles: ReadonlySet<number>, nodes: Iterable<RoadNode>): void {
    const isEmpty = this.runs.size === 0;
    for (const shape of traceRunsThrough(plan, portTiles, nodes)) {
      if (!isEmpty) this.dropStartsOn(plan, shape);
      this.add(plan, new RoadRun(plan, shape, this.traffic));
    }
  }

  addFreeLanes(plan: RoadPlan, freeLanes: Iterable<TrafficLane>): void {
    for (const lane of freeLanes) {
      if (!this.runs.has(lane.key)) this.add(plan, new FreeRun(plan, lane, this.traffic));
    }
  }

  /** 一处都没变时返回 null。 */
  publish({ network: { nodes } }: RoadPlan): StreetNetwork | null {
    if (this.changedSites.size === 0) return null;
    const changedCrossingKeys = new Set(Array.from(this.changedSites, ({ key }) => key));
    for (const site of this.changedSites) if (site.isEmpty) this.sites.delete(site.place);
    this.changedSites.clear();
    const sites = new Map(Array.from(this.sites.values(), (site) => [site.key, site]));
    return Object.assign(publishNetwork(new Map(this.runs), sites), {
      changedCrossingKeys,
      findRunAt: (from: number, to: number): StreetRun | undefined => {
        const leg = nodes.get(from)?.legs.find((other) => other.to.key === to);
        const run = leg && this.findRunOver(leg);
        return run?.isDrivable ? run : undefined;
      },
    });
  }

  /** 接头没了，原来在那里分开的两条路并成一条，后面的一条要拿掉。 */
  private dropStartsOn(plan: RoadPlan, { legs }: RoadRunShape): void {
    for (const leg of legs) {
      const run = this.runs.get(runKeyOf(leg));
      if (run) this.drop(plan, run);
    }
  }

  /** 顺着 `leg` 往回走，走到路的起点就知道是哪条路。 */
  private findRunOver(leg: RoadLeg): PlacedRun | undefined {
    let at: RoadLeg | undefined = leg;
    while (at) {
      const run = this.runs.get(runKeyOf(at));
      if (run) return run;
      const { from }: RoadLeg = at;
      const before: RoadLeg | undefined = from.legs.find((other) => other !== at);
      at = before && from.legs.length === 2 ? reverseOf(before) : undefined;
      if (at === leg) return undefined;
    }
    return undefined;
  }

  private add(plan: RoadPlan, run: PlacedRun): void {
    this.runs.set(run.key, run);
    this.openSite(plan, run.start.place).outbound.set(run, run.start);
    const endSite = this.openSite(plan, run.finish.place);
    endSite.inbound.set(run, run.finish);
    run.endSite = endSite;
  }

  private drop(plan: RoadPlan, run: PlacedRun): void {
    this.runs.delete(run.key);
    this.openSite(plan, run.start.place).outbound.delete(run);
    this.openSite(plan, run.finish.place).inbound.delete(run);
  }

  /** 要改一处接着的路时，第一次先换上新的一个，发布过的路网里的那个不动。 */
  private openSite(plan: RoadPlan, place: CrossingPlace): CrossingSite {
    const existing = this.sites.get(place);
    if (existing && this.changedSites.has(existing)) return existing;
    const site = new CrossingSite(place, { plan, finder: this.finder }, existing);
    for (const run of site.inbound.keys()) run.endSite = site;
    this.sites.set(place, site);
    this.changedSites.add(site);
    return site;
  }
}

/** 哪些分块里的路在 `revision` 以后可能变过。 */
function listChunksSince({ chunkRevisions }: RoadPlan, revision: number): Set<number> {
  return new Set(chunkRevisions.flatMap((at, chunk) => (at > revision ? [chunk] : [])));
}

/** 两个集合里只有一边有的。 */
function listDifferent<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): Set<T> {
  return new Set([...a, ...b].filter((item) => a.has(item) !== b.has(item)));
}

/**
 * 路网的形状只随道路变，而且只重建变了的那一片；交通结果重新发布时只换每条路的负荷。
 *
 * 一个实例只跟着同一座城的道路几何走。
 */
export class StreetNetworkBuilder {
  private readonly traffic = new StreetTraffic();
  private readonly assembly = new StreetAssembly(this.traffic);
  private revision = 0;
  private portTiles: ReadonlySet<number> = new Set();
  private network = EMPTY_NETWORK;

  /** 返回最新的路网；形状没变时还是原来那个对象。 */
  update({ plan, links, services }: StreetNetworkSource): StreetNetwork {
    this.traffic.update(plan, links, services);
    const { freeLanes: lanes } = this.traffic;
    const freeLanes = new Map(lanes.map((lane) => [lane.key, lane]));
    const portTiles = new Set(lanes.flatMap(({ startTile, endTile }) => [startTile, endTile]));
    const ports = listDifferent(portTiles, this.portTiles);
    const chunks = listChunksSince(plan, this.revision);

    const droppedKeys = this.assembly.dropChanged(plan, { chunks, ports, freeLanes });
    const { nodes, nodesByChunk } = plan.network;
    const changedNodes = [
      ...[...chunks].flatMap((chunk) => nodesByChunk[chunk] ?? []),
      ...[...ports, ...droppedKeys].flatMap((key) => nodes.get(key) ?? []),
    ];
    this.assembly.addRoads(plan, portTiles, changedNodes);
    this.assembly.addFreeLanes(plan, freeLanes.values());
    this.revision = plan.revision;
    this.portTiles = portTiles;
    this.network = this.assembly.publish(plan) ?? this.network;
    return this.network;
  }
}
