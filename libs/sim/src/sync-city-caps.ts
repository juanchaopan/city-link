/**
 * 服务端对全城学历比例与岗位按学历累计的权威核验。
 *
 * 作用于已核验的整座城市楼宇列表（按建筑 ID 升序），超限时按建筑 ID 顺序截断，
 * 不修改入参楼宇对象，返回新数组；纯整数运算，两端结果逐位一致。
 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { isOfficeCategory } from './building-catalog';
import { BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv } from './fixed-math';
import { computeNewResidentEducationBps } from './sim-helpers';
import { hasActiveRewardBuilding } from './sync-costs';
import { sumTuple4 } from './sync-building-verify';
import type { BuildingClipSink } from './sync-building-verify';

/** 全城核验所需的城市等级、已核设施与平衡配置。 */
export interface CityCapContext {
  readonly levelIdx: number;
  readonly objects: readonly SyncFacilityObject[];
  readonly config: BalanceConfig;
}

type Tuple4 = [number, number, number, number];

interface JobCapFlags {
  readonly hasConvention: boolean;
  readonly hasVocational: boolean;
  readonly officeBps: number;
}

function sumResidentsByEdu(buildings: readonly SyncBuilding[]): Tuple4 {
  const total: Tuple4 = [0, 0, 0, 0];
  for (const b of buildings) {
    for (let e = 0; e < 4; e++) {
      total[e] = (total[e] ?? 0) + (b.residentsByEdu[e] ?? 0);
    }
  }
  return total;
}

function shareLimit(population: number, bps: number): number {
  return ceilDiv(population * Math.min(bps, BPS_SCALE), BPS_SCALE);
}

/** 把住宅中 `fromEdu` 档居民按建筑顺序降一档，共降 `excess` 人。 */
function demoteResidents(buildings: SyncBuilding[], fromEdu: number, excess: number): void {
  let remaining = excess;
  for (let i = 0; i < buildings.length && remaining > 0; i++) {
    const b = buildings[i];
    const count = b?.residentsByEdu[fromEdu] ?? 0;
    if (!b || count <= 0) continue;
    const moved = Math.min(count, remaining);
    const residentsByEdu: Tuple4 = [...b.residentsByEdu];
    residentsByEdu[fromEdu] = count - moved;
    residentsByEdu[fromEdu - 1] = (residentsByEdu[fromEdu - 1] ?? 0) + moved;
    buildings[i] = { ...b, residentsByEdu };
    remaining -= moved;
  }
}

/**
 * 全城学历比例核验：
 * - 大学占比上限 = 有活跃大学时的升学上限 + 新居民自带大学比例；
 * - 中学及以上占比上限 = 升学上限（有活跃图书馆取更高值）+ 新居民自带中学与大学比例。
 * 超额部分按建筑顺序降一档，总人口不变。
 */
export function capCityEducation(
  buildings: readonly SyncBuilding[],
  ctx: CityCapContext,
  clips: BuildingClipSink,
): SyncBuilding[] {
  const next = [...buildings];
  const edu = sumResidentsByEdu(next);
  const population = sumTuple4(edu);
  const caps = ctx.config.growth.educationCapBps;
  const natives = computeNewResidentEducationBps(
    ctx.levelIdx,
    hasActiveRewardBuilding(ctx.objects, 'talent_center'),
    ctx.config,
  );
  const hasLibrary = hasActiveRewardBuilding(ctx.objects, 'library');
  const hasUniversity = hasActiveRewardBuilding(ctx.objects, 'university');
  const universityLimit = shareLimit(
    population,
    (hasUniversity ? caps.university : 0) + natives[3],
  );
  const middleUpLimit = shareLimit(
    population,
    (hasLibrary ? caps.middleWithLibrary : caps.middle) + natives[2] + natives[3],
  );

  const excessUniversity = edu[3] - universityLimit;
  if (excessUniversity > 0) demoteResidents(next, 3, excessUniversity);
  const excessMiddleUp = edu[2] + edu[3] - middleUpLimit;
  if (excessMiddleUp > 0) demoteResidents(next, 2, excessMiddleUp);
  if (excessUniversity > 0 || excessMiddleUp > 0) clips.add('CITY_EDUCATION_CAPPED');
  return next;
}

/** 某楼某星岗位在「该星及以上」学历配额组中占用的比例（bps）。 */
function jobWeightBps(b: SyncBuilding, star: number, group: number, flags: JobCapFlags): number {
  if (group === 0) return BPS_SCALE;
  if (
    star === 2 &&
    (group === 1 || group === 2) &&
    flags.hasVocational &&
    b.type === 'industrial'
  ) {
    return 0;
  }
  if (star >= 2 && flags.hasConvention && isOfficeCategory(b.category)) return flags.officeBps;
  return BPS_SCALE;
}

/** 汇总某学历组内所有参与核对的岗位占用量（bps 精算单位，消除单栋向下取整丢失）。 */
function sumGroupDemandUnits(
  buildings: readonly SyncBuilding[],
  group: number,
  flags: JobCapFlags,
): number {
  let demandUnits = 0;
  for (const b of buildings) {
    for (let star = group; star < 4; star++) {
      const raw = b.jobsByStars[star] ?? 0;
      if (raw > 0) demandUnits += raw * jobWeightBps(b, star, group, flags);
    }
  }
  return demandUnits;
}

/** 按建筑顺序以 bps 单位精确削减某星岗位，直至多占配额削完；返回仍未削完的 bps 单位。 */
function cutStarJobsUnits(
  buildings: SyncBuilding[],
  target: { star: number; group: number; excessUnits: number },
  flags: JobCapFlags,
): number {
  const { star, group } = target;
  let remainingUnits = target.excessUnits;
  for (let i = 0; i < buildings.length && remainingUnits > 0; i++) {
    const b = buildings[i];
    if (!b) continue;
    const bps = jobWeightBps(b, star, group, flags);
    const raw = b.jobsByStars[star] ?? 0;
    if (bps <= 0 || raw <= 0) continue;
    const cutRaw = Math.min(raw, ceilDiv(remainingUnits, bps));
    remainingUnits = Math.max(0, remainingUnits - cutRaw * bps);
    const jobsByStars: Tuple4 = [...b.jobsByStars];
    jobsByStars[star] = raw - cutRaw;
    buildings[i] = { ...b, jobsByStars };
  }
  return remainingUnits;
}

function capJobGroup(
  buildings: SyncBuilding[],
  group: number,
  eduLimit: number,
  flags: JobCapFlags,
): boolean {
  let excessUnits = sumGroupDemandUnits(buildings, group, flags) - eduLimit * BPS_SCALE;
  const hadExcess = excessUnits > 0;
  for (let star = group; star < 4 && excessUnits > 0; star++) {
    excessUnits = cutStarJobsUnits(buildings, { star, group, excessUnits }, flags);
  }
  return hadExcess;
}

/**
 * 全城岗位按学历累计核验（需已完成学历比例核验）：
 * - 4★ 岗位 ≤ 大学人数，3★+4★ ≤ 中学+大学，2★+3★+4★ ≤ 小学+中学+大学，全星总岗位 ≤ 全城总人口；
 * - 有活跃会展中心时办公类 3★/4★ 学历需求按 bps 精算放宽（全城总人口门槛不放宽）；
 * - 有活跃职业技术学院时工业类 3★ 岗位不占小学及以上与中学及以上配额，但仍计入全城总人口上限。
 * 超额部分按建筑顺序自超额星级向下削减。
 */
export function capCityJobsByEducation(
  buildings: readonly SyncBuilding[],
  ctx: CityCapContext,
  clips: BuildingClipSink,
): SyncBuilding[] {
  const next = [...buildings];
  const edu = sumResidentsByEdu(next);
  const flags: JobCapFlags = {
    hasConvention: hasActiveRewardBuilding(ctx.objects, 'convention_center'),
    hasVocational: hasActiveRewardBuilding(ctx.objects, 'vocational_college'),
    officeBps: BPS_SCALE - ctx.config.growth.conventionCenterOfficeEduRelaxBps,
  };
  let capped = false;
  let eduAtOrAbove = 0;
  for (let group = 3; group >= 0; group--) {
    eduAtOrAbove += edu[group] ?? 0;
    capped = capJobGroup(next, group, eduAtOrAbove, flags) || capped;
  }
  if (capped) clips.add('CITY_JOBS_EDU_CAPPED');
  return next;
}
