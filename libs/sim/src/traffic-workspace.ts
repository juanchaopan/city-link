/** 分配途中反复用到、可以随时重算的东西：当天的表、当前的通行时间和找路的对象。 */

import type { BalanceConfig } from './config/types';
import type { CitySimState } from './sim-state';
import { prepareTrafficCosts } from './traffic-costs';
import type { TrafficCosts } from './traffic-costs';
import { prepareDayContext } from './traffic-day-context';
import type { DayContext } from './traffic-day-context';
import { CityVersions } from './traffic-inputs';
import type { ExternalTrip } from './traffic-inputs';
import { prepareAlignedLoads } from './traffic-loads';
import { getTrafficNetwork } from './traffic-network';
import { TrafficRouter } from './traffic-router';
import type { TrafficDayProgress } from './traffic-state';
import { repeatUntilCurrent } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';
import { prepareZoneAccess } from './traffic-zone-access';
import type { ZoneAccess } from './traffic-zone-access';

/** 做一份工作时用的表和找路的对象，彼此对应同一时刻的城市。 */
export interface TrafficFrame {
  readonly context: DayContext;
  readonly router: TrafficRouter;
}

/** 一座城某一天的分配工作台。 */
export class TrafficWorkspace {
  readonly state: CitySimState;
  readonly day: TrafficDayProgress;
  readonly config: BalanceConfig;
  private readonly externalTrips: () => readonly ExternalTrip[];
  private known: { readonly versions: CityVersions; readonly context: DayContext } | null = null;
  private router: TrafficRouter | null = null;
  private access: { readonly frame: TrafficFrame; readonly zones: readonly ZoneAccess[] } | null =
    null;

  constructor(
    state: CitySimState,
    day: TrafficDayProgress,
    externalTrips: () => readonly ExternalTrip[],
    config: BalanceConfig,
  ) {
    this.state = state;
    this.day = day;
    this.externalTrips = externalTrips;
    this.config = config;
  }

  /** 按当前的城市和通行时间算一个结果；中途有变化就从头再算，返回时一定和当前的城市一致。 */
  compute<Result>(work: (frame: TrafficFrame) => TrafficSteps<Result>): TrafficSteps<Result> {
    return repeatUntilCurrent(() => {
      const versions = new CityVersions(this.state, this.config);
      return { steps: this.workOn(versions, work), isCurrent: versions.isCurrent };
    });
  }

  /** 各大区的门口和代表节点之间的路；表和通行时间没变时复用上次的结果。 */
  *prepareAccess(frame: TrafficFrame): TrafficSteps<readonly ZoneAccess[]> {
    const { context, router } = frame;
    const known = this.access;
    if (known?.frame.context === context && known.frame.router === router) return known.zones;
    const zones = yield* prepareZoneAccess(context, router);
    this.access = { frame, zones };
    return zones;
  }

  private *workOn<Result>(
    versions: CityVersions,
    work: (frame: TrafficFrame) => TrafficSteps<Result>,
  ): TrafficSteps<Result> {
    if (!this.known?.versions.isCurrent()) {
      const { state, day, config } = this;
      const context = yield* prepareDayContext(state, day, this.externalTrips(), config);
      this.known = { versions, context };
    }
    const costs = yield* this.prepareCosts();
    if (this.router?.costs !== costs) {
      yield;
      this.router = new TrafficRouter(costs);
      yield;
    }
    return yield* work({ context: this.known.context, router: this.router });
  }

  /** 当前这一轮的通行时间；路网变了就先把负荷对到新的路段上。 */
  private *prepareCosts(): TrafficSteps<TrafficCosts> {
    const { state, day, config } = this;
    const network = getTrafficNetwork(state, config);
    day.placed = yield* prepareAlignedLoads(day.placed, network);
    day.costBasis = yield* prepareAlignedLoads(day.costBasis, network);
    return yield* prepareTrafficCosts(state, network, day.costBasis, config);
  }
}
