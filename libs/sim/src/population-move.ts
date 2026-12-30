/** 搬进搬出：住得还行的楼按比例填空房，“很差”的楼按比例搬走，可以一次算几个小时。 */

import type { SyncBuilding } from '@city-link/protocol';
import type { JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, mulDivCeil } from './fixed-math';
import { groupJobRows } from './job-rows';
import { getSatisfactionTier } from './satisfaction-sim';
import type { SatisfactionTier } from './satisfaction-sim';
import {
  apportionLargestRemainder,
  atZero,
  computeNewResidentEducationBps,
  getBuildingDenseIndex,
  hasStateRewardBuilding,
  i32At,
} from './sim-helpers';
import type { CitySimState } from './sim-state';

/** 一次搬进搬出的汇总结果。 */
export interface MoveInOutSummary {
  readonly movedIn: number;
  readonly movedOut: number;
  readonly netDelta: number;
}

type EduTuple = [number, number, number, number];

/** 一栋住得“很差”的楼和它现在的人数。 */
interface PoorHouse {
  readonly building: SyncBuilding;
  readonly population: number;
}

/** 楼里的人能不能搬进搬出：没建好的和正在搬空的不算。 */
export function canResidentsMove(b: SyncBuilding | undefined): b is SyncBuilding {
  return b !== undefined && b.status !== 'constructing' && b.status !== 'vacating';
}

function getMoveInRateBps(tier: SatisfactionTier, config: BalanceConfig): number {
  const { veryPoor, poor, neutral, good, veryGood } = config.growth.moveInRateBySatBps;
  return [veryPoor, poor, neutral, good, veryGood][tier] ?? 0;
}

/** `hours` 个小时里，每小时有 `rateBps` 的比例离开（向上取整），合计离开多少。 */
function countGoneInHours(count: number, rateBps: number, hours: number): number {
  let left = count;
  for (let hour = 0; hour < hours && left > 0 && rateBps > 0; hour++) {
    left -= Math.min(left, mulDivCeil(left, rateBps, BPS_SCALE));
  }
  return count - left;
}

function deductEmployedResidents(
  b: SyncBuilding,
  leaving: number,
  houseRows: readonly JobAssignmentRow[],
): void {
  const rows = [...houseRows].sort((a, c) => a.employerId - c.employerId || a.edu - c.edu);
  const cuts = apportionLargestRemainder(
    leaving,
    rows.map((row) => row.count),
  );
  rows.forEach((row, i) => {
    const cut = Math.min(row.count, atZero(cuts, i));
    if (cut <= 0) return;
    row.count -= cut;
    const edu = clampInt(row.edu, 0, 3);
    b.residentsByEdu[edu] = Math.max(0, atZero(b.residentsByEdu, edu) - cut);
  });
}

/** 先走没有工作的人，不够时再从有工作的人里按比例扣。 */
function removeResidents(
  b: SyncBuilding,
  leaving: number,
  houseRows: readonly JobAssignmentRow[],
): void {
  const idle: EduTuple = [...b.residentsByEdu];
  for (const row of houseRows) {
    const edu = clampInt(row.edu, 0, 3);
    idle[edu] = Math.max(0, atZero(idle, edu) - row.count);
  }
  const idleLeaving = Math.min(leaving, idle[0] + idle[1] + idle[2] + idle[3]);
  if (idleLeaving > 0) {
    const cuts = apportionLargestRemainder(idleLeaving, idle);
    for (let edu = 0; edu < 4; edu++) {
      b.residentsByEdu[edu] = Math.max(0, atZero(b.residentsByEdu, edu) - atZero(cuts, edu));
    }
  }
  if (leaving > idleLeaving) deductEmployedResidents(b, leaving - idleLeaving, houseRows);
}

function moveOutOfPoorHouses(
  state: CitySimState,
  poorHouses: readonly PoorHouse[],
  hours: number,
  config: BalanceConfig,
): number {
  if (poorHouses.length === 0) return 0;
  const poorIds = new Set(poorHouses.map(({ building }) => building.id));
  const rowsByHome = groupJobRows(state.jobAssignments, ({ residentialId }) =>
    poorIds.has(residentialId) ? residentialId : undefined,
  );
  let movedOut = 0;
  for (const { building, population } of poorHouses) {
    const leaving = countGoneInHours(population, config.growth.moveOutRateVeryPoorBps, hours);
    if (leaving <= 0) continue;
    removeResidents(building, leaving, rowsByHome.get(building.id) ?? []);
    movedOut += leaving;
  }
  if (movedOut > 0) {
    state.jobAssignments = state.jobAssignments.filter((row) => row.count > 0);
    state.jobAssignmentsVersion += 1;
  }
  return movedOut;
}

function moveIntoHouse(
  b: SyncBuilding,
  vacant: number,
  hourlyRateBps: number,
  params: { readonly hours: number; readonly eduDistBps: EduTuple },
): number {
  const entering = countGoneInHours(vacant, hourlyRateBps, params.hours);
  if (entering <= 0) return 0;
  const splits = apportionLargestRemainder(entering, params.eduDistBps);
  for (let edu = 0; edu < 4; edu++) {
    b.residentsByEdu[edu] = atZero(b.residentsByEdu, edu) + atZero(splits, edu);
  }
  return entering;
}

/**
 * 人口搬进搬出：满意度 ≥ 差按比例填空房，满意度“很差”按 8% 搬走（优先扣未分配）。
 *
 * 比例按小时算，`hours` 大于 1 时连乘这么多次；满意度在这几个小时里当作不变。
 */
export function stepPopulationMoveInOut(
  state: CitySimState,
  cityLevel: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  hours = 1,
): MoveInOutSummary {
  const index = getBuildingDenseIndex(state);
  const { densityMultipliers, lowDensityBasePerTile, satisfaction } = config.growth;
  const eduDistBps = computeNewResidentEducationBps(
    cityLevel - 1,
    hasStateRewardBuilding(state, 'talent_center'),
    config,
  );
  const poorHouses: PoorHouse[] = [];
  let movedIn = 0;
  for (let i = 0; i < index.residentialSlots.length; i++) {
    const slot = i32At(index.residentialSlots, i);
    const b = index.all[slot];
    if (!canResidentsMove(b)) continue;
    const [r0, r1, r2, r3] = b.residentsByEdu;
    const population = r0 + r1 + r2 + r3;
    const tier = getSatisfactionTier(
      index.runtimes[slot]?.satisfaction ?? satisfaction.baseScore,
      config,
    );
    if (tier === 0) {
      if (population > 0) poorHouses.push({ building: b, population });
      continue;
    }
    const capacity =
      b.width *
      b.depth *
      lowDensityBasePerTile.residentialResidents *
      densityMultipliers[b.density];
    if (population >= capacity) continue;
    movedIn += moveIntoHouse(b, capacity - population, getMoveInRateBps(tier, config), {
      hours,
      eduDistBps,
    });
  }
  const movedOut = moveOutOfPoorHouses(state, poorHouses, hours, config);
  return { movedIn, movedOut, netDelta: movedIn - movedOut };
}
