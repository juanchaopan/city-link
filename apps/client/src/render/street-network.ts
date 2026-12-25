/** 由道路几何和交通结果拼出车开的路网：每条路的两头接到路口、环岛或接头上。 */

import { MAP_SIZE } from './map-camera';
import { ConflictFinder } from './movement-conflicts';
import type { RoadPlan } from './road-approach';
import { listNodeKeysOfChunk, type RoadJunction, type RoadNode } from './road-network';
import { chunkIndexOfTile } from './road-projection';
import { traceRunsThrough } from './road-runs';
import { listSignalLegs } from './signal-cycle';
import { JointCrossing, RingCrossing, SignalCrossing } from './street-crossing';
import { type PlacedRun, placeFreeRun, placeRoadRun, type RunPort } from './street-runs';
import { StreetTraffic } from './street-traffic';
import type { StreetCrossing, StreetNetwork, StreetRun } from './street-types';
import type { BusService, TrafficLane, TrafficLinkPath } from './traffic-paths';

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
  findRunAt: () => undefined,
};

/** 比全部点的编号都大，两个编号拼成一个数。 */
const STEP_BASE = 2 ** 20;

/** 路口按路口归，其余首尾相接的地方按格归。 */
type CrossingPlace = RoadJunction | number;

/** 一处路口或接头，和在这里进出的路。 */
interface CrossingDraft {
  readonly key: string;
  readonly place: CrossingPlace;
  readonly inbound: Map<StreetRun, RunPort>;
  readonly outbound: Map<StreetRun, RunPort>;
}

/** 摆在地图上的一条路，和它接着的两处。 */
interface BuiltRun extends PlacedRun {
  readonly startDraft: CrossingDraft;
  readonly endDraft: CrossingDraft;
  /** 高速和匝道的车道，普通路没有。 */
  readonly lane: TrafficLane | null;
}

const stepKey = (from: number, to: number): number => from * STEP_BASE + to;

/** 路依次走过的每一步。 */
const listSteps = ({ nodeKeys }: StreetRun): number[] =>
  nodeKeys.slice(1).map((to, i) => stepKey(nodeKeys[i] ?? to, to));

const placeAt = ({ node, tile }: RunPort): CrossingPlace => node?.junction ?? tile;

function keyOfPlace(place: CrossingPlace): string {
  if (typeof place === 'number') return `joint-${String(place)}`;
  return `junction-${String(place.nodes[0]?.key ?? place.tileIndex)}`;
}

const compareKeys = ([a]: [StreetRun, RunPort], [b]: [StreetRun, RunPort]): number =>
  a.key < b.key ? -1 : 1;

/** 进出的路按名字排，路网一处处改出来和从头建出来就完全一样。 */
const sortRuns = (runs: ReadonlyMap<StreetRun, RunPort>): Map<StreetRun, RunPort> =>
  new Map([...runs].sort(compareKeys));

function signatureOf(control: string, { inbound, outbound }: CrossingDraft): string {
  const keysOf = (runs: ReadonlyMap<StreetRun, unknown>): string =>
    [...runs.keys()].map(({ key, lanes }) => `${key}x${String(lanes.length)}`).join(',');
  return `${control}|${keysOf(inbound)}|${keysOf(outbound)}`;
}

/** 断头的地方只有同一段路来回，没有别的路可去，不设接头。 */
function leadsOn({ inbound, outbound }: CrossingDraft): boolean {
  return [...inbound.keys()].some((from) =>
    [...outbound.keys()].some(({ key }) => key !== from.reverseKey),
  );
}

function createCrossing(
  plan: RoadPlan,
  { key, place, ...ports }: CrossingDraft,
  finder: ConflictFinder,
): StreetCrossing | null {
  const inbound = sortRuns(ports.inbound);
  const outbound = sortRuns(ports.outbound);
  const draft: CrossingDraft = { key, place, inbound, outbound };
  const runs = { inbound, outbound, finder };
  if (typeof place === 'number') {
    return leadsOn(draft) ? new JointCrossing(key, signatureOf('open', draft), runs) : null;
  }
  const [center] = place.nodes;
  if (!center) return null;
  if (place.kind === 'roundabout') {
    return new RingCrossing(key, signatureOf('ring', draft), { ...runs, center });
  }
  const legs = listSignalLegs(plan, place);
  const { network } = plan;
  return new SignalCrossing(key, signatureOf('signal', draft), { ...runs, network, legs });
}

function isSameLane(a: TrafficLane, b: TrafficLane | undefined): boolean {
  if (a.path.length !== b?.path.length) return false;
  return a.path.points.every(({ x, y }, i) => {
    const other = b.path.points[i];
    return x === other?.x && y === other.y;
  });
}

/** 正在改的路网：拿掉变了的路，补上新的，再重接它们两头的路口。 */
class StreetAssembly {
  private readonly traffic: StreetTraffic;
  private readonly built = new Map<string, BuiltRun>();
  private readonly ownerOfStep = new Map<number, BuiltRun>();
  private readonly drafts = new Map<string, CrossingDraft>();
  private readonly crossings = new Map<string, StreetCrossing>();
  private readonly changedDrafts = new Set<string>();
  private readonly finder = new ConflictFinder();

  constructor(traffic: StreetTraffic) {
    this.traffic = traffic;
  }

  /** 拿掉经过 `isChanged` 的点的路，和两头或走线变了的高速和匝道；返回拿掉的路经过的点。 */
  dropChanged(
    isChanged: (nodeKey: number) => boolean,
    freeLanes: ReadonlyMap<string, TrafficLane>,
  ): number[] {
    const stale = [...this.built.values()].filter(({ run, start, end, lane }) => {
      if (!lane) return run.nodeKeys.some(isChanged);
      const isMoved = isChanged(start.tile) || isChanged(end.tile);
      return isMoved || !isSameLane(lane, freeLanes.get(run.key));
    });
    for (const built of stale) this.drop(built);
    return stale.flatMap(({ run }) => run.nodeKeys);
  }

  addRoads(plan: RoadPlan, portTiles: ReadonlySet<number>, nodes: readonly RoadNode[]): void {
    for (const shape of traceRunsThrough(plan, portTiles, nodes)) {
      const placed = placeRoadRun(shape, this.traffic);
      // 接头没了，原来分开的两条路并成一条
      for (const step of listSteps(placed.run)) {
        const owner = this.ownerOfStep.get(step);
        if (owner) this.drop(owner);
      }
      this.add(placed, null);
    }
  }

  addFreeLanes(plan: RoadPlan, freeLanes: Iterable<TrafficLane>): void {
    for (const lane of freeLanes) {
      if (!this.built.has(lane.key)) this.add(placeFreeRun(plan, lane, this.traffic), lane);
    }
  }

  /** 重接变了的路口；一处都没变时返回 null。 */
  publish(plan: RoadPlan): StreetNetwork | null {
    if (this.changedDrafts.size === 0) return null;
    for (const key of this.changedDrafts) this.reconnect(plan, key);
    this.changedDrafts.clear();
    const runs = [...this.built.values()].map(({ run }) => run);
    return {
      runs,
      runsByKey: new Map(runs.map((run) => [run.key, run])),
      crossings: new Map(this.crossings),
      findRunAt: (from, to) => this.ownerOfStep.get(stepKey(from, to))?.run,
    };
  }

  private add(placed: PlacedRun, lane: TrafficLane | null): void {
    const { run, start, end } = placed;
    const startDraft = this.draftAt(start);
    const endDraft = this.draftAt(end);
    const built: BuiltRun = { ...placed, lane, startDraft, endDraft };
    this.built.set(run.key, built);
    for (const step of listSteps(run)) this.ownerOfStep.set(step, built);
    startDraft.outbound.set(run, start);
    endDraft.inbound.set(run, end);
  }

  private drop({ run, startDraft, endDraft }: BuiltRun): void {
    this.built.delete(run.key);
    for (const step of listSteps(run)) this.ownerOfStep.delete(step);
    startDraft.outbound.delete(run);
    endDraft.inbound.delete(run);
    for (const draft of [startDraft, endDraft]) {
      this.changedDrafts.add(draft.key);
      if (draft.inbound.size + draft.outbound.size === 0) this.drafts.delete(draft.key);
    }
  }

  private draftAt(port: RunPort): CrossingDraft {
    const place = placeAt(port);
    const key = keyOfPlace(place);
    this.changedDrafts.add(key);
    const known = this.drafts.get(key);
    if (known) return known;
    const draft: CrossingDraft = { key, place, inbound: new Map(), outbound: new Map() };
    this.drafts.set(key, draft);
    return draft;
  }

  private reconnect(plan: RoadPlan, key: string): void {
    const draft = this.drafts.get(key);
    const crossing = draft ? createCrossing(plan, draft, this.finder) : null;
    if (crossing) this.crossings.set(key, crossing);
    else this.crossings.delete(key);
    for (const run of draft?.inbound.keys() ?? []) {
      const built = this.built.get(run.key);
      if (built) built.run.end = crossing;
    }
  }
}

/** 哪些分块里的路在 `revision` 以后重算过。 */
function listChunksSince({ chunkRevisions }: RoadPlan, revision: number): Set<number> {
  return new Set(chunkRevisions.flatMap((at, chunk) => (at > revision ? [chunk] : [])));
}

/** 两个集合里只有一边有的。 */
function listDifferent<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): Set<T> {
  return new Set([...a, ...b].filter((item) => a.has(item) !== b.has(item)));
}

/** 格角上的点归它左上方的格。 */
const chunkOfNodeKey = (key: number): number => chunkIndexOfTile(key % (MAP_SIZE * MAP_SIZE));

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
    const { freeLanes } = this.traffic;
    const lanesByKey = new Map(freeLanes.map((lane) => [lane.key, lane]));
    const portTiles = new Set(freeLanes.flatMap(({ startTile, endTile }) => [startTile, endTile]));
    const changedPorts = listDifferent(portTiles, this.portTiles);
    const chunks = listChunksSince(plan, this.revision);

    const droppedKeys = this.assembly.dropChanged(
      (key) => chunks.has(chunkOfNodeKey(key)) || changedPorts.has(key),
      lanesByKey,
    );
    const changedKeys = [...[...chunks].flatMap(listNodeKeysOfChunk), ...changedPorts];
    const nodes = [...new Set([...changedKeys, ...droppedKeys])].flatMap(
      (key) => plan.network.nodes.get(key) ?? [],
    );
    this.assembly.addRoads(plan, portTiles, nodes);
    this.assembly.addFreeLanes(plan, lanesByKey.values());
    this.revision = plan.revision;
    this.portTiles = portTiles;
    this.network = this.assembly.publish(plan) ?? this.network;
    return this.network;
  }
}
