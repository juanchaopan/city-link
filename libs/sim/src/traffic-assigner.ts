/**
 * 把一天的车次逐小时放上路网。
 *
 * 每个小时先做几个大区的跨区车流，再做这个小时的住宅，最后收尾；每满一轮更新一次通行时间。
 * 每做完一个大区、一栋住宅或一次收尾才写一次状态，所以在哪里停下、存档或读档，最后的结果都相同。
 */

import type { BalanceConfig } from './config/types';
import { ceilDiv, floorDiv } from './fixed-math';
import { getBuildingDenseIndex } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { prepareDayPlan } from './traffic-day-plan';
import { prepareDayResult } from './traffic-day-result';
import { assignHome, placeExternalTrips, routeExternalTrips } from './traffic-home-task';
import { CityVersions, prepareTrafficInputs } from './traffic-inputs';
import type { ExternalTrip } from './traffic-inputs';
import { placeRoutes, scaleToFullDay, shareOfRound } from './traffic-loads';
import type { RouteTrips } from './traffic-loads';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';
import type { TrafficDayProgress } from './traffic-state';
import { repeatUntilCurrent } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';
import { TrafficWorkspace } from './traffic-workspace';
import { assignZone } from './traffic-zone-task';
import { buildTradeFreightExternalTrips } from './trade-traffic';
import type { BorderPortTileLookup } from './trade-traffic';
import { routeBuses } from './transit-ridership';

/** 这个小时还没做的下一栋住宅的编号；都做完时返回 undefined。 */
function findNextHomeId({ state, day }: TrafficWorkspace): number | undefined {
  const homes = getBuildingDenseIndex(state).resBySlot24[day.localHour] ?? [];
  return homes.find(({ id }) => id > day.localResidentialId)?.id;
}

/** 发布已经做完的一天，之后等下一个第 0 小时再开始新的一天。 */
function* publishDay(state: CitySimState, config: BalanceConfig): TrafficSteps {
  const result = yield* repeatUntilCurrent(() => ({
    steps: (function* () {
      const inputs = yield* prepareTrafficInputs(state, [], config);
      return yield* prepareDayResult(state, inputs, config);
    })(),
    isCurrent: new CityVersions(state, config).isCurrent,
  }));
  result.commit(null);
}

/** 一座城的交通分配；只留可以随时重算的中间结果，要存的进度都在 `state.traffic` 里。 */
export class TrafficAssigner {
  private readonly config: BalanceConfig;
  private readonly getExternalTrips: (state: CitySimState) => readonly ExternalTrip[];
  private readonly getBorderPortTiles:
    ((state: CitySimState) => BorderPortTileLookup | undefined) | undefined;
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
    getBorderPortTiles?: (state: CitySimState) => BorderPortTileLookup | undefined,
  ) {
    this.config = config;
    this.getExternalTrips = getExternalTrips;
    this.getBorderPortTiles = getBorderPortTiles;
    this.rounds = config.traffic.dailyAssignmentIterations;
    this.hoursPerDay = config.time.calendar.gameHoursPerDay;
    this.hoursPerRound = floorDiv(this.hoursPerDay, this.rounds);
    this.zonesPerHour = ceilDiv(TRAFFIC_ZONE_COUNT, this.hoursPerRound);
  }

  private collectExternalTrips(state: CitySimState): readonly ExternalTrip[] {
    const base = this.getExternalTrips(state);
    const freight = buildTradeFreightExternalTrips(
      state,
      this.getBorderPortTiles?.(state),
      this.config,
    );
    if (freight.length === 0) return base;
    if (base.length === 0) return freight;
    return [...base, ...freight];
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

  /**
   * 按城里现在的样子把第 `dayIndex` 天从头做完并马上发布，当作已经过去的一天。
   *
   * 做到一半的那天不要了；发布以后等下一个第 0 小时再开始新的一天。
   */
  *redoPastDay(state: CitySimState, dayIndex: number): TrafficSteps {
    this.job = null;
    state.traffic = { published: state.traffic.published, day: null };
    yield* this.startDay(state, dayIndex);
    const { day } = state.traffic;
    if (day) yield* this.runHours(state, day, this.hoursPerDay);
    yield* publishDay(state, this.config);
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
    const plan = yield* repeatUntilCurrent(() => ({
      steps: prepareDayPlan(state, this.collectExternalTrips(state), this.config),
      isCurrent: new CityVersions(state, this.config).isCurrent,
    }));
    plan.commit(dayIndex);
    yield;
  }

  private *runHours(state: CitySimState, day: TrafficDayProgress, endHour: number): TrafficSteps {
    if (this.workspace?.state !== state || this.workspace.day !== day) {
      const externalTrips = (): readonly ExternalTrip[] => this.collectExternalTrips(state);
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
      if (hasWorked) yield;
    }
  }

  private *assignHomes(workspace: TrafficWorkspace): TrafficSteps {
    let homeId = findNextHomeId(workspace);
    while (homeId !== undefined) {
      yield* assignHome(workspace, homeId);
      yield;
      homeId = findNextHomeId(workspace);
    }
  }

  /** 收尾：放上这一小时的外来车；满一轮时再放公交车，并更新下一轮的通行时间。 */
  private *finishHour(workspace: TrafficWorkspace): TrafficSteps {
    const { day, config, state } = workspace;
    const { hoursPerDay, rounds } = this;
    const isRoundEnd = (day.localHour + 1) % this.hoursPerRound === 0;
    const { external, buses } = yield* workspace.compute(function* (frame) {
      const { context, router } = frame;
      return {
        external: yield* routeExternalTrips(frame, day.localHour, hoursPerDay),
        buses: isRoundEnd
          ? yield* routeBuses(context.service, state.jobAssignments, router.costs.network, config)
          : [],
      };
    });
    placeExternalTrips(day, external);
    if (isRoundEnd) {
      const share = (trips: number): number => shareOfRound(trips, day.completedRounds, rounds);
      const ofThisRound = ({ arcCodes, along, against }: RouteTrips): RouteTrips => ({
        arcCodes,
        along: share(along),
        against: share(against),
      });
      placeRoutes(day.placed, buses.map(ofThisRound));
      day.completedRounds += 1;
      day.completedZones = 0;
      day.costBasis = scaleToFullDay(day.placed, day.completedRounds, rounds);
    }
    day.localHour += 1;
    day.localResidentialId = 0;
    yield;
  }
}
