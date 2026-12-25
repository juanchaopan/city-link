/** 车开的每一条路：普通路按几何拆开，高速和匝道沿交通结果的路段走。 */

import type { WorldPoint } from './map-camera';
import type { RoadPlan } from './road-approach';
import { reverseOf, type RoadLeg, type RoadNode } from './road-network';
import { listLaneSlots, type RoadRunShape, traceRunLane } from './road-runs';
import { surfaceToWorld } from './road-surface-draw';
import type { StreetTraffic } from './street-traffic';
import type { LaneSlot, LaneTrace, RunTraffic, StreetLane, StreetRun } from './street-types';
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

/** 路的一头接在哪里。 */
export interface RunPort {
  readonly tile: number;
  /** 这一格上的普通路；高速之间的接头上没有。 */
  readonly node: RoadNode | null;
  /** 从接的地方往外的那条腿；高速和匝道没有腿。 */
  readonly leg: RoadLeg | null;
}

type MutableRun = { -readonly [K in keyof StreetRun]: StreetRun[K] };

/** 一条路，和它两头接在哪里。 */
export interface PlacedRun {
  readonly run: MutableRun;
  readonly start: RunPort;
  readonly end: RunPort;
}

interface RunSketch {
  readonly names: Pick<StreetRun, 'key' | 'reverseKey' | 'nodeKeys'>;
  readonly points: readonly WorldPoint[];
  readonly lanes: readonly (readonly [slot: LaneSlot, trace: () => LaneTrace])[];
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

/** `measure` 读这条路的负荷，每份交通结果只读一次。 */
function createRun(
  { names, points, lanes }: RunSketch,
  traffic: StreetTraffic,
  measure: () => RunTraffic,
): MutableRun {
  let measured: RunTraffic | null = null;
  let version = 0;
  const run: MutableRun = {
    ...names,
    get traffic() {
      if (!measured || version !== traffic.version) {
        measured = measure();
        ({ version } = traffic);
      }
      return measured;
    },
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

const portOf = (leg: RoadLeg): RunPort => ({ tile: leg.from.key, node: leg.from, leg });

export function placeRoadRun(shape: RoadRunShape, traffic: StreetTraffic): PlacedRun {
  const { legs, first, last } = shape;
  const back = reverseOf(last);
  const nodes = [first.from, ...legs.map(({ to }) => to)];
  const run = createRun(
    {
      names: {
        key: runKeyOf(first),
        reverseKey: runKeyOf(back),
        nodeKeys: nodes.map(({ key }) => key),
      },
      points: nodes.map(surfaceToWorld),
      lanes: listLaneSlots(shape).map((slot) => [slot, () => traceRunLane(shape, slot)]),
    },
    traffic,
    () => traffic.measureRoad(legs),
  );
  return { run, start: portOf(first), end: portOf(back) };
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

const trimAt = ({ node }: RunPort): number =>
  node?.junction ? JUNCTION_LANE_TRIM : FREE_LANE_TRIM;

export function placeFreeRun(
  { network: { nodes } }: RoadPlan,
  { key, reverseKey, startTile, endTile, path: { points } }: TrafficLane,
  traffic: StreetTraffic,
): PlacedRun {
  const start: RunPort = { tile: startTile, node: nodes.get(startTile) ?? null, leg: null };
  const end: RunPort = { tile: endTile, node: nodes.get(endTile) ?? null, leg: null };
  const trims = [trimAt(start), trimAt(end)] as const;
  const names = { key, reverseKey, nodeKeys: [] };
  const run = createRun(
    { names, points, lanes: [['outer', () => trimLane(points, trims)]] },
    traffic,
    () => traffic.measureFreeLane(key),
  );
  return { run, start, end };
}
