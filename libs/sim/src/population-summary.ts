/** 人口小卡和人口岗位视图用的只读汇总。 */

import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt } from './fixed-math';
import { atZero, getBuildingDenseIndex } from './sim-helpers';
import type { CitySimState } from './sim-state';

/** C3 人口小卡单星级“学历人数 vs 岗位数”明细。 */
export interface StarLaborBreakdown {
  readonly star: 1 | 2 | 3 | 4;
  readonly eduResidents: number;
  readonly jobs: number;
}

/** C3 人口小卡与 F4 人口岗位视图所需的完整只读汇总。 */
export interface CityPopulationSummary {
  readonly totalPopulation: number;
  readonly populationDelta1h: number;
  readonly residentsByEdu: [number, number, number, number];
  readonly starCap: number;
  readonly byStar: readonly StarLaborBreakdown[];
  readonly totalJobs: number;
  readonly filledJobs: number;
  readonly emptyJobs: number;
  readonly unemployedCount: number;
}

/**
 * 产出 C3 人口小卡与 F4 人口岗位视图所需的完整只读汇总。
 */
export function computeCityPopulationSummary(
  state: CitySimState,
  cityLevel: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  previousPopulation?: number,
): CityPopulationSummary {
  const index = getBuildingDenseIndex(state);
  const residentsByEdu: [number, number, number, number] = [0, 0, 0, 0];
  const jobsByStars: [number, number, number, number] = [0, 0, 0, 0];

  for (const b of index.residentials) {
    residentsByEdu[0] += b.residentsByEdu[0];
    residentsByEdu[1] += b.residentsByEdu[1];
    residentsByEdu[2] += b.residentsByEdu[2];
    residentsByEdu[3] += b.residentsByEdu[3];
  }
  for (const b of index.employers) {
    jobsByStars[0] += b.jobsByStars[0];
    jobsByStars[1] += b.jobsByStars[1];
    jobsByStars[2] += b.jobsByStars[2];
    jobsByStars[3] += b.jobsByStars[3];
  }

  let filledJobs = 0;
  for (const row of state.jobAssignments) {
    if (row.count > 0) filledJobs += row.count;
  }

  const totalPopulation =
    residentsByEdu[0] + residentsByEdu[1] + residentsByEdu[2] + residentsByEdu[3];
  const totalJobs = jobsByStars[0] + jobsByStars[1] + jobsByStars[2] + jobsByStars[3];
  const starCap = config.experience.resComStarCaps[clampInt(cityLevel - 1, 0, 9)] ?? 1;
  const byStar: StarLaborBreakdown[] = [];
  for (let s = 1; s <= starCap; s++) {
    byStar.push({
      star: s as 1 | 2 | 3 | 4,
      eduResidents: atZero(residentsByEdu, s - 1),
      jobs: atZero(jobsByStars, s - 1),
    });
  }

  return {
    totalPopulation,
    populationDelta1h: previousPopulation !== undefined ? totalPopulation - previousPopulation : 0,
    residentsByEdu,
    starCap,
    byStar,
    totalJobs,
    filledJobs,
    emptyJobs: Math.max(0, totalJobs - filledJobs),
    unemployedCount: Math.max(0, totalPopulation - filledJobs),
  };
}
