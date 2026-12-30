/** 换岗：屈才的人找更对口的岗位，通勤太远的人找近一点的；每栋住宅每天轮到一次，可以分片做。 */

import type { SyncBuilding } from '@city-link/protocol';
import type { JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { hourSlotMask, listBuildingsInSlots } from './day-slots';
import {
  acquireEmpOpenStarBuf,
  acquirePathBuffers,
  buildEmployerSpatialIndexAndSeeds,
  computeEmployerOpenByStarIntoBuf,
  consumeEmployerOpenSlot,
  getCachedZeroOpenTierMask,
  recordOpenTierMaskCache,
  resolveNearestOpenEmployerForTier,
} from './employer-openings';
import type { EmployerSpatialIndex } from './employer-openings';
import { clampInt, floorDiv, mulDivCeil } from './fixed-math';
import { groupJobRows, mergeAndSortJobAssignments } from './job-rows';
import type { JobRowGroups } from './job-rows';
import { canResidentsMove } from './population-move';
import {
  ensureRoadGraphFresh,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  getJobAssignmentsCache,
  hasStateRewardBuilding,
  i32At,
  lookupBuildingDenseSlot,
  ROAD_DIST_INF,
  runMultiSourceRoadDijkstra,
  u8At,
} from './sim-helpers';
import type {
  BuildingDenseIndex,
  RoadContact,
  RoadMultiSourceResult,
  RoadMultiSourceSeed,
} from './sim-helpers';
import type { CitySimState } from './sim-state';

/** 换岗汇总结果。 */
export interface DailyJobSwitchSummary {
  readonly switchedUnderemployed: number;
  readonly switchedLongCommute: number;
}

const NO_SWITCH: DailyJobSwitchSummary = { switchedUnderemployed: 0, switchedLongCommute: 0 };
const TIER_COUNT = 4;

/** 分片换岗的会话：先逐档算最短路，再逐栋住宅换岗，最后合并分配表。 */
export interface JobSwitchSession {
  readonly state: CitySimState;
  readonly config: BalanceConfig;
  readonly index: BuildingDenseIndex;
  readonly empIndex: EmployerSpatialIndex;
  readonly seedsByTier: readonly (readonly RoadMultiSourceSeed[])[];
  readonly houses: readonly SyncBuilding[];
  readonly rowsByHome: JobRowGroups;
  /** 要算最短路的岗位档，一档占一位。 */
  readonly activeTierMask: number;
  readonly paths: (RoadMultiSourceResult | null)[];
  nextTier: number;
  nextHouse: number;
  switchedUnderemployed: number;
  switchedLongCommute: number;
}

/** 正在换岗的一栋住宅。 */
interface SwitchingHouse {
  readonly session: JobSwitchSession;
  readonly home: SyncBuilding;
  readonly homeContact: RoadContact;
  readonly employerIds: Set<number>;
}

/** 按档次找到的新岗位；`commuteMinutes` 是估出来的通勤分钟数。 */
interface SwitchTarget {
  readonly employerId: number;
  readonly empSlot: number;
  readonly tier: number;
  readonly commuteMinutes: number;
}

function findTarget(
  { session, home, homeContact }: SwitchingHouse,
  tier: number,
): SwitchTarget | undefined {
  const { empId, empSlot, dist } = resolveNearestOpenEmployerForTier(
    session.empIndex,
    session.paths[tier] ?? null,
    { res: home, resContact: homeContact, tier, indOnly: false },
  );
  if (empId < 0 || empSlot < 0) return undefined;
  const commuteMinutes = Math.max(1, floorDiv(dist * 80, 100));
  return { employerId: empId, empSlot, tier, commuteMinutes };
}

/** 把一行里愿意换的人挪到新岗位，返回挪了多少人。 */
function moveToTarget(
  { session, employerIds }: SwitchingHouse,
  row: JobAssignmentRow,
  target: SwitchTarget,
  willing: number,
): number {
  const { state, empIndex, config } = session;
  if (target.employerId === row.employerId) return 0;
  const isNewEmployer = !employerIds.has(target.employerId);
  if (isNewEmployer && employerIds.size >= config.growth.maxEmployersPerResidential) return 0;
  const open = i32At(empIndex.openBySlotStar, (target.empSlot << 2) + target.tier);
  if (open <= 0) return 0;

  const count = Math.min(willing, open);
  consumeEmployerOpenSlot(empIndex, target.empSlot, target.tier, count);
  row.count -= count;
  employerIds.add(target.employerId);
  state.jobAssignments.push({
    residentialId: row.residentialId,
    employerId: target.employerId,
    edu: row.edu,
    count,
    transitRatioBps: 0,
    commuteMinutes: target.commuteMinutes,
  });
  return count;
}

function countWilling(row: JobAssignmentRow, shareBps: number): number {
  return Math.min(row.count, mulDivCeil(row.count, shareBps, BPS_SCALE));
}

/** 屈才的人从自己学历对口的档位往下找，到比现在高一档为止。 */
function switchUnderemployed(
  house: SwitchingHouse,
  row: JobAssignmentRow,
  employerStars: number,
): number {
  const willing = countWilling(row, house.session.config.growth.dailyJobSwitchUnderemployedBps);
  if (willing <= 0) return 0;
  for (let tier = row.edu; tier >= employerStars; tier--) {
    const target = findTarget(house, tier);
    const moved = target ? moveToTarget(house, row, target, willing) : 0;
    if (moved > 0) return moved;
  }
  return 0;
}

/** 通勤太远的人找同一档、更近的岗位。 */
function switchLongCommute(
  house: SwitchingHouse,
  row: JobAssignmentRow,
  employerStars: number,
): number {
  const { growth } = house.session.config;
  if (row.commuteMinutes <= growth.longCommuteThresholdMinutes) return 0;
  const willing = countWilling(row, growth.dailyJobSwitchLongCommuteBps);
  if (willing <= 0) return 0;
  const target = findTarget(house, clampInt(employerStars - 1, 0, row.edu));
  if (!target || target.commuteMinutes >= row.commuteMinutes) return 0;
  return moveToTarget(house, row, target, willing);
}

/** 一组同事先看屈不屈才，剩下的人再看通勤远不远。 */
function switchRow(house: SwitchingHouse, row: JobAssignmentRow): void {
  const { session } = house;
  const employer = session.index.all[lookupBuildingDenseSlot(session.index, row.employerId)];
  if (!employer) return;
  if (row.edu >= employer.stars) {
    session.switchedUnderemployed += switchUnderemployed(house, row, employer.stars);
  }
  session.switchedLongCommute += switchLongCommute(house, row, employer.stars);
}

function switchJobsOfHouse(session: JobSwitchSession, home: SyncBuilding): void {
  const { state, index, empIndex } = session;
  const rows = session.rowsByHome.get(home.id);
  if (!rows || !canResidentsMove(home)) return;
  const homeSlot = lookupBuildingDenseSlot(index, home.id);
  const homeContact = getCachedBuildingRoadContact(state, index, homeSlot, empIndex.lookup);
  if (!homeContact) return;
  const employerIds = new Set(rows.map((row) => row.employerId));
  const house: SwitchingHouse = { session, home, homeContact, employerIds };
  for (const row of rows) switchRow(house, row);
}

/** 轮到的住宅里有人想换、又真的有空岗的档位，以及每家公司每档的空岗数。 */
function findOpenTiers(
  state: CitySimState,
  index: BuildingDenseIndex,
  slotMask: number,
  config: BalanceConfig,
): { readonly activeTierMask: number; readonly openBySlotStar: Int32Array } {
  const openBySlotStar = acquireEmpOpenStarBuf(index.count);
  const jobCache = getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes);
  let wantedTierMask = 0;
  for (let slot = 0; slot < jobCache.slot24NeededTiersMask.length; slot++) {
    if ((slotMask & (1 << slot)) !== 0) {
      wantedTierMask |= u8At(jobCache.slot24NeededTiersMask, slot);
    }
  }
  const hasVocational = hasStateRewardBuilding(state, 'vocational_college');
  if (
    (wantedTierMask & index.nonZeroJobStarMask) === 0 ||
    getCachedZeroOpenTierMask(state, index, hasVocational)
  ) {
    return { activeTierMask: 0, openBySlotStar };
  }
  const openTierMask = computeEmployerOpenByStarIntoBuf(
    index,
    jobCache.empAssignedEdu,
    openBySlotStar,
    hasVocational,
  );
  recordOpenTierMaskCache(state, index, hasVocational, openTierMask);
  return { activeTierMask: wantedTierMask & openTierMask, openBySlotStar };
}

/** 准备换岗：截至 `hourSlot` 的 `hours` 个小时里轮到的住宅；没人想换或没有空岗时返回 null。 */
export function beginDailyJobSwitch(
  state: CitySimState,
  hourSlot: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  hours = 1,
): JobSwitchSession | null {
  if (state.jobAssignments.length === 0) return null;
  const index = getBuildingDenseIndex(state);
  const slotMask = hourSlotMask(hourSlot, hours, config.time.calendar.gameHoursPerDay);
  const houses = listBuildingsInSlots(index.residentials, index.resBySlot24, slotMask);
  if (houses.length === 0) return null;
  const { activeTierMask, openBySlotStar } = findOpenTiers(state, index, slotMask, config);
  if (activeTierMask === 0) return null;

  ensureRoadGraphFresh(state, config);
  const { empIndex, seedsByTier } = buildEmployerSpatialIndexAndSeeds(
    state,
    index,
    getCachedRoadTileGraphLookup(state),
    openBySlotStar,
    hasStateRewardBuilding(state, 'vocational_college'),
  );
  const homeIds = new Set(houses.map(({ id }) => id));
  return {
    state,
    config,
    index,
    empIndex,
    seedsByTier,
    houses,
    rowsByHome: groupJobRows(state.jobAssignments, ({ residentialId }) =>
      homeIds.has(residentialId) ? residentialId : undefined,
    ),
    activeTierMask,
    paths: [null, null, null, null],
    nextTier: 0,
    nextHouse: 0,
    ...NO_SWITCH,
  };
}

function runTierPath(session: JobSwitchSession, tier: number): void {
  if ((session.activeTierMask & (1 << tier)) === 0) return;
  const { roadGraph } = session.state;
  session.paths[tier] = runMultiSourceRoadDijkstra(
    roadGraph,
    session.seedsByTier[tier] ?? [],
    ROAD_DIST_INF - 1,
    acquirePathBuffers(tier, roadGraph.nodeCount),
  );
}

function mergeSwitchedRows({
  state,
  switchedUnderemployed,
  switchedLongCommute,
}: JobSwitchSession): void {
  if (switchedUnderemployed + switchedLongCommute === 0) return;
  state.jobAssignments = mergeAndSortJobAssignments(state.jobAssignments);
  state.jobAssignmentsVersion += 1;
}

/** 做一片换岗：一档最短路，或最多 `maxHouses` 栋住宅；全部做完时合并分配表并返回 true。 */
export function runJobSwitchSlice(session: JobSwitchSession, maxHouses: number): boolean {
  if (session.nextTier < TIER_COUNT) {
    runTierPath(session, session.nextTier);
    session.nextTier += 1;
    return false;
  }
  const end = Math.min(session.houses.length, session.nextHouse + maxHouses);
  for (; session.nextHouse < end; session.nextHouse++) {
    const home = session.houses[session.nextHouse];
    if (home) switchJobsOfHouse(session, home);
  }
  if (session.nextHouse < session.houses.length) return false;
  mergeSwitchedRows(session);
  return true;
}

/**
 * 每日按 `residential.id % 24 === hourSlot` 轮转执行屈才换岗（15%）与长通勤换岗（>45 分钟，20%）。
 */
export function stepDailyJobSwitch(
  state: CitySimState,
  hourSlot: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): DailyJobSwitchSummary {
  const session = beginDailyJobSwitch(state, hourSlot, config);
  if (!session) return NO_SWITCH;
  while (!runJobSwitchSlice(session, session.houses.length));
  const { switchedUnderemployed, switchedLongCommute } = session;
  return { switchedUnderemployed, switchedLongCommute };
}
