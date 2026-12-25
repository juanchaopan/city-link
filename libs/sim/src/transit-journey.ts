/** 从门口到门口坐车：在哪里上下车、要多久、花多少钱、经过哪些站。 */

import type { BalanceConfig, TransitChoiceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { i16At, i32At, u16At, u8At } from './sim-helpers';
import { SIM_TILE_COUNT } from './sim-state';
import { tileXOf, tileYOf } from './terrain-view';
import { finishSteps, forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';
import type { TransitMode } from './transit-lines';
import {
  forEachTileAround,
  getStopRect,
  getTransitTree,
  TRANSFER_SPAN,
  TRANSIT_MODE_BIT,
  TRANSIT_MODES,
} from './transit-network';
import type { TransitNetwork, TransitRide, TransitStop } from './transit-network';

/** 一个站要写几百格，一批少做几个。 */
const STOPS_PER_STEP = 16;

/** 每一格步行范围内最近的站。 */
interface StopAccessGrid {
  /** 站的下标，-1 表示范围内没有站。 */
  readonly stop: Int16Array;
  /** 到这个站的直线距离的平方。 */
  readonly distanceSquared: Uint16Array;
}

type StopAccess = Readonly<Record<TransitMode, StopAccessGrid>>;

/** 一次坐车。 */
export interface TransitJourney {
  /** 走路、等车、坐车和换乘的总时间（0.01 游戏分）。 */
  readonly time: number;
  /** 全程的票价，公交和地铁都坐时是两张票。 */
  readonly fare: number;
  readonly originStop: number;
  /** 下车的节点。 */
  readonly finalNode: number;
}

function gapToRange(value: number, min: number, max: number): number {
  return Math.max(min - value, 0, value - max);
}

function* buildAccessGrid(
  stops: readonly TransitStop[],
  mode: TransitMode,
  radius: number,
  config: BalanceConfig,
): TrafficSteps<StopAccessGrid> {
  const grid = {
    stop: new Int16Array(SIM_TILE_COUNT).fill(-1),
    distanceSquared: new Uint16Array(SIM_TILE_COUNT),
  };
  const addStop = (stopIndex: number): void => {
    const stop = stops[stopIndex];
    if (stop?.mode !== mode) return;
    const rect = getStopRect(stop, config);
    forEachTileAround(rect, radius, (tile) => {
      const dx = gapToRange(tileXOf(tile), rect.minX, rect.maxX);
      const dy = gapToRange(tileYOf(tile), rect.minY, rect.maxY);
      const squared = dx * dx + dy * dy;
      const isTaken = i16At(grid.stop, tile) >= 0;
      if (squared > radius * radius) return;
      if (isTaken && u16At(grid.distanceSquared, tile) <= squared) return;
      grid.stop[tile] = stopIndex;
      grid.distanceSquared[tile] = squared;
    });
  };
  yield* forEachInSteps(stops.length, addStop, STOPS_PER_STEP);
  return grid;
}

const ACCESS_CACHE = new WeakMap<TransitNetwork, StopAccess>();

/** 逐步算出每一格步行范围内最近的站；同一张站点图只算一次。 */
export function* prepareStopAccess(
  network: TransitNetwork,
  config: BalanceConfig,
): TrafficSteps<StopAccess> {
  const cached = ACCESS_CACHE.get(network);
  if (cached) return cached;
  const { busWalkRadiusTiles, metroWalkRadiusTiles } = config.traffic.transit;
  const access = {
    bus: yield* buildAccessGrid(network.stops, 'bus', busWalkRadiusTiles, config),
    metro: yield* buildAccessGrid(network.stops, 'metro', metroWalkRadiusTiles, config),
  };
  ACCESS_CACHE.set(network, access);
  return access;
}

interface NearbyStop {
  readonly stop: number;
  readonly walkTime: number;
  readonly waitTime: number;
}

/** 门口步行范围内最近的一个公交站和一个地铁站。 */
function listNearbyStops(
  access: StopAccess,
  tile: number,
  rules: TransitChoiceConfig,
): NearbyStop[] {
  const waitTimes = { bus: rules.busWaitTimeCentiMin, metro: rules.metroWaitTimeCentiMin };
  return TRANSIT_MODES.flatMap((mode): NearbyStop[] => {
    const stop = i16At(access[mode].stop, tile);
    if (stop < 0) return [];
    const squared = u16At(access[mode].distanceSquared, tile);
    const stepTime = rules.walkTimeCentiMinPerTile;
    const walkTime = integerSqrt(squared * stepTime * stepTime);
    return [{ stop, walkTime, waitTime: waitTimes[mode] }];
  });
}

function computeFare({ virtualCost }: TransitChoiceConfig, modeMask: number): number {
  return (
    ((modeMask & TRANSIT_MODE_BIT.bus) !== 0 ? virtualCost.busFare : 0) +
    ((modeMask & TRANSIT_MODE_BIT.metro) !== 0 ? virtualCost.metroFare : 0)
  );
}

interface RankedJourney extends TransitJourney {
  /** `时间 × TRANSFER_SPAN + 换乘次数`。 */
  readonly label: number;
}

/** 两种走法里更快的一种；时间和换乘次数都相同时取下车节点编号小的。 */
function pickFaster(
  a: RankedJourney | undefined,
  b: RankedJourney | undefined,
): RankedJourney | undefined {
  if (!a || !b) return a ?? b;
  return b.label < a.label || (b.label === a.label && b.finalNode < a.finalNode) ? b : a;
}

/** 在一对上下车的站之间挑最快的走法。 */
function pickJourney(
  network: TransitNetwork,
  origin: NearbyStop,
  arrival: NearbyStop,
  rules: TransitChoiceConfig,
): RankedJourney | undefined {
  const tree = getTransitTree(network, origin.stop);
  const footTime = origin.walkTime + origin.waitTime + arrival.walkTime;
  let best: RankedJourney | undefined;
  for (const node of network.nodesByStop[arrival.stop] ?? []) {
    // 最后一程必须是坐车到站
    if (i32At(tree.parentSection, node) < 0) continue;
    const label = footTime * TRANSFER_SPAN + (tree.label[node] ?? 0);
    best = pickFaster(best, {
      label,
      time: Math.trunc(label / TRANSFER_SPAN),
      fare: computeFare(rules, u8At(tree.modeMask, node)),
      originStop: origin.stop,
      finalNode: node,
    });
  }
  return best;
}

/** 从一个门口到另一个门口最快的坐法；有一头不在步行范围内，或没有线路相连时返回 undefined。 */
export function findTransitJourney(
  network: TransitNetwork,
  fromTile: number,
  toTile: number,
  config: BalanceConfig,
): TransitJourney | undefined {
  const rules = config.traffic.transit;
  const access = ACCESS_CACHE.get(network) ?? finishSteps(prepareStopAccess(network, config));
  const arrivals = listNearbyStops(access, toTile, rules);
  if (arrivals.length === 0) return undefined;
  let best: RankedJourney | undefined;
  for (const origin of listNearbyStops(access, fromTile, rules)) {
    for (const arrival of arrivals) {
      best = pickFaster(best, pickJourney(network, origin, arrival, rules));
    }
  }
  return best;
}

/** 按坐车的先后列出一次坐车经过的每一段。 */
export function listTransitRides(network: TransitNetwork, journey: TransitJourney): TransitRide[] {
  const tree = getTransitTree(network, journey.originStop);
  const rides: TransitRide[] = [];
  let node = journey.finalNode;
  for (let from = i32At(tree.parentNode, node); from >= 0; from = i32At(tree.parentNode, node)) {
    const section = i32At(tree.parentSection, node);
    if (section >= 0) {
      rides.push({
        line: i32At(network.nodeLine, node),
        section,
        fromStop: i32At(network.nodeStop, from),
        toStop: i32At(network.nodeStop, node),
      });
    }
    node = from;
  }
  return rides.reverse();
}
