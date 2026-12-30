/**
 * 三段升学：没上学 → 小学 → 中学 → 大学，受全城上限约束，可以一次算很多个小时。
 */

import type { SyncBuilding } from '@city-link/protocol';
import type { JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { floorDiv, mulDivFloor } from './fixed-math';
import { groupJobRows, mergeAndSortJobAssignments } from './job-rows';
import { canResidentsMove } from './population-move';
import { ensureServiceCoverageFresh } from './service-coverage';
import {
  apportionLargestRemainder,
  atZero,
  getBuildingDenseIndex,
  hasStateRewardBuilding,
} from './sim-helpers';
import type { BuildingDenseIndex } from './sim-helpers';
import { BUILDING_SERVICE_FLAG } from './sim-state';
import type { CitySimState } from './sim-state';

/** 升学三段推进汇总结果。 */
export interface EducationAdvanceSummary {
  readonly toElementary: number;
  readonly toMiddle: number;
  readonly toUniversity: number;
}

const NO_ADVANCE: EducationAdvanceSummary = { toElementary: 0, toMiddle: 0, toUniversity: 0 };

/** 连乘时比例的精度是万分比的多少倍：一小时的比例能准确表示，乘上全城人数也不超出安全整数。 */
const SHARE_PRECISION = 100_000;
const SHARE_SCALE = BPS_SCALE * SHARE_PRECISION;

/** 一段升学：谁能升、每小时升多少、升完以后全城这个学历以上最多占多少。 */
interface AdvanceStage {
  readonly fromEdu: number;
  readonly rateBps: number;
  readonly capBps: number;
  readonly houses: readonly SyncBuilding[];
}

/** 一次推进共用的城市数据。 */
interface AdvancePass {
  readonly state: CitySimState;
  readonly index: BuildingDenseIndex;
  readonly totalPopulation: number;
  readonly hours: number;
}

/** 先升没有工作的人；不够时有工作的人也升，工作照旧，分配表里拆出一行新学历。 */
function splitJobRowsOnAdvance(
  state: CitySimState,
  advance: {
    readonly toEdu: number;
    readonly count: number;
    readonly residentsBefore: number;
  },
  houseRows: readonly JobAssignmentRow[],
): void {
  const rows = [...houseRows].sort((a, c) => a.employerId - c.employerId);
  const assigned = rows.reduce((sum, row) => sum + row.count, 0);
  const idle = Math.max(0, advance.residentsBefore - assigned);
  const fromAssigned = Math.min(assigned, Math.max(0, advance.count - idle));
  if (fromAssigned <= 0) return;
  const cuts = apportionLargestRemainder(
    fromAssigned,
    rows.map((row) => row.count),
  );
  rows.forEach((row, i) => {
    const count = Math.min(row.count, atZero(cuts, i));
    if (count <= 0) return;
    row.count -= count;
    state.jobAssignments.push({ ...row, edu: advance.toEdu, count });
  });
}

function countResidentsAtOrAbove({ residentials }: BuildingDenseIndex, minEdu: number): number {
  let count = 0;
  for (const b of residentials) {
    for (let edu = minEdu; edu < 4; edu++) count += atZero(b.residentsByEdu, edu);
  }
  return count;
}

/** 每小时升 `rateBps` 的比例，连乘 `hours` 次以后一共升上去的比例（分母是 `SHARE_SCALE`）。 */
function compoundAdvanceShare(rateBps: number, hours: number): number {
  let remaining = SHARE_SCALE;
  for (let hour = 0; hour < hours && remaining > 0; hour++) {
    remaining = mulDivFloor(remaining, BPS_SCALE - rateBps, BPS_SCALE);
  }
  return SHARE_SCALE - remaining;
}

/** 该升的人数；不足 1 人的零头按小时错开进位，人少的城市也升得上去。 */
function countDesiredAdvance(eligible: number, share: number, simHourCount: number): number {
  const product = eligible * share;
  const whole = floorDiv(product, SHARE_SCALE);
  const remainder = product - whole * SHARE_SCALE;
  const phase = ((simHourCount * 6_181) % BPS_SCALE) * SHARE_PRECISION;
  return remainder > 0 && phase < remainder ? whole + 1 : whole;
}

function advanceHouses(
  state: CitySimState,
  { houses, fromEdu }: AdvanceStage,
  countByHouse: readonly number[],
): number {
  const rowsByHome = groupJobRows(state.jobAssignments, ({ edu, residentialId }) =>
    edu === fromEdu ? residentialId : undefined,
  );
  const toEdu = fromEdu + 1;
  let advanced = 0;
  houses.forEach((b, i) => {
    const residentsBefore = atZero(b.residentsByEdu, fromEdu);
    const count = Math.min(atZero(countByHouse, i), residentsBefore);
    if (count <= 0) return;
    b.residentsByEdu[fromEdu] = residentsBefore - count;
    b.residentsByEdu[toEdu] = atZero(b.residentsByEdu, toEdu) + count;
    splitJobRowsOnAdvance(state, { toEdu, count, residentsBefore }, rowsByHome.get(b.id) ?? []);
    advanced += count;
  });
  return advanced;
}

function advanceStage(
  { state, index, totalPopulation, hours }: AdvancePass,
  stage: AdvanceStage,
): number {
  const { fromEdu, rateBps, capBps, houses } = stage;
  if (houses.length === 0 || rateBps <= 0) return 0;
  const headroom =
    mulDivFloor(totalPopulation, capBps, BPS_SCALE) - countResidentsAtOrAbove(index, fromEdu + 1);
  if (headroom <= 0) return 0;
  const weights = houses.map((b) => atZero(b.residentsByEdu, fromEdu));
  const eligible = weights.reduce((sum, count) => sum + count, 0);
  const share = compoundAdvanceShare(rateBps, hours);
  const count = Math.min(countDesiredAdvance(eligible, share, state.simHourCount), headroom);
  if (count <= 0) return 0;
  return advanceHouses(state, stage, apportionLargestRemainder(count, weights));
}

/** 三段升学的比例、上限和各自能升的住宅：前两段要在学校旁边，大学一座管全城。 */
function describeStages(
  state: CitySimState,
  houses: readonly SyncBuilding[],
  config: BalanceConfig,
): readonly [AdvanceStage, AdvanceStage, AdvanceStage] {
  const { educationAdvanceRateBps: rates, educationCapBps: caps } = config.growth;
  const middleKey = hasStateRewardBuilding(state, 'library', config)
    ? 'middleWithLibrary'
    : 'middle';
  const hasUniversity = hasStateRewardBuilding(state, 'university', config);
  const isNear = (b: SyncBuilding, flag: number): boolean =>
    ((state.buildingServiceFlags.get(b.id) ?? 0) & flag) !== 0;
  const nearElementary = houses.filter((b) => isNear(b, BUILDING_SERVICE_FLAG.ELEMENTARY));
  const nearBoth = nearElementary.filter((b) => isNear(b, BUILDING_SERVICE_FLAG.MIDDLE));
  return [
    { fromEdu: 0, rateBps: rates.elementary, capBps: caps.elementary, houses: nearElementary },
    { fromEdu: 1, rateBps: rates[middleKey], capBps: caps[middleKey], houses: nearBoth },
    {
      fromEdu: 2,
      rateBps: rates.university,
      capBps: caps.university,
      houses: hasUniversity ? houses : [],
    },
  ];
}

/**
 * 严格按「没上学→小学→中学→大学」三段顺序推进学历，受全城上限约束并用最大余数法按住宅 ID 分配。
 *
 * 比例按小时算，`hours` 大于 1 时每一段连乘这么多次，后一段用前一段升完的人数。
 */
export function stepEducationAdvance(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  hours = 1,
): EducationAdvanceSummary {
  ensureServiceCoverageFresh(state, config);
  const index = getBuildingDenseIndex(state);
  const houses = index.residentials.filter(canResidentsMove);
  const totalPopulation = houses.reduce(
    (sum, { residentsByEdu: [r0, r1, r2, r3] }) => sum + r0 + r1 + r2 + r3,
    0,
  );
  if (totalPopulation <= 0) return NO_ADVANCE;

  const pass: AdvancePass = { state, index, totalPopulation, hours };
  const [elementary, middle, university] = describeStages(state, houses, config);
  const summary = {
    toElementary: advanceStage(pass, elementary),
    toMiddle: advanceStage(pass, middle),
    toUniversity: advanceStage(pass, university),
  };
  if (summary.toElementary + summary.toMiddle + summary.toUniversity > 0) {
    state.jobAssignments = mergeAndSortJobAssignments(state.jobAssignments);
    state.jobAssignmentsVersion += 1;
  }
  return summary;
}
