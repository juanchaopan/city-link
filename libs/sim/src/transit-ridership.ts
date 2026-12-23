/** 每条线、每个站每天坐车的人，以及公交车自己占的路。 */

import type { SyncTransitLine } from '@city-link/protocol';
import type { JobAssignmentRow } from './codec-sections';
import type { BalanceConfig } from './config/types';
import { ceilDiv, floorDiv } from './fixed-math';
import { atZero } from './sim-helpers';
import type { CitySimState } from './sim-state';
import {
  countRiders,
  createTransitService,
  findCommuteDoors,
  findCommuteJourney,
  getPublishedCosts,
} from './traffic-commuters';
import type { TransitService } from './traffic-commuters';
import { addArcLoad, shareOfRound } from './traffic-loads';
import type { TrafficNetwork } from './traffic-network';
import { findRoadStep } from './traffic-path';
import type { TrafficPlaces } from './traffic-places';
import type { LinkLoads } from './traffic-state';
import { listTransitRides } from './transit-journey';
import type { TransitJourney } from './transit-journey';
import type { TransitNetwork } from './transit-network';

/** 每处理这么多行停一次，让调用方看还有没有时间。 */
const ROWS_PER_STEP = 128;

/** 全城每天坐车的人，来回算两次。 */
export interface TransitRidership {
  readonly network: TransitNetwork;
  /** 每条线坐的人，和 `network.lines` 对应；换乘时坐到的每条线各算一次。 */
  readonly lineRiders: Uint32Array;
  /** 每条线每一段（从第几站到下一站）的客流。 */
  readonly sectionRiders: readonly Uint32Array[];
  /** 每个站上下车和换乘的人，和 `network.stops` 对应；一次出行在同一站只算一次。 */
  readonly stopRiders: Uint32Array;
}

function addRiders(column: Uint32Array | undefined, index: number, riders: number): void {
  if (column) column[index] = (column[index] ?? 0) + riders;
}

/** 记上每天来回坐同一种走法的一组人。 */
function addCommuters(
  ridership: TransitRidership,
  journey: TransitJourney,
  commuters: number,
): void {
  const riders = commuters * 2;
  const rides = listTransitRides(ridership.network, journey);
  const usedLines = new Set<number>();
  const usedStops = new Set<number>();
  rides.forEach(({ line, section, fromStop, toStop }, i) => {
    addRiders(ridership.sectionRiders[line], section, riders);
    usedLines.add(line);
    if (rides[i - 1]?.line !== line) usedStops.add(fromStop);
    if (rides[i + 1]?.line !== line) usedStops.add(toStop);
  });
  for (const line of usedLines) addRiders(ridership.lineRiders, line, riders);
  for (const stop of usedStops) addRiders(ridership.stopRiders, stop, riders);
}

/** 逐步统计坐车的人；没有正常运营的线路时结果为 null。 */
export function* accumulateRidership(
  service: TransitService,
  rows: readonly JobAssignmentRow[],
): Generator<undefined, TransitRidership | null> {
  const { network, places } = service;
  if (!network) return null;
  const ridership: TransitRidership = {
    network,
    lineRiders: new Uint32Array(network.lines.length),
    sectionRiders: network.lines.map((line) => new Uint32Array(line.stops.length)),
    stopRiders: new Uint32Array(network.stops.length),
  };
  let visited = 0;
  for (const row of rows) {
    if (row.transitRatioBps === 0) continue;
    const doors = findCommuteDoors(places, row);
    const journey = doors && findCommuteJourney(service, doors);
    const riders = countRiders(row.count, row.transitRatioBps, journey);
    if (journey && riders > 0) addCommuters(ridership, journey, riders);
    visited += 1;
    if (visited % ROWS_PER_STEP === 0) yield;
  }
  return ridership;
}

interface RidershipCacheEntry {
  readonly rows: readonly JobAssignmentRow[];
  readonly jobAssignmentsVersion: number;
  readonly places: TrafficPlaces;
  readonly ridership: TransitRidership;
}

const RIDERSHIP_CACHE = new WeakMap<TransitNetwork, RidershipCacheEntry>();

function computeRidership(
  service: TransitService,
  rows: readonly JobAssignmentRow[],
): TransitRidership | null {
  const steps = accumulateRidership(service, rows);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** 全城每条线和每个站每天坐车的人；没有正常运营的线路时返回 null。 */
export function getTransitRidership(
  state: CitySimState,
  config: BalanceConfig,
): TransitRidership | null {
  const service = createTransitService(state, getPublishedCosts(state, config), config);
  const { network, places } = service;
  if (!network) return null;
  const { jobAssignments: rows, jobAssignmentsVersion } = state;
  const cached = RIDERSHIP_CACHE.get(network);
  if (
    cached?.rows === rows &&
    cached.jobAssignmentsVersion === jobAssignmentsVersion &&
    cached.places === places
  ) {
    return cached.ridership;
  }
  const ridership = computeRidership(service, rows);
  if (ridership) {
    RIDERSHIP_CACHE.set(network, { rows, jobAssignmentsVersion, places, ridership });
  }
  return ridership;
}

/** 一条线最挤一段的客流。 */
export function getPeakSectionRiders({ sectionRiders }: TransitRidership, line: number): number {
  let peak = 0;
  for (const riders of sectionRiders[line] ?? []) peak = Math.max(peak, riders);
  return peak;
}

/** 一条线沿走向依次经过的路段；连着走在同一段上只算一次。 */
function listLineArcs(network: TrafficNetwork, { path }: SyncTransitLine): number[] {
  const arcs: number[] = [];
  for (let i = 1; i < path.length; i++) {
    const step = findRoadStep(network, atZero(path, i - 1), atZero(path, i));
    if (step && step.arcCode !== arcs[arcs.length - 1]) arcs.push(step.arcCode);
  }
  return arcs;
}

/**
 * 把公交车这一轮的车流加到沿线的路上，去程和回程各一半。
 *
 * 发多少班由最挤的一段决定，因为每班车都跑完全程。
 */
export function placeBusLoads(
  placed: LinkLoads,
  roads: TrafficNetwork,
  ridership: TransitRidership,
  round: { readonly index: number; readonly count: number },
  config: BalanceConfig,
): void {
  const { busPassengerCapacity, busPcu } = config.traffic.pcuConversion;
  ridership.network.lines.forEach((line, i) => {
    if (line.mode !== 'bus') return;
    const buses = ceilDiv(getPeakSectionRiders(ridership, i), busPassengerCapacity);
    const trips = shareOfRound(floorDiv(buses * busPcu + 1, 2), round.index, round.count);
    if (trips === 0) return;
    for (const arcCode of listLineArcs(roads, line)) {
      addArcLoad(placed, arcCode, trips);
      addArcLoad(placed, arcCode ^ 1, trips);
    }
  });
}
