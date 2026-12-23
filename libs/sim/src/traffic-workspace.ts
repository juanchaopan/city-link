/** 分配途中反复用到、可以随时重算的东西：当天的表、当前的通行时间和两个找路的对象。 */

import type { BalanceConfig } from './config/types';
import type { CitySimState } from './sim-state';
import { getTrafficCosts } from './traffic-costs';
import type { TrafficCosts } from './traffic-costs';
import { DayContext } from './traffic-day-context';
import type { ExternalTrip } from './traffic-inputs';
import { alignLoads } from './traffic-loads';
import { getTrafficNetwork } from './traffic-network';
import type { TrafficDoor } from './traffic-places';
import { TrafficSearch } from './traffic-search';
import type { TrafficDayProgress } from './traffic-state';

/** 分很多步做的工作；每次 `yield` 都可以停下。 */
export type TrafficSteps<Result = void> = Generator<undefined, Result>;

/** 一次找路的起点。 */
interface SearchStart {
  /** 现在从哪里出发：节点编号或路面格，由 `begin` 解释；没有起点时为 -1。 */
  readonly locate: (context: DayContext) => number;
  readonly begin: (search: TrafficSearch, origin: number) => void;
}

/** 一座城某一天的分配工作台。 */
export class TrafficWorkspace {
  readonly state: CitySimState;
  readonly day: TrafficDayProgress;
  readonly config: BalanceConfig;
  private readonly externalTrips: () => readonly ExternalTrip[];
  private context: DayContext | null = null;
  private citySearch: TrafficSearch | null = null;
  private zoneSearch: TrafficSearch | null = null;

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

  /** 当前的表；城里有变化后重新推。 */
  getContext(): DayContext {
    if (!this.context || this.context.isStale()) {
      this.context = new DayContext(this.state, this.day, this.externalTrips(), this.config);
    }
    return this.context;
  }

  /** 当前这一轮的通行时间；路网变了就先把负荷对到新的路段上。 */
  getCosts(): TrafficCosts {
    const { state, day, config } = this;
    const network = getTrafficNetwork(state, config);
    day.placed = alignLoads(day.placed, network);
    day.costBasis = alignLoads(day.costBasis, network);
    return getTrafficCosts(state, network, day.costBasis, config);
  }

  /** 在全城找路，中途路网、通行时间或起点变了就重新找；没有起点时返回 null。 */
  *searchCity({ locate, begin }: SearchStart): TrafficSteps<TrafficSearch | null> {
    for (;;) {
      const costs = this.getCosts();
      const origin = locate(this.getContext());
      if (origin < 0) return null;
      if (this.citySearch?.costs !== costs) this.citySearch = new TrafficSearch(costs);
      const search = this.citySearch;
      begin(search, origin);
      let isDone = search.runBatch();
      let isCurrent = true;
      while (!isDone && isCurrent) {
        yield;
        isCurrent = this.getCosts() === costs && locate(this.getContext()) === origin;
        isDone = isCurrent && search.runBatch();
      }
      if (isDone) return search;
    }
  }

  /** 从一个门口在全城找路。 */
  searchCityFrom(
    locateDoor: (context: DayContext) => TrafficDoor,
  ): TrafficSteps<TrafficSearch | null> {
    return this.searchCity({
      locate: (context) => locateDoor(context).tile,
      begin: (search, tile) => {
        search.beginAtTile(tile, null);
      },
    });
  }

  /** 从一个门口在它所在的大区里找路；范围小，一次做完。 */
  searchZone({ tile, zone }: TrafficDoor): TrafficSearch {
    const costs = this.getCosts();
    if (this.zoneSearch?.costs !== costs) this.zoneSearch = new TrafficSearch(costs);
    this.zoneSearch.beginAtTile(tile, zone);
    this.zoneSearch.runAll();
    return this.zoneSearch;
  }
}
