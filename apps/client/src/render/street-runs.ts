/** 车开的每一条路：普通路按几何拆开，高速和匝道沿交通结果的路段走；路上的负荷也从这里读。 */

import type { WorldPoint } from './map-camera';
import type { RoadPlan } from './road-approach';
import { reverseOf, type RoadLeg } from './road-network';
import { listLaneSlots, type RoadRunShape, traceRoadRuns, traceRunLane } from './road-runs';
import { surfaceToWorld } from './road-surface-draw';
import type { LaneSlot, LaneTrace, RunTraffic, StreetLane, StreetRun } from './street-types';
import { createTrackPath, sampleTrack } from './track-path';
import {
  buildTrafficLanes,
  type BusService,
  countBusTrips,
  expandBounds,
  measureBounds,
  type TrafficLane,
  type TrafficLinkPath,
} from './traffic-paths';

/** 高速和匝道在接头处让出这么长（世界像素）。 */
const FREE_LANE_TRIM = 5;
/** 车道和车身比路中心线多占的地方。 */
const RUN_MARGIN = 10;
const NO_TRAFFIC: RunTraffic = { load: 0, capacity: 0, busTrips: 0 };
/** 比全部点的编号都大，两个编号拼成一个数。 */
const STEP_BASE = 2 ** 20;

/** 从一个点到相邻一点的一步。 */
export const stepKey = (from: number, to: number): number => from * STEP_BASE + to;

type Flow = Omit<RunTraffic, 'busTrips'>;

/** 路段里相邻的两格。 */
function listSteps({ tiles }: TrafficLinkPath): (readonly [from: number, to: number])[] {
  const list = Array.from(tiles);
  return list.slice(1).map((tile, i) => [list[i] ?? tile, tile]);
}

/** 从一格走一条腿到的格；中间隔着格角上的路口时，是对面的那一格。 */
function tileAcross({ to, direction }: RoadLeg): number {
  if (to.key === to.tile) return to.key;
  return to.legs.find((leg) => leg.direction === direction)?.to.key ?? to.key;
}

/** 按走在哪种路上分开的负荷。 */
export interface StreetFlows {
  /** 普通路上每一步的负荷，两个方向分开。 */
  readonly roadSteps: ReadonlyMap<number, Flow>;
  /** 高速和匝道的车道。 */
  readonly freeLanes: readonly TrafficLane[];
}

/** 每一步都在普通路上的路段归普通路；同一步有两段时，后面的是上层的高架。 */
export function sortFlows({ network }: RoadPlan, links: readonly TrafficLinkPath[]): StreetFlows {
  const roadSteps = new Map<number, Flow>();
  const isRoadStep = (from: number, to: number): boolean =>
    !roadSteps.has(stepKey(from, to)) &&
    (network.nodes.get(from)?.legs.some((leg) => tileAcross(leg) === to) ?? false);
  const freeLinks: TrafficLinkPath[] = [];
  for (const link of links) {
    const steps = listSteps(link);
    if (!steps.every(([from, to]) => isRoadStep(from, to))) {
      freeLinks.push(link);
      continue;
    }
    const capacity = link.capacity / 2;
    for (const [from, to] of steps) {
      roadSteps.set(stepKey(from, to), { load: link.forward, capacity });
      roadSteps.set(stepKey(to, from), { load: link.backward, capacity });
    }
  }
  return { roadSteps, freeLanes: buildTrafficLanes(freeLinks) };
}

type MutableRun = { -readonly [K in keyof StreetRun]: StreetRun[K] };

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

function createRun(
  names: Pick<StreetRun, 'key' | 'reverseKey' | 'nodeKeys'>,
  points: readonly WorldPoint[],
  lanes: readonly (readonly [slot: LaneSlot, trace: () => LaneTrace])[],
): MutableRun {
  const run: MutableRun = {
    ...names,
    traffic: NO_TRAFFIC,
    size: createTrackPath(points).length,
    bounds: expandBounds(measureBounds(points), RUN_MARGIN),
    lanes: [],
    end: null,
  };
  run.lanes = lanes.map(([slot, trace]) => createLane(run, slot, trace));
  return run;
}

const runKeyOf = ({ from, direction }: RoadLeg): string =>
  `${String(from.key)}:${String(direction)}`;

function createRoadRun(shape: RoadRunShape): MutableRun {
  const { legs, first, last } = shape;
  const nodes = [first.from, ...legs.map(({ to }) => to)];
  return createRun(
    {
      key: runKeyOf(first),
      reverseKey: runKeyOf(reverseOf(last)),
      nodeKeys: nodes.map(({ key }) => key),
    },
    nodes.map(surfaceToWorld),
    listLaneSlots(shape).map((slot) => [slot, () => traceRunLane(shape, slot)]),
  );
}

/** 两头各去掉一截，让出接头。 */
function trimLane(points: readonly WorldPoint[]): LaneTrace {
  const path = createTrackPath(points);
  const trim = Math.min(FREE_LANE_TRIM, path.length / 3);
  const inner = path.points.filter((_, i) => {
    const at = path.distances[i] ?? 0;
    return at > trim && at < path.length - trim;
  });
  const ends = [sampleTrack(path, trim), sampleTrack(path, path.length - trim)] as const;
  return { path: createTrackPath([ends[0], ...inner, ends[1]]), bends: [] };
}

function createFreeRun({ key, reverseKey, path: { points } }: TrafficLane): MutableRun {
  return createRun({ key, reverseKey, nodeKeys: [] }, points, [['outer', () => trimLane(points)]]);
}

/** 一条路，和它两头接在哪里。 */
export interface PlacedRun {
  readonly run: MutableRun;
  /** 高速和匝道没有腿。 */
  readonly shape: RoadRunShape | null;
  readonly startTile: number;
  readonly endTile: number;
}

/** 全部的路；匝道接到普通路的地方，普通路也在那里分开。 */
export function placeRuns(plan: RoadPlan, freeLanes: readonly TrafficLane[]): PlacedRun[] {
  const portTiles = new Set(freeLanes.flatMap(({ startTile, endTile }) => [startTile, endTile]));
  return [
    ...traceRoadRuns(plan, portTiles).map((shape) => ({
      run: createRoadRun(shape),
      shape,
      startTile: shape.first.from.key,
      endTile: shape.last.to.key,
    })),
    ...freeLanes.map((lane) => ({
      run: createFreeRun(lane),
      shape: null,
      startTile: lane.startTile,
      endTile: lane.endTile,
    })),
  ];
}

/** 一条路上的负荷，取最忙的一步；还没通车时没有。 */
function findRoadFlow(legs: readonly RoadLeg[], roadSteps: StreetFlows['roadSteps']): Flow {
  let busiest: Flow = NO_TRAFFIC;
  for (const leg of legs) {
    const from = tileAcross(reverseOf(leg));
    const flow = roadSteps.get(stepKey(from, tileAcross(leg)));
    if (flow && flow.load > busiest.load) busiest = flow;
  }
  return busiest;
}

/** 按最新的交通结果更新每条路的负荷和公交车次。 */
export function refreshTraffic(
  placed: readonly PlacedRun[],
  { roadSteps, freeLanes }: StreetFlows,
  services: readonly BusService[],
): void {
  const freeByKey = new Map(freeLanes.map((lane) => [lane.key, lane]));
  for (const { run, shape } of placed) {
    if (!shape) {
      const { load, capacity } = freeByKey.get(run.key) ?? NO_TRAFFIC;
      run.traffic = { load, capacity, busTrips: 0 };
      continue;
    }
    const tiles = [shape.first.from, ...shape.legs.map(({ to }) => to)]
      .filter(({ key, tile }) => key === tile)
      .map(({ tile }) => tile);
    const busTrips = countBusTrips(tiles, services);
    run.traffic = { ...findRoadFlow(shape.legs, roadSteps), busTrips };
  }
}
