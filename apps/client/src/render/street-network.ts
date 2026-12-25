/** 由道路几何和交通结果拼出车开的路网：每条路的两头接到路口、环岛或接头上。 */

import { ConflictFinder } from './movement-conflicts';
import type { RoadPlan } from './road-approach';
import { reverseOf, type RoadJunction, type RoadLeg } from './road-network';
import { listSignalLegs } from './signal-cycle';
import { JointCrossing, RingCrossing, SignalCrossing } from './street-crossing';
import { type PlacedRun, placeRuns, refreshTraffic, sortFlows, stepKey } from './street-runs';
import type { StreetCrossing, StreetNetwork, StreetRun } from './street-types';
import type { BusService, TrafficLinkPath } from './traffic-paths';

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

/** 一处路口或接头上进出的路；高速和匝道没有腿。 */
interface CrossingDraft {
  readonly inbound: Map<PlacedRun['run'], RoadLeg | null>;
  readonly outbound: Map<PlacedRun['run'], RoadLeg | null>;
  readonly finder: ConflictFinder;
}

/** 路口按路口归，其余首尾相接的地方按格归。 */
type CrossingPlace = RoadJunction | number;

function draftCrossings(
  { network: { nodes } }: RoadPlan,
  placed: readonly PlacedRun[],
): Map<CrossingPlace, CrossingDraft> {
  const finder = new ConflictFinder();
  const drafts = new Map<CrossingPlace, CrossingDraft>();
  const draftAt = (tile: number): CrossingDraft => {
    const place = nodes.get(tile)?.junction ?? tile;
    const draft = drafts.get(place) ?? { inbound: new Map(), outbound: new Map(), finder };
    drafts.set(place, draft);
    return draft;
  };
  for (const { run, shape, startTile, endTile } of placed) {
    draftAt(startTile).outbound.set(run, shape?.first ?? null);
    draftAt(endTile).inbound.set(run, shape ? reverseOf(shape.last) : null);
  }
  return drafts;
}

function signatureOf(control: string, { inbound, outbound }: CrossingDraft): string {
  const keysOf = (runs: ReadonlyMap<StreetRun, unknown>): string =>
    [...runs.keys()].map(({ key, lanes }) => `${key}x${String(lanes.length)}`).join(',');
  return `${control}|${keysOf(inbound)}|${keysOf(outbound)}`;
}

/** 断头的地方只有同一段路来回，没有别的路可去，不设接头。 */
function createJoint(tile: number, draft: CrossingDraft): StreetCrossing | null {
  const leadsOn = [...draft.inbound.keys()].some((from) =>
    [...draft.outbound.keys()].some(({ key }) => key !== from.reverseKey),
  );
  const key = `joint-${String(tile)}`;
  return leadsOn ? new JointCrossing(key, signatureOf('open', draft), draft) : null;
}

function createJunctionCrossing(
  plan: RoadPlan,
  junction: RoadJunction,
  draft: CrossingDraft,
): StreetCrossing | null {
  const [center] = junction.nodes;
  if (!center) return null;
  const key = `junction-${String(center.key)}`;
  if (junction.kind === 'roundabout') {
    return new RingCrossing(key, signatureOf('ring', draft), { ...draft, center });
  }
  const legs = listSignalLegs(plan, junction);
  const { network } = plan;
  return new SignalCrossing(key, signatureOf('signal', draft), { ...draft, network, legs });
}

/** 把路的两头接起来。 */
function connectRuns(plan: RoadPlan, placed: readonly PlacedRun[]): Map<string, StreetCrossing> {
  const crossings = new Map<string, StreetCrossing>();
  for (const [place, draft] of draftCrossings(plan, placed)) {
    const crossing =
      typeof place === 'number'
        ? createJoint(place, draft)
        : createJunctionCrossing(plan, place, draft);
    if (!crossing) continue;
    crossings.set(crossing.key, crossing);
    for (const run of draft.inbound.keys()) run.end = crossing;
  }
  return crossings;
}

function assembleNetwork(plan: RoadPlan, placed: readonly PlacedRun[]): StreetNetwork {
  const runs = placed.map(({ run }) => run);
  const runsByStep = new Map<number, StreetRun>();
  for (const run of runs) {
    run.nodeKeys.slice(1).forEach((to, i) => {
      runsByStep.set(stepKey(run.nodeKeys[i] ?? to, to), run);
    });
  }
  return {
    runs,
    runsByKey: new Map(runs.map((run) => [run.key, run])),
    crossings: connectRuns(plan, placed),
    findRunAt: (from, to) => runsByStep.get(stepKey(from, to)),
  };
}

/** 路网的形状只随道路变；交通结果重新发布时只换每条路的负荷。 */
export class StreetNetworkBuilder {
  private plan: RoadPlan | null = null;
  private freeSignature = '';
  private network = EMPTY_NETWORK;
  private placed: readonly PlacedRun[] = [];

  /** 返回最新的路网；形状没变时还是原来那个对象。 */
  update({ plan, links, services }: StreetNetworkSource): StreetNetwork {
    const flows = sortFlows(plan, links);
    const freeSignature = flows.freeLanes
      .map(({ key, path }) => `${key}@${path.length.toFixed(2)}`)
      .join('|');
    if (plan !== this.plan || freeSignature !== this.freeSignature) {
      this.plan = plan;
      this.freeSignature = freeSignature;
      this.placed = placeRuns(plan, flows.freeLanes);
      this.network = assembleNetwork(plan, this.placed);
    }
    refreshTraffic(this.placed, flows, services);
    return this.network;
  }
}
