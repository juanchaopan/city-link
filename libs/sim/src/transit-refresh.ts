/** 路或站变化以后，让公交线改道，并更新线路的暂停状态。 */

import type { SyncTransitLine } from '@city-link/protocol';
import { getBusRoadNetwork, isUsableBusRoute, planBusRoute } from './bus-route';
import type { BusRoadNetwork } from './bus-route';
import type { BalanceConfig } from './config/types';
import { isSamePath } from './line-path';
import { upsertTransitLine } from './sim-state';
import type { CitySimState } from './sim-state';
import { findMetroStationAtStop, listTransitLines } from './transit-lines';

interface RefreshProgress {
  readonly network: BusRoadNetwork;
  readonly facilitiesVersion: number;
  readonly transitLinesVersion: number;
  /** 在当前路网上已经算过走向的公交线。 */
  readonly settledBusLines: WeakSet<SyncTransitLine>;
}

/** 按城市状态记住算到哪里；读档以后从头算一遍。 */
const PROGRESS = new WeakMap<CitySimState, RefreshProgress>();

interface RefreshPass {
  readonly state: CitySimState;
  readonly network: BusRoadNetwork;
  readonly settledBusLines: WeakSet<SyncTransitLine>;
  readonly hasTime: () => boolean;
  routedCount: number;
  finished: boolean;
}

function rerouteBusLine(line: SyncTransitLine, network: BusRoadNetwork): SyncTransitLine {
  const route = planBusRoute(network, line.stops, line.loop);
  const suspended = !isUsableBusRoute(route);
  const path = suspended ? [] : [...route.path];
  return suspended === line.suspended && isSamePath(path, line.path)
    ? line
    : { ...line, suspended, path };
}

/** 缺站的地铁线暂停；已经通车的线还要等停靠的站都建好，没通车的走向本来就在等自己的站。 */
function recheckMetroLine(state: CitySimState, line: SyncTransitLine): SyncTransitLine {
  const isOpen = line.status !== 'constructing' && line.status !== 'upgrading';
  const suspended = line.stops.some((stop) => {
    const station = findMetroStationAtStop(state, stop);
    return !station || (isOpen && station.status === 'constructing');
  });
  return suspended === line.suspended ? line : { ...line, suspended };
}

function recheckLine(pass: RefreshPass, line: SyncTransitLine): SyncTransitLine {
  if (line.mode === 'metro') return recheckMetroLine(pass.state, line);
  if (pass.settledBusLines.has(line)) return line;
  if (pass.routedCount > 0 && !pass.hasTime()) {
    pass.finished = false;
    return line;
  }
  pass.routedCount += 1;
  const next = rerouteBusLine(line, pass.network);
  pass.settledBusLines.add(next);
  return next;
}

/** 更新一条线；改线中的，新旧两种走向都更新。返回有没有变化。 */
function refreshLine(pass: RefreshPass, line: SyncTransitLine): boolean {
  const { state, settledBusLines } = pass;
  const original = state.transitLineOriginals.get(line.id);
  const nextOriginal = original && recheckLine(pass, original);
  const next = recheckLine(pass, line);
  if (nextOriginal === original && next === line) return false;
  if (nextOriginal) state.transitLineOriginals.set(line.id, nextOriginal);
  upsertTransitLine(state, next);
  // 状态里存的是一份拷贝，算过的标记要跟着转过去
  const stored = state.transitLines.get(line.id);
  if (stored && settledBusLines.has(next)) settledBusLines.add(stored);
  return true;
}

function isUpToDate(
  state: CitySimState,
  progress: RefreshProgress | undefined,
  network: BusRoadNetwork,
): boolean {
  return (
    progress?.network === network &&
    progress.facilitiesVersion === state.facilitiesVersion &&
    progress.transitLinesVersion === state.transitLinesVersion
  );
}

/**
 * 按当前的路和站更新全部线路，返回有变化的线路编号（升序）。
 *
 * 路网、设施和线路都没变时直接返回。`hasTime` 返回 false 时停在下一条公交线之前，下次接着算；
 * 每次至少算一条，时间再紧也能算完。
 */
export function refreshTransitLines(
  state: CitySimState,
  config: BalanceConfig,
  hasTime: () => boolean = () => true,
): number[] {
  if (state.transitLines.size === 0) return [];
  const network = getBusRoadNetwork(state, config);
  const previous = PROGRESS.get(state);
  if (isUpToDate(state, previous, network)) return [];

  const settledBusLines =
    previous?.network === network ? previous.settledBusLines : new WeakSet<SyncTransitLine>();
  const pass: RefreshPass = {
    state,
    network,
    settledBusLines,
    hasTime,
    routedCount: 0,
    finished: true,
  };
  const changedIds = listTransitLines(state)
    .filter((line) => refreshLine(pass, line))
    .map(({ id }) => id);
  PROGRESS.set(state, {
    network,
    facilitiesVersion: state.facilitiesVersion,
    // 没算完时记一个对不上的版本，下次接着算
    transitLinesVersion: pass.finished ? state.transitLinesVersion : -1,
    settledBusLines,
  });
  return changedIds;
}
