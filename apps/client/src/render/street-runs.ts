/** 车开的每一条路：普通路按几何拆开，高速和匝道沿交通结果的路段走。 */

import type { WorldBounds, WorldPoint } from './map-camera';
import type { RoadPlan } from './road-approach';
import { reverseOf, type RoadJunction, type RoadLeg, type RoadNode } from './road-network';
import {
  listLaneSlots,
  resolveRunTrims,
  type RoadRunShape,
  type RunTrims,
  traceRunLane,
} from './road-runs';
import { surfaceToWorld } from './road-surface-draw';
import type { StreetTraffic } from './street-traffic';
import type {
  LaneSlot,
  LaneTrace,
  RunTraffic,
  StreetCrossing,
  StreetLane,
  StreetRun,
} from './street-types';
import { createTrackPath, sampleTrack } from './track-path';
import { expandBounds, measureBounds, type TrafficLane } from './traffic-paths';

/** 高速和匝道在接头处让出这么长（世界像素）。 */
const FREE_LANE_TRIM = 5;
/**
 * 匝道直接接在路口上时让出这么长。
 *
 * 匝道和旁边的路最少差 45°，离路口中心这么远，两边等着的车才不会挨上。
 */
const JUNCTION_LANE_TRIM = 28;
/** 车道和车身比路中心线多占的地方。 */
const RUN_MARGIN = 10;

/** 路口按路口归，其余首尾相接的地方按格归。 */
export type CrossingPlace = RoadJunction | number;

/** 路的一头接在哪里。 */
export interface RunPort {
  readonly tile: number;
  readonly place: CrossingPlace;
  /** 这一格上的普通路；高速之间的接头上没有。 */
  readonly node: RoadNode | null;
  /** 从接的地方往外的那条腿；高速和匝道没有腿。 */
  readonly leg: RoadLeg | null;
}

/** 走线用到时才算。 */
function createLane(run: StreetRun, slot: LaneSlot, trace: () => LaneTrace): StreetLane {
  let traced: LaneTrace | null = null;
  const read = (): LaneTrace => (traced ??= trace());
  return {
    run,
    slot,
    get path() {
      return read().path;
    },
    get bends() {
      return read().bends;
    },
    vehicles: [],
    inbound: [],
  };
}

/** 路的名字、两头接在哪里，和大致走过的点。 */
interface RunPlacement {
  readonly key: string;
  readonly reverseKey: string;
  readonly start: RunPort;
  readonly finish: RunPort;
  readonly points: readonly WorldPoint[];
}

/**
 * 摆在地图上的一条路。
 *
 * 全城有几千条，只有视野里的才开车，所以除了名字、两头和外框，都等用到时才算。
 */
export abstract class PlacedRun implements StreetRun {
  readonly key: string;
  readonly reverseKey: string;
  readonly start: RunPort;
  readonly finish: RunPort;
  readonly bounds: WorldBounds;
  abstract readonly nodeKeys: readonly number[];
  /** 两头让开停车线以后还剩一截路，车才开得了。 */
  abstract readonly isDrivable: boolean;
  /** 尽头接着的地方；那里的路变了就换新的一个。 */
  endSite: { readonly crossing: StreetCrossing | null } | null = null;
  private readonly source: StreetTraffic;
  private measured: { readonly traffic: RunTraffic; readonly version: number } | null = null;
  private knownSize: number | null = null;
  private knownLanes: readonly StreetLane[] | null = null;

  constructor({ key, reverseKey, start, finish, points }: RunPlacement, source: StreetTraffic) {
    this.key = key;
    this.reverseKey = reverseKey;
    this.start = start;
    this.finish = finish;
    this.bounds = expandBounds(measureBounds(points), RUN_MARGIN);
    this.source = source;
  }

  protected abstract listPoints(): readonly WorldPoint[];
  protected abstract createLanes(): readonly StreetLane[];
  protected abstract measure(source: StreetTraffic): RunTraffic;

  get end(): StreetCrossing | null {
    return this.endSite?.crossing ?? null;
  }

  get size(): number {
    return (this.knownSize ??= createTrackPath(this.listPoints()).length);
  }

  get lanes(): readonly StreetLane[] {
    return (this.knownLanes ??= this.createLanes());
  }

  /** 每份交通结果只读一次。 */
  get traffic(): RunTraffic {
    const { source, measured } = this;
    if (measured?.version === source.version) return measured.traffic;
    const traffic = this.measure(source);
    this.measured = { traffic, version: source.version };
    return traffic;
  }
}

/** 从 `leg` 出发的路叫什么。 */
export const runKeyOf = ({ from, direction }: RoadLeg): string =>
  `${String(from.key)}:${String(direction)}`;

const portOf = (leg: RoadLeg): RunPort => {
  const { from } = leg;
  return { tile: from.key, place: from.junction ?? from.key, node: from, leg };
};

const listNodes = ({ legs, first }: RoadRunShape): RoadNode[] => [
  first.from,
  ...legs.map(({ to }) => to),
];

function placeOnRoad(shape: RoadRunShape): RunPlacement {
  const { first, last } = shape;
  const back = reverseOf(last);
  return {
    key: runKeyOf(first),
    reverseKey: runKeyOf(back),
    start: portOf(first),
    finish: portOf(back),
    points: listNodes(shape).map(surfaceToWorld),
  };
}

/** 普通路上的一条。 */
export class RoadRun extends PlacedRun {
  readonly shape: RoadRunShape;
  private readonly plan: RoadPlan;
  private knownTrims: RunTrims | null | undefined;

  constructor(plan: RoadPlan, shape: RoadRunShape, source: StreetTraffic) {
    super(placeOnRoad(shape), source);
    this.plan = plan;
    this.shape = shape;
  }

  get nodeKeys(): readonly number[] {
    return listNodes(this.shape).map(({ key }) => key);
  }

  get isDrivable(): boolean {
    return this.trims !== null;
  }

  private get trims(): RunTrims | null {
    if (this.knownTrims === undefined) this.knownTrims = resolveRunTrims(this.plan, this.shape);
    return this.knownTrims;
  }

  /** 经不经过满足条件的点；改路时每条路都要问一遍，所以不列出 `nodeKeys`。 */
  passesAny(test: (node: RoadNode) => boolean): boolean {
    const { first, legs } = this.shape;
    return test(first.from) || legs.some(({ to }) => test(to));
  }

  protected listPoints(): readonly WorldPoint[] {
    return listNodes(this.shape).map(surfaceToWorld);
  }

  protected createLanes(): readonly StreetLane[] {
    const { shape, trims } = this;
    if (!trims) return [];
    return listLaneSlots(shape).map((slot) =>
      createLane(this, slot, () => traceRunLane(shape, trims, slot)),
    );
  }

  protected measure(source: StreetTraffic): RunTraffic {
    return source.measureRoad(this.shape.legs);
  }
}

/** 两头各去掉一截，让出接头或路口。 */
function trimLane(
  points: readonly WorldPoint[],
  [startTrim, endTrim]: readonly [number, number],
): LaneTrace {
  const path = createTrackPath(points);
  const from = Math.min(startTrim, path.length / 3);
  const to = path.length - Math.min(endTrim, path.length / 3);
  const inner = path.points.filter((_, i) => {
    const at = path.distances[i] ?? 0;
    return at > from && at < to;
  });
  const ends = [sampleTrack(path, from), sampleTrack(path, to)] as const;
  return { path: createTrackPath([ends[0], ...inner, ends[1]]), bends: [] };
}

const trimAt = ({ place }: RunPort): number =>
  typeof place === 'number' ? FREE_LANE_TRIM : JUNCTION_LANE_TRIM;

function placeOnLane({ network: { nodes } }: RoadPlan, lane: TrafficLane): RunPlacement {
  const { key, reverseKey, startTile, endTile, path } = lane;
  const portAt = (tile: number): RunPort => {
    const node = nodes.get(tile) ?? null;
    return { tile, place: node?.junction ?? tile, node, leg: null };
  };
  return {
    key,
    reverseKey,
    start: portAt(startTile),
    finish: portAt(endTile),
    points: path.points,
  };
}

/** 高速和匝道上的一条。 */
export class FreeRun extends PlacedRun {
  readonly nodeKeys: readonly number[] = [];
  readonly isDrivable = true;
  /** 交通结果里的车道；重新发布后走线变了，这条路就要重建。 */
  readonly lane: TrafficLane;

  constructor(plan: RoadPlan, lane: TrafficLane, source: StreetTraffic) {
    super(placeOnLane(plan, lane), source);
    this.lane = lane;
  }

  protected listPoints(): readonly WorldPoint[] {
    return this.lane.path.points;
  }

  protected createLanes(): readonly StreetLane[] {
    const trims = [trimAt(this.start), trimAt(this.finish)] as const;
    return [createLane(this, 'outer', () => trimLane(this.lane.path.points, trims))];
  }

  protected measure(source: StreetTraffic): RunTraffic {
    return source.measureFreeLane(this.key);
  }
}
