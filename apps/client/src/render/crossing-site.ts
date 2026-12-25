/** 路两头接着的地方：记下在这里进出的路，有车要用时才算出路口。 */

import type { ConflictFinder } from './movement-conflicts';
import type { RoadPlan } from './road-approach';
import { listSignalLegs } from './signal-cycle';
import { JointCrossing, RingCrossing, SignalCrossing } from './street-crossing';
import type { CrossingPlace, PlacedRun, RunPort } from './street-runs';
import type { StreetCrossing, StreetRun } from './street-types';

type RunPorts = ReadonlyMap<StreetRun, RunPort>;

/** 开得了车的路，按名字排：路网一处处改出来和从头建出来就完全一样。 */
function listDrivable(runs: ReadonlyMap<PlacedRun, RunPort>): RunPorts {
  const drivable = [...runs].filter(([run]) => run.isDrivable);
  return new Map(drivable.sort(([a], [b]) => (a.key < b.key ? -1 : 1)));
}

function signatureOf(control: string, inbound: RunPorts, outbound: RunPorts): string {
  const keysOf = (runs: RunPorts): string =>
    [...runs.keys()].map(({ key, lanes }) => `${key}x${String(lanes.length)}`).join(',');
  return `${control}|${keysOf(inbound)}|${keysOf(outbound)}`;
}

/** 断头的地方只有同一段路来回，没有别的路可去，不设接头。 */
function leadsOn(inbound: RunPorts, outbound: RunPorts): boolean {
  return [...inbound.keys()].some((from) =>
    [...outbound.keys()].some(({ key }) => key !== from.reverseKey),
  );
}

function keyOfPlace(place: CrossingPlace): string {
  if (typeof place === 'number') return `joint-${String(place)}`;
  return `junction-${String(place.nodes[0]?.key ?? place.tileIndex)}`;
}

/** 算一处路口要用的几何；全城的路口共用一个 `finder`。 */
export interface CrossingContext {
  readonly plan: RoadPlan;
  readonly finder: ConflictFinder;
}

/** 一处路口或接头，和在这里进出的路。 */
export class CrossingSite {
  readonly key: string;
  readonly place: CrossingPlace;
  readonly inbound: Map<PlacedRun, RunPort>;
  readonly outbound: Map<PlacedRun, RunPort>;
  private readonly context: CrossingContext;
  private known: StreetCrossing | null | undefined;

  /** `previous` 是同一处改动以前的样子，它接着的路先照搬过来。 */
  constructor(place: CrossingPlace, context: CrossingContext, previous?: CrossingSite) {
    this.key = keyOfPlace(place);
    this.place = place;
    this.context = context;
    this.inbound = new Map(previous?.inbound);
    this.outbound = new Map(previous?.outbound);
  }

  get isEmpty(): boolean {
    return this.inbound.size + this.outbound.size === 0;
  }

  get crossing(): StreetCrossing | null {
    if (this.known === undefined) this.known = this.createCrossing();
    return this.known;
  }

  /** 已经算过的路口；还没有车用到时没有。 */
  get usedCrossing(): StreetCrossing | null {
    return this.known ?? null;
  }

  private createCrossing(): StreetCrossing | null {
    const {
      key,
      place,
      context: { plan, finder },
    } = this;
    const inbound = listDrivable(this.inbound);
    const outbound = listDrivable(this.outbound);
    const runs = { inbound, outbound, finder };
    const sign = (control: string): string => signatureOf(control, inbound, outbound);
    if (typeof place === 'number') {
      return leadsOn(inbound, outbound) ? new JointCrossing(key, sign('open'), runs) : null;
    }
    const [center] = place.nodes;
    if (!center) return null;
    if (place.kind === 'roundabout') {
      return new RingCrossing(key, sign('ring'), { ...runs, center });
    }
    const legs = listSignalLegs(plan, place);
    return new SignalCrossing(key, sign('signal'), { ...runs, network: plan.network, legs });
  }
}
