/**
 * 把一天的车次逐小时放上路网。
 *
 * 每个小时先做几个大区的跨区车流，再做这个小时的住宅，最后收尾；每满一轮更新一次通行时间。
 * 每做完一个大区、一栋住宅或一次收尾才写一次状态，所以在哪里停下、存档或读档，最后的结果都相同。
 */

import type { BalanceConfig } from './config/types';
import { ceilDiv, floorDiv } from './fixed-math';
import type { CitySimState } from './sim-state';
import { DayPlan } from './traffic-day-plan';
import { assignHome } from './traffic-home-task';
import type { ExternalTrip } from './traffic-inputs';
import { addArcLoad, scaleToFullDay } from './traffic-loads';
import { relateDoors } from './traffic-places';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';
import type { TrafficDayProgress } from './traffic-state';
import { TrafficWorkspace } from './traffic-workspace';
import type { TrafficSteps } from './traffic-workspace';
import { assignZone } from './traffic-zone-task';
import { accumulateRidership, placeBusLoads } from './transit-ridership';

/** 一批外来车的路；没有路时为空。 */
interface ExternalLoad {
  readonly arcCodes: readonly number[];
  readonly trips: number;
}

/** 这一小时要从门口到门口找路的外来车；全天按排列的先后分摊到各小时。 */
function* routeExternalTrips(
  workspace: TrafficWorkspace,
  hoursPerDay: number,
): TrafficSteps<ExternalLoad[]> {
  const { inputs, centers } = workspace.getContext();
  const loads: ExternalLoad[] = [];
  for (const [i, { from, to, trips }] of inputs.externalRoutes.entries()) {
    if (i % hoursPerDay !== workspace.day.localHour) continue;
    if (relateDoors(from.door, to.door, centers) !== 'direct') continue;
    const search = yield* workspace.searchCityFrom(() => from.door);
    loads.push({ arcCodes: search?.routeTo(to.door.tile)?.arcCodes ?? [], trips });
  }
  return loads;
}

function placeExternalLoads(day: TrafficDayProgress, loads: readonly ExternalLoad[]): void {
  for (const { arcCodes, trips } of loads) {
    for (const arcCode of arcCodes) addArcLoad(day.placed, arcCode, trips);
    if (arcCodes.length > 0) day.routedTrips += trips;
    else day.unroutedTrips += trips;
  }
}

/** 一座城的交通分配；只留可以随时重算的中间结果，要存的进度都在 `state.traffic` 里。 */
export class TrafficAssigner {
  private readonly config: BalanceConfig;
  private readonly getExternalTrips: (state: CitySimState) => readonly ExternalTrip[];
  private readonly rounds: number;
  private readonly hoursPerDay: number;
  private readonly hoursPerRound: number;
  private readonly zonesPerHour: number;
  private workspace: TrafficWorkspace | null = null;
  private job: {
    readonly state: CitySimState;
    readonly gameHour: number;
    readonly steps: TrafficSteps;
  } | null = null;

  constructor(
    config: BalanceConfig,
    getExternalTrips: (state: CitySimState) => readonly ExternalTrip[] = () => [],
  ) {
    this.config = config;
    this.getExternalTrips = getExternalTrips;
    this.rounds = config.traffic.dailyAssignmentIterations;
    this.hoursPerDay = config.time.calendar.gameHoursPerDay;
    this.hoursPerRound = floorDiv(this.hoursPerDay, this.rounds);
    this.zonesPerHour = ceilDiv(TRAFFIC_ZONE_COUNT, this.hoursPerRound);
  }

  /** 做完到某个游戏小时为止的分配；每次至少推进一步，没有时间就停下，返回是否已做完。 */
  run(state: CitySimState, gameHour: number, hasTime: () => boolean): boolean {
    if (this.job?.state !== state || this.job.gameHour !== gameHour) {
      this.job = { state, gameHour, steps: this.advanceTo(state, gameHour) };
    }
    const { steps } = this.job;
    do {
      if (steps.next().done) {
        this.job = null;
        return true;
      }
    } while (hasTime());
    return false;
  }

  private *advanceTo(state: CitySimState, gameHour: number): TrafficSteps {
    const dayIndex = floorDiv(gameHour, this.hoursPerDay);
    const hour = gameHour - dayIndex * this.hoursPerDay;
    const previous = state.traffic.day;
    if (!previous && hour !== 0) return;
    if (!previous || previous.dayIndex < dayIndex) {
      if (previous) yield* this.runHours(state, previous, this.hoursPerDay);
      yield* this.startDay(state, dayIndex);
    }
    const { day } = state.traffic;
    if (day?.dayIndex === dayIndex) yield* this.runHours(state, day, hour + 1);
  }

  private *startDay(state: CitySimState, dayIndex: number): TrafficSteps {
    const makePlan = (): DayPlan => new DayPlan(state, this.getExternalTrips(state), this.config);
    let plan = makePlan();
    let steps = plan.steps();
    while (!steps.next().done) {
      yield;
      if (!plan.isStale()) continue;
      plan = makePlan();
      steps = plan.steps();
    }
    plan.commit(dayIndex);
    yield;
  }

  private *runHours(state: CitySimState, day: TrafficDayProgress, endHour: number): TrafficSteps {
    if (this.workspace?.state !== state || this.workspace.day !== day) {
      const externalTrips = (): readonly ExternalTrip[] => this.getExternalTrips(state);
      this.workspace = new TrafficWorkspace(state, day, externalTrips, this.config);
    }
    const { workspace } = this;
    while (day.localHour < endHour) {
      yield* this.assignZones(workspace);
      yield* this.assignHomes(workspace);
      yield* this.finishHour(workspace);
    }
  }

  private *assignZones(workspace: TrafficWorkspace): TrafficSteps {
    const { day } = workspace;
    const hourOfRound = day.localHour % this.hoursPerRound;
    const endZone = Math.min(TRAFFIC_ZONE_COUNT, (hourOfRound + 1) * this.zonesPerHour);
    while (day.completedZones < endZone) {
      const hasWorked = yield* assignZone(workspace, day.completedZones, this.rounds);
      day.completedZones += 1;
      if (hasWorked) yield;
    }
  }

  private *assignHomes(workspace: TrafficWorkspace): TrafficSteps {
    const { day } = workspace;
    for (;;) {
      const { index } = workspace.getContext().inputs.places;
      const homes = index.resBySlot24[day.localHour] ?? [];
      const home = homes.find(({ id }) => id > day.localResidentialId);
      if (!home) return;
      const hasWorked = yield* assignHome(workspace, home.id);
      day.localResidentialId = home.id;
      if (hasWorked) yield;
    }
  }

  /** 收尾：放上这一小时的外来车；满一轮时再放公交车，并更新下一轮的通行时间。 */
  private *finishHour(workspace: TrafficWorkspace): TrafficSteps {
    const { day, config, state } = workspace;
    const isRoundEnd = (day.localHour + 1) % this.hoursPerRound === 0;
    for (;;) {
      const costs = workspace.getCosts();
      const context = workspace.getContext();
      const externalLoads = yield* routeExternalTrips(workspace, this.hoursPerDay);
      const ridership = isRoundEnd
        ? yield* accumulateRidership(context.service, state.jobAssignments)
        : null;
      // 中途城里变了就重新算，免得把车次加到已经换了编号的路段上
      if (workspace.getCosts() !== costs || workspace.getContext() !== context) continue;
      placeExternalLoads(day, externalLoads);
      if (ridership) {
        const round = { index: day.completedRounds, count: this.rounds };
        placeBusLoads(day.placed, costs.network, ridership, round, config);
      }
      break;
    }
    if (isRoundEnd) {
      day.completedRounds += 1;
      day.completedZones = 0;
      day.costBasis = scaleToFullDay(day.placed, day.completedRounds, this.rounds);
    }
    day.localHour += 1;
    day.localResidentialId = 0;
    yield;
  }
}
