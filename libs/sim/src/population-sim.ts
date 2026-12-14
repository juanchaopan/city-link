/**
 * 人口搬进搬出、三段学历升学、四档学历多源最短路找工作、每日屈才/长通勤换岗与 C3/F4 人口汇总。
 *
 * 严格纯整数与最大余数法确定性计算，按对象 ID 升序遍历，保证跨引擎逐位一致。
 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import type { SatisfactionTier } from './city-utilities-env';
import type { JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivCeil, mulDivFloor } from './fixed-math';
import {
  apportionLargestRemainder,
  atZero,
  computeNewResidentEducationBps,
  ensureRoadGraphFresh,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  getEligibleJobTiersForEdu,
  getJobAssignmentsCache,
  hasStateRewardBuilding,
  i32At,
  lookupBuildingDenseSlot,
  mergeAndSortJobAssignments,
  queryNearestSourceFromContact,
  ROAD_DIST_INF,
  runMultiSourceRoadDijkstra,
  u16At,
  u32At,
  u8At,
} from './sim-helpers';
import type {
  BuildingDenseIndex,
  JobAssignmentsCache,
  RoadContact,
  RoadMultiSourceResult,
  RoadMultiSourceSeed,
  RoadTileGraphLookup,
} from './sim-helpers';
import type { CitySimState, RoadGraph } from './sim-state';
import { isObjectOperational } from './sync-costs';

const TRAFFIC_ZONE_SHIFT = 4;
const TRAFFIC_ZONE_DIM = 16;
const TRAFFIC_ZONE_COUNT = TRAFFIC_ZONE_DIM * TRAFFIC_ZONE_DIM;

/** 搬进搬出单小时汇总结果。 */
export interface MoveInOutSummary {
  readonly movedIn: number;
  readonly movedOut: number;
  readonly netDelta: number;
}

/** 升学三段推进汇总结果。 */
export interface EducationAdvanceSummary {
  readonly toElementary: number;
  readonly toMiddle: number;
  readonly toUniversity: number;
}

/** 找工作单小时汇总结果。 */
export interface JobMatchingSummary {
  readonly newlyMatched: number;
  readonly remainingUnemployed: number;
}

/** 每日换岗单小时槽位汇总结果。 */
export interface DailyJobSwitchSummary {
  readonly switchedUnderemployed: number;
  readonly switchedLongCommute: number;
}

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

interface OpenJobsZeroCache {
  rowsRef: JobAssignmentRow[] | null;
  jobVersion: number;
  rowsLen: number;
  buildingsVersion: number;
  statusVersion: number;
  metaVersion: number;
  hasVocational: boolean;
  openTierMask: number;
}

const OPEN_JOBS_MASK_CACHE = new WeakMap<CitySimState, OpenJobsZeroCache>();

function getCachedZeroOpenTierMask(
  state: CitySimState,
  index: BuildingDenseIndex,
  hasVocational: boolean,
): boolean {
  if (index.count <= 256) return false;
  const cached = OPEN_JOBS_MASK_CACHE.get(state);
  return (
    cached?.openTierMask === 0 &&
    cached.rowsRef === state.jobAssignments &&
    cached.jobVersion === state.jobAssignmentsVersion &&
    cached.rowsLen === state.jobAssignments.length &&
    cached.buildingsVersion === index.version &&
    cached.statusVersion === state.buildingStatusVersion &&
    cached.metaVersion === index.metaVersion &&
    cached.hasVocational === hasVocational
  );
}

function recordOpenTierMaskCache(
  state: CitySimState,
  index: BuildingDenseIndex,
  hasVocational: boolean,
  openTierMask: number,
): void {
  OPEN_JOBS_MASK_CACHE.set(state, {
    rowsRef: state.jobAssignments,
    jobVersion: state.jobAssignmentsVersion,
    rowsLen: state.jobAssignments.length,
    buildingsVersion: index.version,
    statusVersion: state.buildingStatusVersion,
    metaVersion: index.metaVersion,
    hasVocational,
    openTierMask,
  });
}

let EMP_OPEN_STAR_BUF = new Int32Array(16_384 * 4);

function acquireEmpOpenStarBuf(buildingCount: number): Int32Array {
  const needed = Math.max(16, buildingCount) * 4;
  if (EMP_OPEN_STAR_BUF.length < needed) {
    let cap = EMP_OPEN_STAR_BUF.length;
    while (cap < needed) cap <<= 1;
    EMP_OPEN_STAR_BUF = new Int32Array(cap);
  }
  return EMP_OPEN_STAR_BUF;
}

const PATH_DIST_POOL: Int32Array[] = [
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
];
const PATH_SRC_POOL: Int32Array[] = [
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
];

function acquirePathBuffers(
  slotIdx: number,
  nodeCount: number,
): { dist: Int32Array; sourceId: Int32Array } {
  let dist = PATH_DIST_POOL[slotIdx];
  let sourceId = PATH_SRC_POOL[slotIdx];
  if (!dist || !sourceId || dist.length < nodeCount) {
    let cap = Math.max(256, dist?.length ?? 256);
    while (cap < nodeCount) cap <<= 1;
    dist = new Int32Array(cap);
    sourceId = new Int32Array(cap);
    PATH_DIST_POOL[slotIdx] = dist;
    PATH_SRC_POOL[slotIdx] = sourceId;
  }
  return { dist, sourceId };
}

function resolveSatTierInline(
  sat: number,
  t: readonly [number, number, number, number],
): SatisfactionTier {
  if (sat < t[0]) return 0;
  if (sat < t[1]) return 1;
  if (sat < t[2]) return 2;
  return sat < t[3] ? 3 : 4;
}

function getMoveInRateBps(tier: SatisfactionTier, config: BalanceConfig): number {
  const r = config.growth.moveInRateBySatBps;
  if (tier === 0) return r.veryPoor;
  if (tier === 1) return r.poor;
  if (tier === 2) return r.neutral;
  if (tier === 3) return r.good;
  return r.veryGood;
}

function resolveNewResidentEduDistBps(
  state: CitySimState,
  cityLevel: number,
  config: BalanceConfig,
): [number, number, number, number] {
  return computeNewResidentEducationBps(
    cityLevel - 1,
    hasStateRewardBuilding(state, 'talent_center'),
    config,
  );
}

function buildMoveOutJobLookup(
  state: CitySimState,
  poorResIds: ReadonlySet<number>,
): {
  assignedByResEdu: Map<number, [number, number, number, number]>;
  rowsByRes: Map<number, JobAssignmentRow[]>;
} {
  const assignedByResEdu = new Map<number, [number, number, number, number]>();
  const rowsByRes = new Map<number, JobAssignmentRow[]>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0 || !poorResIds.has(row.residentialId)) continue;
    let tuple = assignedByResEdu.get(row.residentialId);
    if (!tuple) {
      tuple = [0, 0, 0, 0];
      assignedByResEdu.set(row.residentialId, tuple);
    }
    const e = clampInt(row.edu, 0, 3);
    tuple[e] = (tuple[e] ?? 0) + row.count;
    const list = rowsByRes.get(row.residentialId);
    if (list) list.push(row);
    else rowsByRes.set(row.residentialId, [row]);
  }
  return { assignedByResEdu, rowsByRes };
}

function deductEmployedResidentsOnLeave(
  b: SyncBuilding,
  fromEmployed: number,
  assigned: [number, number, number, number],
  houseRows: readonly JobAssignmentRow[] | undefined,
): void {
  if (!houseRows || houseRows.length === 0) return;
  const rows = [...houseRows].sort((a, c) => a.employerId - c.employerId || a.edu - c.edu);
  const cuts = apportionLargestRemainder(
    fromEmployed,
    rows.map((r) => r.count),
  );
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const cut = atZero(cuts, i);
    if (!row || cut <= 0) continue;
    const actualCut = Math.min(row.count, cut);
    row.count -= actualCut;
    const e = clampInt(row.edu, 0, 3);
    b.residentsByEdu[e] = Math.max(0, atZero(b.residentsByEdu, e) - actualCut);
    assigned[e] = Math.max(0, atZero(assigned, e) - actualCut);
  }
}

function removeResidentsFromBuilding(
  b: SyncBuilding,
  leaveCount: number,
  assigned: [number, number, number, number],
  houseRows: readonly JobAssignmentRow[] | undefined,
): void {
  const unassigned: [number, number, number, number] = [
    Math.max(0, b.residentsByEdu[0] - assigned[0]),
    Math.max(0, b.residentsByEdu[1] - assigned[1]),
    Math.max(0, b.residentsByEdu[2] - assigned[2]),
    Math.max(0, b.residentsByEdu[3] - assigned[3]),
  ];
  const fromUnassigned = Math.min(
    leaveCount,
    unassigned[0] + unassigned[1] + unassigned[2] + unassigned[3],
  );
  if (fromUnassigned > 0) {
    const cuts = apportionLargestRemainder(fromUnassigned, unassigned);
    for (let e = 0; e < 4; e++) {
      b.residentsByEdu[e] = Math.max(0, atZero(b.residentsByEdu, e) - atZero(cuts, e));
    }
  }
  const fromEmployed = leaveCount - fromUnassigned;
  if (fromEmployed > 0) {
    deductEmployedResidentsOnLeave(b, fromEmployed, assigned, houseRows);
  }
}

function applyHouseMoveIn(
  b: SyncBuilding,
  tier: SatisfactionTier,
  pop: number,
  eduDistBps: readonly [number, number, number, number],
  config: BalanceConfig,
): number {
  const mult = config.growth.densityMultipliers[b.density];
  const cap = b.width * b.depth * config.growth.lowDensityBasePerTile.residentialResidents * mult;
  const vacant = cap - pop;
  if (vacant <= 0) return 0;
  const rateBps = getMoveInRateBps(tier, config);
  const rawEnter = Math.trunc((vacant * rateBps + BPS_SCALE - 1) / BPS_SCALE);
  const enter = vacant < rawEnter ? vacant : rawEnter;
  if (enter <= 0) return 0;
  const splits = apportionLargestRemainder(enter, eduDistBps);
  b.residentsByEdu[0] += splits[0] ?? 0;
  b.residentsByEdu[1] += splits[1] ?? 0;
  b.residentsByEdu[2] += splits[2] ?? 0;
  b.residentsByEdu[3] += splits[3] ?? 0;
  return enter;
}

function processPoorHouseMoveOuts(
  state: CitySimState,
  poorHouses: readonly { readonly b: SyncBuilding; readonly pop: number }[],
  config: BalanceConfig,
): number {
  const poorIds = new Set<number>(poorHouses.map((h) => h.b.id));
  const lookup = buildMoveOutJobLookup(state, poorIds);
  let movedOut = 0;
  for (const item of poorHouses) {
    const leave = Math.min(
      item.pop,
      mulDivCeil(item.pop, config.growth.moveOutRateVeryPoorBps, BPS_SCALE),
    );
    if (leave <= 0) continue;
    removeResidentsFromBuilding(
      item.b,
      leave,
      lookup.assignedByResEdu.get(item.b.id) ?? [0, 0, 0, 0],
      lookup.rowsByRes.get(item.b.id),
    );
    movedOut += leave;
  }
  if (movedOut > 0) {
    state.jobAssignments = state.jobAssignments.filter((r) => r.count > 0);
    state.jobAssignmentsVersion += 1;
  }
  return movedOut;
}

function isResidentialEligibleForMove(b: SyncBuilding | undefined): b is SyncBuilding {
  return b !== undefined && b.status !== 'constructing' && b.status !== 'vacating';
}

function houseResCapFast(b: SyncBuilding, lowCap: number, medCap: number, highCap: number): number {
  const perTile = b.density === 'low' ? lowCap : b.density === 'medium' ? medCap : highCap;
  return b.width * b.depth * perTile;
}

/**
 * 每小时人口搬进搬出：满意度 ≥ 差按比例填空房，满意度“很差”按 8% 搬走（优先扣未分配）。
 */
export function stepPopulationMoveInOut(
  state: CitySimState,
  cityLevel: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): MoveInOutSummary {
  const index = getBuildingDenseIndex(state);
  const eduDistBps = resolveNewResidentEduDistBps(state, cityLevel, config);
  const satCfg = config.growth.satisfaction;
  const defaultSat = satCfg.baseScore;
  const thresholds = satCfg.thresholds;
  const t0 = thresholds[0];
  const baseRes = config.growth.lowDensityBasePerTile.residentialResidents;
  const mults = config.growth.densityMultipliers;
  const lowCap = baseRes * mults.low;
  const medCap = baseRes * mults.medium;
  const highCap = baseRes * mults.high;

  let movedIn = 0;
  const poorHouses: { b: SyncBuilding; pop: number }[] = [];
  const all = index.all;
  const runtimes = index.runtimes;
  const resSlots = index.residentialSlots;

  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const b = all[slot];
    if (!isResidentialEligibleForMove(b)) continue;
    const sat = runtimes[slot]?.satisfaction ?? defaultSat;
    const r = b.residentsByEdu;
    const pop = r[0] + r[1] + r[2] + r[3];
    if (sat < t0) {
      if (pop > 0) poorHouses.push({ b, pop });
      continue;
    }
    if (pop >= houseResCapFast(b, lowCap, medCap, highCap)) continue;
    movedIn += applyHouseMoveIn(b, resolveSatTierInline(sat, thresholds), pop, eduDistBps, config);
  }
  const movedOut = poorHouses.length > 0 ? processPoorHouseMoveOuts(state, poorHouses, config) : 0;
  return { movedIn, movedOut, netDelta: movedIn - movedOut };
}

function isSchoolSubtype(fac: SyncFacilityObject, kind: 'elementary' | 'middle'): boolean {
  if (fac.kind !== 'public_service' || !isObjectOperational(fac.status)) return false;
  if (kind === 'elementary') {
    return fac.subtype === 'elementarySchool' || fac.subtype === 'elementary_school';
  }
  return fac.subtype === 'middleSchool' || fac.subtype === 'middle_school';
}

function isBuildingCoveredBySchools(
  b: SyncBuilding,
  schools: readonly SyncFacilityObject[],
  radius: number,
): boolean {
  const bx2 = b.anchorX * 2 + b.width;
  const by2 = b.anchorY * 2 + b.depth;
  const maxD2 = 4 * radius * radius;
  for (const s of schools) {
    const dx = bx2 - (s.anchorX * 2 + s.width);
    const dy = by2 - (s.anchorY * 2 + s.depth);
    if (dx * dx + dy * dy <= maxD2) return true;
  }
  return false;
}

function groupActiveRowsByResForEdu(
  state: CitySimState,
  fromEdu: number,
): Map<number, JobAssignmentRow[]> {
  const map = new Map<number, JobAssignmentRow[]>();
  for (const r of state.jobAssignments) {
    if (r.edu !== fromEdu || r.count <= 0) continue;
    const list = map.get(r.residentialId);
    if (list) list.push(r);
    else map.set(r.residentialId, [r]);
  }
  return map;
}

function splitBuildingJobAssignmentsOnAdvance(
  state: CitySimState,
  params: { fromEdu: number; advCount: number; oldResidentsAtFrom: number },
  houseRows: readonly JobAssignmentRow[] | undefined,
): void {
  if (!houseRows || houseRows.length === 0) return;
  const toEdu = params.fromEdu + 1;
  const rows = [...houseRows].sort((a, c) => a.employerId - c.employerId);
  let assignedTotal = 0;
  for (const r of rows) assignedTotal += r.count;

  const unassigned = Math.max(0, params.oldResidentsAtFrom - assignedTotal);
  const fromAssigned = Math.max(0, params.advCount - unassigned);
  if (fromAssigned <= 0) return;

  const cuts = apportionLargestRemainder(
    Math.min(fromAssigned, assignedTotal),
    rows.map((r) => r.count),
  );
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const move = cuts[i] ?? 0;
    if (!row || move <= 0) continue;
    const actualMove = Math.min(row.count, move);
    row.count -= actualMove;
    state.jobAssignments.push({
      residentialId: row.residentialId,
      employerId: row.employerId,
      edu: toEdu,
      count: actualMove,
      transitRatioBps: row.transitRatioBps,
      commuteMinutes: row.commuteMinutes,
    });
  }
}

function countResidentsAtOrAboveEdu(index: BuildingDenseIndex, minEdu: number): number {
  let count = 0;
  for (const b of index.residentials) {
    for (let e = minEdu; e < 4; e++) {
      count += atZero(b.residentsByEdu, e);
    }
  }
  return count;
}

function computeDesiredStageAdvance(
  eligiblePop: number,
  rateBps: number,
  simHourCount: number,
): number {
  const prod = eligiblePop * rateBps;
  const q = floorDiv(prod, BPS_SCALE);
  const rem = prod - q * BPS_SCALE;
  const phase = (simHourCount * 6_181) % BPS_SCALE;
  return rem > 0 && phase < rem ? q + 1 : q;
}

function applyPerHouseEducationAdvance(
  state: CitySimState,
  eligibleHouses: readonly SyncBuilding[],
  perHouse: readonly number[],
  fromEdu: number,
): number {
  const rowsByRes = groupActiveRowsByResForEdu(state, fromEdu);
  let movedTotal = 0;
  for (let i = 0; i < eligibleHouses.length; i++) {
    const b = eligibleHouses[i];
    if (!b) continue;
    const oldFrom = atZero(b.residentsByEdu, fromEdu);
    const adv = Math.min(atZero(perHouse, i), oldFrom);
    if (adv <= 0) continue;
    b.residentsByEdu[fromEdu] = oldFrom - adv;
    b.residentsByEdu[fromEdu + 1] = atZero(b.residentsByEdu, fromEdu + 1) + adv;
    splitBuildingJobAssignmentsOnAdvance(
      state,
      { fromEdu, advCount: adv, oldResidentsAtFrom: oldFrom },
      rowsByRes.get(b.id),
    );
    movedTotal += adv;
  }
  return movedTotal;
}

function advanceSingleEducationStage(
  state: CitySimState,
  index: BuildingDenseIndex,
  eligibleHouses: readonly SyncBuilding[],
  params: { fromEdu: number; rateBps: number; capBps: number; totalPop: number },
): number {
  const { fromEdu, rateBps, capBps, totalPop } = params;
  if (eligibleHouses.length === 0 || totalPop <= 0 || rateBps <= 0) return 0;

  const headroom = Math.max(
    0,
    mulDivFloor(totalPop, capBps, BPS_SCALE) - countResidentsAtOrAboveEdu(index, fromEdu + 1),
  );
  if (headroom <= 0) return 0;
  const weights = new Array<number>(eligibleHouses.length);
  let eligiblePop = 0;
  for (let i = 0; i < eligibleHouses.length; i++) {
    const w = atZero(eligibleHouses[i]?.residentsByEdu ?? [], fromEdu);
    weights[i] = w;
    eligiblePop += w;
  }
  const desired = computeDesiredStageAdvance(eligiblePop, rateBps, state.simHourCount);
  const actualTotal = Math.min(desired, headroom, eligiblePop);
  if (actualTotal <= 0) return 0;

  const perHouse = apportionLargestRemainder(actualTotal, weights);
  return applyPerHouseEducationAdvance(state, eligibleHouses, perHouse, fromEdu);
}

interface EducationSchoolSummary {
  readonly elemSchools: SyncFacilityObject[];
  readonly midSchools: SyncFacilityObject[];
  readonly hasUniversity: boolean;
  readonly hasLibrary: boolean;
}

function collectEducationSchools(state: CitySimState): EducationSchoolSummary {
  const elemSchools: SyncFacilityObject[] = [];
  const midSchools: SyncFacilityObject[] = [];
  let hasUniversity = false;
  let hasLibrary = false;
  for (const fac of state.facilities.values()) {
    if (!isObjectOperational(fac.status)) continue;
    if (isSchoolSubtype(fac, 'elementary')) elemSchools.push(fac);
    else if (isSchoolSubtype(fac, 'middle')) midSchools.push(fac);
    else if (fac.kind === 'reward_building') {
      if (fac.subtype === 'university') hasUniversity = true;
      else if (fac.subtype === 'library') hasLibrary = true;
    }
  }
  return { elemSchools, midSchools, hasUniversity, hasLibrary };
}

function filterSchoolCoveredHouses(
  houses: readonly SyncBuilding[],
  facInfo: EducationSchoolSummary,
  config: BalanceConfig,
): { elemCovered: SyncBuilding[]; bothCovered: SyncBuilding[] } {
  const elemCovered: SyncBuilding[] = [];
  const bothCovered: SyncBuilding[] = [];
  if (facInfo.elemSchools.length === 0) return { elemCovered, bothCovered };
  const elemR = config.map.publicServices.elementarySchool.radius;
  const midR = config.map.publicServices.middleSchool.radius;
  const hasMid = facInfo.midSchools.length > 0;
  for (const b of houses) {
    if (!isBuildingCoveredBySchools(b, facInfo.elemSchools, elemR)) continue;
    elemCovered.push(b);
    if (hasMid && isBuildingCoveredBySchools(b, facInfo.midSchools, midR)) bothCovered.push(b);
  }
  return { elemCovered, bothCovered };
}

function collectActiveHousesAndPop(index: BuildingDenseIndex): {
  houses: SyncBuilding[];
  totalPop: number;
} {
  const houses: SyncBuilding[] = [];
  let totalPop = 0;
  for (const b of index.residentials) {
    if (!isResidentialEligibleForMove(b)) continue;
    houses.push(b);
    totalPop +=
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
  }
  return { houses, totalPop };
}

/**
 * 每小时严格按「没上学→小学→中学→大学」三段顺序推进学历，受全城上限约束并用最大余数法按住宅 ID 分配。
 */
export function stepEducationAdvance(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): EducationAdvanceSummary {
  const facInfo = collectEducationSchools(state);
  if (facInfo.elemSchools.length === 0 && !facInfo.hasUniversity) {
    return { toElementary: 0, toMiddle: 0, toUniversity: 0 };
  }
  const index = getBuildingDenseIndex(state);
  const { houses, totalPop } = collectActiveHousesAndPop(index);
  if (totalPop <= 0) return { toElementary: 0, toMiddle: 0, toUniversity: 0 };

  const { elemCovered, bothCovered } = filterSchoolCoveredHouses(houses, facInfo, config);
  const rates = config.growth.educationAdvanceRateBps;
  const caps = config.growth.educationCapBps;
  const toElementary = advanceSingleEducationStage(state, index, elemCovered, {
    fromEdu: 0,
    rateBps: rates.elementary,
    capBps: caps.elementary,
    totalPop,
  });
  const toMiddle = advanceSingleEducationStage(state, index, bothCovered, {
    fromEdu: 1,
    rateBps: facInfo.hasLibrary ? rates.middleWithLibrary : rates.middle,
    capBps: facInfo.hasLibrary ? caps.middleWithLibrary : caps.middle,
    totalPop,
  });
  const toUniversity = facInfo.hasUniversity
    ? advanceSingleEducationStage(state, index, houses, {
        fromEdu: 2,
        rateBps: rates.university,
        capBps: caps.university,
        totalPop,
      })
    : 0;
  if (toElementary + toMiddle + toUniversity > 0) {
    state.jobAssignments = mergeAndSortJobAssignments(state.jobAssignments);
    state.jobAssignmentsVersion += 1;
  }
  return { toElementary, toMiddle, toUniversity };
}

interface EmployerSpatialIndex {
  readonly index: BuildingDenseIndex;
  readonly lookup: RoadTileGraphLookup;
  readonly openBySlotStar: Int32Array;
  readonly empCompId: Int32Array;
  readonly empSegId: Uint32Array;
  readonly empPos: Uint16Array;
  readonly empRoadX: Uint8Array;
  readonly empRoadY: Uint8Array;
  readonly empIsInd: Uint8Array;
  readonly byTierZone: readonly number[][][];
  readonly openByCompTier: Int32Array;
  readonly openInd3ByComp: Int32Array;
  readonly compCount: number;
}

function zoneIndexOfBuilding(b: SyncBuilding): number {
  const zx = clampInt(b.anchorX >> TRAFFIC_ZONE_SHIFT, 0, TRAFFIC_ZONE_DIM - 1);
  const zy = clampInt(b.anchorY >> TRAFFIC_ZONE_SHIFT, 0, TRAFFIC_ZONE_DIM - 1);
  return zy * TRAFFIC_ZONE_DIM + zx;
}

const ELIGIBLE_TIERS_STD: readonly (readonly number[])[] = [[0], [1, 0], [2, 1, 0], [3, 2, 1, 0]];
const ELIGIBLE_TIERS_VOC: readonly (readonly number[])[] = [
  [2, 0],
  [2, 1, 0],
  [2, 1, 0],
  [3, 2, 1, 0],
];

function subtractMultiStarEmployerAssigned(
  empOpen: Int32Array,
  empAssigned: Int32Array,
  base: number,
  table: readonly (readonly number[])[],
): void {
  for (let edu = 3; edu >= 0; edu--) {
    let rem = i32At(empAssigned, base + edu);
    if (rem <= 0) continue;
    const tiers = table[edu];
    if (!tiers) continue;
    for (const s of tiers) {
      if (rem <= 0) break;
      const avail = i32At(empOpen, base + s);
      if (avail <= 0) continue;
      const take = rem < avail ? rem : avail;
      empOpen[base + s] = avail - take;
      rem -= take;
    }
  }
}

function computeSingleEmployerOpenMask(
  b: SyncBuilding,
  base: number,
  empAssigned: Int32Array,
  empOpen: Int32Array,
  hasVocational: boolean,
): number {
  const j = b.jobsByStars;
  empOpen[base] = j[0];
  empOpen[base + 1] = j[1];
  empOpen[base + 2] = j[2];
  empOpen[base + 3] = j[3];
  if ((j[1] | j[2] | j[3]) === 0) {
    const sum =
      i32At(empAssigned, base) +
      i32At(empAssigned, base + 1) +
      i32At(empAssigned, base + 2) +
      i32At(empAssigned, base + 3);
    empOpen[base] = j[0] > sum ? j[0] - sum : 0;
  } else {
    const table =
      b.type === 'industrial' && hasVocational ? ELIGIBLE_TIERS_VOC : ELIGIBLE_TIERS_STD;
    subtractMultiStarEmployerAssigned(empOpen, empAssigned, base, table);
  }
  let mask = 0;
  if (i32At(empOpen, base) > 0) mask |= 1;
  if (i32At(empOpen, base + 1) > 0) mask |= 2;
  if (i32At(empOpen, base + 2) > 0) mask |= 4;
  if (i32At(empOpen, base + 3) > 0) mask |= 8;
  return mask;
}

function computeEmployerOpenByStarIntoBuf(
  index: BuildingDenseIndex,
  empAssigned: Int32Array,
  empOpen: Int32Array,
  hasVocational: boolean,
): number {
  let openTierMask = 0;
  const all = index.all;
  const empSlots = index.employerSlots;
  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const b = all[slot];
    const base = slot << 2;
    if (!b || !isObjectOperational(b.status)) {
      empOpen[base] = 0;
      empOpen[base + 1] = 0;
      empOpen[base + 2] = 0;
      empOpen[base + 3] = 0;
      continue;
    }
    openTierMask |= computeSingleEmployerOpenMask(b, base, empAssigned, empOpen, hasVocational);
  }
  return openTierMask;
}

function registerEmployerSlotInIndex(
  empIndex: EmployerSpatialIndex,
  b: SyncBuilding,
  slot: number,
  contact: RoadContact,
  buckets: {
    seedsByTier: RoadMultiSourceSeed[][];
    ind3Seeds: RoadMultiSourceSeed[];
    hasVocational: boolean;
  },
): void {
  empIndex.empCompId[slot] = contact.componentId;
  empIndex.empSegId[slot] = contact.segmentId;
  empIndex.empPos[slot] = contact.pos;
  empIndex.empRoadX[slot] = contact.roadTile & 255;
  empIndex.empRoadY[slot] = contact.roadTile >> 8;
  empIndex.empIsInd[slot] = b.type === 'industrial' ? 1 : 0;

  const base = slot << 2;
  const zIdx = zoneIndexOfBuilding(b);
  const compBase = contact.componentId * 4;
  const seed: RoadMultiSourceSeed = {
    sourceId: b.id,
    segmentId: contact.segmentId,
    pos: contact.pos,
    nodeA: contact.nodeA,
    distA: contact.distA,
    nodeB: contact.nodeB,
    distB: contact.distB,
  };
  for (let t = 0; t < 4; t++) {
    const open = i32At(empIndex.openBySlotStar, base + t);
    if (open <= 0) continue;
    empIndex.byTierZone[t]?.[zIdx]?.push(slot);
    empIndex.openByCompTier[compBase + t] = i32At(empIndex.openByCompTier, compBase + t) + open;
    buckets.seedsByTier[t]?.push(seed);
  }
  const o2 = i32At(empIndex.openBySlotStar, base + 2);
  if (b.type === 'industrial' && o2 > 0) {
    empIndex.openInd3ByComp[contact.componentId] =
      i32At(empIndex.openInd3ByComp, contact.componentId) + o2;
    if (buckets.hasVocational) buckets.ind3Seeds.push(seed);
  }
}

function buildEmployerSpatialIndexAndSeeds(
  state: CitySimState,
  index: BuildingDenseIndex,
  lookup: RoadTileGraphLookup,
  openBySlotStar: Int32Array,
  hasVocational: boolean,
): {
  empIndex: EmployerSpatialIndex;
  seedsByTier: RoadMultiSourceSeed[][];
  ind3Seeds: RoadMultiSourceSeed[];
} {
  const compCount = Math.max(1, state.roadGraph.componentCount);
  const n = index.count;
  const empCompId = new Int32Array(n);
  empCompId.fill(-1);
  const empIndex: EmployerSpatialIndex = {
    index,
    lookup,
    openBySlotStar,
    empCompId,
    empSegId: new Uint32Array(n),
    empPos: new Uint16Array(n),
    empRoadX: new Uint8Array(n),
    empRoadY: new Uint8Array(n),
    empIsInd: new Uint8Array(n),
    byTierZone: Array.from({ length: 4 }, () =>
      Array.from({ length: TRAFFIC_ZONE_COUNT }, () => []),
    ),
    openByCompTier: new Int32Array(compCount * 4),
    openInd3ByComp: new Int32Array(compCount),
    compCount,
  };
  const buckets = {
    seedsByTier: [[], [], [], []] as RoadMultiSourceSeed[][],
    ind3Seeds: [] as RoadMultiSourceSeed[],
    hasVocational,
  };
  const all = index.all;
  const empSlots = index.employerSlots;

  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const base = slot << 2;
    const anyOpen =
      i32At(openBySlotStar, base) |
      i32At(openBySlotStar, base + 1) |
      i32At(openBySlotStar, base + 2) |
      i32At(openBySlotStar, base + 3);
    if (anyOpen === 0) continue;
    const b = all[slot];
    if (!b || !isObjectOperational(b.status)) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (contact && contact.componentId >= 0) {
      registerEmployerSlotInIndex(empIndex, b, slot, contact, buckets);
    }
  }
  return { empIndex, seedsByTier: buckets.seedsByTier, ind3Seeds: buckets.ind3Seeds };
}

function hasAnyOpenJobsInComp(
  empIndex: EmployerSpatialIndex,
  compId: number,
  tier: number,
  indOnly: boolean,
): boolean {
  if (compId < 0 || compId >= empIndex.compCount) return false;
  if (indOnly) return i32At(empIndex.openInd3ByComp, compId) > 0;
  return i32At(empIndex.openByCompTier, compId * 4 + tier) > 0;
}

function consumeEmployerOpenSlot(
  empIndex: EmployerSpatialIndex,
  empSlot: number,
  tier: number,
  take: number,
): void {
  const key = (empSlot << 2) + tier;
  empIndex.openBySlotStar[key] = Math.max(0, i32At(empIndex.openBySlotStar, key) - take);
  const compId = empIndex.empCompId[empSlot] ?? -1;
  if (compId < 0 || compId >= empIndex.compCount) return;
  const idx = compId * 4 + tier;
  empIndex.openByCompTier[idx] = Math.max(0, i32At(empIndex.openByCompTier, idx) - take);
  if (tier === 2 && u8At(empIndex.empIsInd, empSlot) !== 0) {
    empIndex.openInd3ByComp[compId] = Math.max(0, i32At(empIndex.openInd3ByComp, compId) - take);
  }
}

function estimateSlotRoadDist(
  empIndex: EmployerSpatialIndex,
  empSlot: number,
  resContact: RoadContact,
): number {
  if (u32At(empIndex.empSegId, empSlot) === resContact.segmentId) {
    return Math.abs(u16At(empIndex.empPos, empSlot) - resContact.pos);
  }
  const resX = resContact.roadTile & 255;
  const resY = resContact.roadTile >> 8;
  return (
    Math.abs(resX - u8At(empIndex.empRoadX, empSlot)) +
    Math.abs(resY - u8At(empIndex.empRoadY, empSlot))
  );
}

function isBetterEmployerCandidate(
  empId: number,
  dist: number,
  best: { empId: number; empSlot: number; dist: number },
): boolean {
  if (dist < best.dist) return true;
  if (dist > best.dist) return false;
  return best.empId < 0 || empId < best.empId;
}

function isExistingEmployerEligible(
  empIndex: EmployerSpatialIndex,
  empSlot: number,
  params: { resContact: RoadContact; tier: number; indOnly: boolean },
): boolean {
  if (empSlot < 0 || i32At(empIndex.openBySlotStar, (empSlot << 2) + params.tier) <= 0) {
    return false;
  }
  if (params.indOnly && u8At(empIndex.empIsInd, empSlot) === 0) return false;
  return (empIndex.empCompId[empSlot] ?? -1) === params.resContact.componentId;
}

function pickExistingEmployerForTier(
  empIndex: EmployerSpatialIndex,
  existingEmpIds: ReadonlySet<number>,
  params: { resContact: RoadContact; tier: number; indOnly: boolean; maxDistAllowed: number },
): { empId: number; empSlot: number; dist: number } {
  const best = { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
  if (existingEmpIds.size === 0) return best;
  const sortedIds = Array.from(existingEmpIds).sort((a, b) => a - b);
  for (const empId of sortedIds) {
    const empSlot = lookupBuildingDenseSlot(empIndex.index, empId);
    if (!isExistingEmployerEligible(empIndex, empSlot, params)) continue;
    const d = estimateSlotRoadDist(empIndex, empSlot, params.resContact);
    if (d <= params.maxDistAllowed && isBetterEmployerCandidate(empId, d, best)) {
      best.dist = d;
      best.empId = empId;
      best.empSlot = empSlot;
    }
  }
  return best;
}

function scanTierZoneBucketWithPrune(
  empIndex: EmployerSpatialIndex,
  bucket: number[],
  resContact: RoadContact,
  query: {
    tier: number;
    indOnly: boolean;
    best: { empId: number; empSlot: number; dist: number };
  },
): void {
  const openArr = empIndex.openBySlotStar;
  const compArr = empIndex.empCompId;
  const isIndArr = empIndex.empIsInd;
  const all = empIndex.index.all;
  const resComp = resContact.componentId;
  let write = 0;

  for (const empSlot of bucket) {
    if (i32At(openArr, (empSlot << 2) + query.tier) <= 0) continue;
    bucket[write] = empSlot;
    write += 1;
    if (query.indOnly && u8At(isIndArr, empSlot) === 0) continue;
    if ((compArr[empSlot] ?? -1) !== resComp) continue;
    const d = estimateSlotRoadDist(empIndex, empSlot, resContact);
    const empId = all[empSlot]?.id ?? -1;
    if (isBetterEmployerCandidate(empId, d, query.best)) {
      query.best.dist = d;
      query.best.empId = empId;
      query.best.empSlot = empSlot;
    }
  }
  bucket.length = write;
}

function scanZoneRowForOpenEmployer(
  empIndex: EmployerSpatialIndex,
  tierBuckets: readonly number[][],
  rowBounds: { rowOff: number; x0: number; x1: number; borderOnly: boolean },
  query: {
    resContact: RoadContact;
    bucketQuery: {
      tier: number;
      indOnly: boolean;
      best: { empId: number; empSlot: number; dist: number };
    };
  },
): void {
  const step =
    rowBounds.borderOnly && rowBounds.x1 > rowBounds.x0 ? rowBounds.x1 - rowBounds.x0 : 1;
  for (let zx = rowBounds.x0; zx <= rowBounds.x1; zx += step) {
    const bucket = tierBuckets[rowBounds.rowOff + zx];
    if (bucket && bucket.length > 0) {
      scanTierZoneBucketWithPrune(empIndex, bucket, query.resContact, query.bucketQuery);
    }
  }
}

function scanZoneRingForOpenEmployer(
  empIndex: EmployerSpatialIndex,
  ring: { czx: number; czy: number; radius: number },
  query: { resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; empSlot: number; dist: number } {
  const best = { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
  const tierBuckets = empIndex.byTierZone[query.tier];
  if (!tierBuckets) return best;
  const x0 = Math.max(0, ring.czx - ring.radius);
  const x1 = Math.min(TRAFFIC_ZONE_DIM - 1, ring.czx + ring.radius);
  const y0 = Math.max(0, ring.czy - ring.radius);
  const y1 = Math.min(TRAFFIC_ZONE_DIM - 1, ring.czy + ring.radius);
  const rowQuery = {
    resContact: query.resContact,
    bucketQuery: { tier: query.tier, indOnly: query.indOnly, best },
  };

  for (let zy = y0; zy <= y1; zy++) {
    scanZoneRowForOpenEmployer(
      empIndex,
      tierBuckets,
      { rowOff: zy * TRAFFIC_ZONE_DIM, x0, x1, borderOnly: ring.radius > 0 && zy > y0 && zy < y1 },
      rowQuery,
    );
  }
  return best;
}

function findFallbackOpenEmployer(
  empIndex: EmployerSpatialIndex,
  params: { res: SyncBuilding; resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; empSlot: number; dist: number } {
  if (!hasAnyOpenJobsInComp(empIndex, params.resContact.componentId, params.tier, params.indOnly)) {
    return { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
  }
  const czx = clampInt(params.res.anchorX >> TRAFFIC_ZONE_SHIFT, 0, TRAFFIC_ZONE_DIM - 1);
  const czy = clampInt(params.res.anchorY >> TRAFFIC_ZONE_SHIFT, 0, TRAFFIC_ZONE_DIM - 1);
  for (let radius = 0; radius < TRAFFIC_ZONE_DIM; radius++) {
    const found = scanZoneRingForOpenEmployer(empIndex, { czx, czy, radius }, params);
    if (found.empId >= 0) return found;
  }
  return { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
}

function resolveNearestOpenEmployerForTier(
  empIndex: EmployerSpatialIndex,
  shortest: RoadMultiSourceResult | null,
  params: { res: SyncBuilding; resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; empSlot: number; dist: number } {
  if (!shortest) return { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
  const q = queryNearestSourceFromContact(shortest, params.resContact);
  if (q.sourceId >= 0 && q.dist < ROAD_DIST_INF) {
    const empSlot = lookupBuildingDenseSlot(empIndex.index, q.sourceId);
    if (empSlot >= 0 && i32At(empIndex.openBySlotStar, (empSlot << 2) + params.tier) > 0) {
      return { empId: q.sourceId, empSlot, dist: q.dist };
    }
  }
  return findFallbackOpenEmployer(empIndex, params);
}

function chooseEmployerForSingleStep(ctx: {
  res: SyncBuilding;
  resContact: RoadContact;
  tier: number;
  indOnly: boolean;
  existingEmpIds: ReadonlySet<number>;
  empIndex: EmployerSpatialIndex;
  shortest: RoadMultiSourceResult | null;
  config: BalanceConfig;
}): { empId: number; empSlot: number; dist: number } | undefined {
  const nearest = resolveNearestOpenEmployerForTier(ctx.empIndex, ctx.shortest, ctx);
  const limit =
    nearest.dist < ROAD_DIST_INF
      ? Math.trunc(
          (nearest.dist * ctx.config.growth.existingGroupDistanceMultiplierBps) / BPS_SCALE,
        )
      : ROAD_DIST_INF - 1;
  const existingPick = pickExistingEmployerForTier(ctx.empIndex, ctx.existingEmpIds, {
    resContact: ctx.resContact,
    tier: ctx.tier,
    indOnly: ctx.indOnly,
    maxDistAllowed: limit,
  });
  if (existingPick.empId >= 0) return existingPick;
  if (
    ctx.existingEmpIds.size >= ctx.config.growth.maxEmployersPerResidential ||
    nearest.empId < 0
  ) {
    return undefined;
  }
  return nearest;
}

function assignBatchToSingleTier(
  state: CitySimState,
  ctx: {
    res: SyncBuilding;
    resContact: RoadContact;
    edu: number;
    rem: number;
    tier: number;
    indOnly: boolean;
    existingEmpIds: Set<number>;
    empIndex: EmployerSpatialIndex;
    shortest: RoadMultiSourceResult | null;
    config: BalanceConfig;
  },
): number {
  if (!hasAnyOpenJobsInComp(ctx.empIndex, ctx.resContact.componentId, ctx.tier, ctx.indOnly)) {
    return 0;
  }
  let rem = ctx.rem;
  let matched = 0;

  while (rem > 0) {
    const chosen = chooseEmployerForSingleStep(ctx);
    if (!chosen || chosen.empSlot < 0) break;
    const avail = i32At(ctx.empIndex.openBySlotStar, (chosen.empSlot << 2) + ctx.tier);
    if (avail <= 0) break;

    const take = rem < avail ? rem : avail;
    if (!state.buildings.has(ctx.res.id) || !state.buildings.has(chosen.empId)) break;
    consumeEmployerOpenSlot(ctx.empIndex, chosen.empSlot, ctx.tier, take);
    ctx.existingEmpIds.add(chosen.empId);
    state.jobAssignments.push({
      residentialId: ctx.res.id,
      employerId: chosen.empId,
      edu: ctx.edu,
      count: take,
      transitRatioBps: 0,
      commuteMinutes: Math.max(1, Math.trunc((chosen.dist * 80) / 100)),
    });
    rem -= take;
    matched += take;
  }
  return matched;
}

/** 分片找工作会话状态（供整点管道将 4 档最短路与住宅分配拆成独立微步）。 */
export interface JobMatchingSession {
  readonly state: CitySimState;
  readonly roadGraph: RoadGraph;
  readonly buildingsVersion: number;
  readonly buildingStatusVersion: number;
  readonly buildingMetaVersion: number;
  readonly jobAssignmentsVersion: number;
  aborted: boolean;
  readonly index: BuildingDenseIndex;
  readonly lookup: RoadTileGraphLookup;
  readonly resAssignedEdu: Int32Array;
  readonly hasVocational: boolean;
  readonly config: BalanceConfig;
  readonly unassignedResSlots: readonly number[];
  readonly totalUnassigned: number;
  readonly empIndex: EmployerSpatialIndex;
  readonly seedsByTier: readonly (readonly RoadMultiSourceSeed[])[];
  readonly ind3Seeds: readonly RoadMultiSourceSeed[];
  readonly generalPaths: (RoadMultiSourceResult | null)[];
  vocationalInd3Path: RoadMultiSourceResult | null;
  readonly employersByRes: Map<number, Set<number>>;
  newlyMatchedAccum: number;
  remainingUnemployedAccum: number;
}

function sumHouseUnassigned(res: SyncBuilding, base: number, resArr: Int32Array): number {
  const r = res.residentsByEdu;
  let sum = 0;
  const d0 = r[0] - i32At(resArr, base);
  if (d0 > 0) sum += d0;
  const d1 = r[1] - i32At(resArr, base + 1);
  if (d1 > 0) sum += d1;
  const d2 = r[2] - i32At(resArr, base + 2);
  if (d2 > 0) sum += d2;
  const d3 = r[3] - i32At(resArr, base + 3);
  if (d3 > 0) sum += d3;
  return sum;
}

function collectUnassignedResidentialSlots(
  index: BuildingDenseIndex,
  resArr: Int32Array,
): { slots: number[]; totalUnassigned: number } {
  const slots: number[] = [];
  let totalUnassigned = 0;
  const all = index.all;
  const resSlots = index.residentialSlots;
  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const res = all[slot];
    if (!res || res.status === 'constructing' || res.status === 'vacating') continue;
    const u = sumHouseUnassigned(res, slot << 2, resArr);
    if (u > 0) {
      slots.push(slot);
      totalUnassigned += u;
    }
  }
  return { slots, totalUnassigned };
}

function buildEmployersByResForSlots(
  state: CitySimState,
  index: BuildingDenseIndex,
  unassignedSlots: readonly number[],
): Map<number, Set<number>> {
  const wanted = new Set<number>();
  for (const slot of unassignedSlots) {
    const b = index.all[slot];
    if (b) wanted.add(b.id);
  }
  const map = new Map<number, Set<number>>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0 || !wanted.has(row.residentialId)) continue;
    let set = map.get(row.residentialId);
    if (!set) {
      set = new Set<number>();
      map.set(row.residentialId, set);
    }
    set.add(row.employerId);
  }
  return map;
}

function countTotalUnassignedOnly(index: BuildingDenseIndex, resArr: Int32Array): number {
  let totalUnassigned = 0;
  const all = index.all;
  const resSlots = index.residentialSlots;
  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const res = all[slot];
    if (!res || res.status === 'constructing' || res.status === 'vacating') continue;
    totalUnassigned += sumHouseUnassigned(res, slot << 2, resArr);
  }
  return totalUnassigned;
}

function createJobMatchingSession(params: {
  state: CitySimState;
  index: BuildingDenseIndex;
  lookup: RoadTileGraphLookup;
  resAssignedEdu: Int32Array;
  hasVocational: boolean;
  config: BalanceConfig;
  unassignedResSlots: number[];
  totalUnassigned: number;
  built: ReturnType<typeof buildEmployerSpatialIndexAndSeeds>;
}): JobMatchingSession {
  const { state } = params;
  return {
    state,
    roadGraph: state.roadGraph,
    buildingsVersion: state.buildingsVersion,
    buildingStatusVersion: state.buildingStatusVersion,
    buildingMetaVersion: state.buildingMetaVersion,
    jobAssignmentsVersion: state.jobAssignmentsVersion,
    aborted: false,
    index: params.index,
    lookup: params.lookup,
    resAssignedEdu: params.resAssignedEdu,
    hasVocational: params.hasVocational,
    config: params.config,
    unassignedResSlots: params.unassignedResSlots,
    totalUnassigned: params.totalUnassigned,
    ...params.built,
    generalPaths: [null, null, null, null],
    vocationalInd3Path: null,
    employersByRes: buildEmployersByResForSlots(state, params.index, params.unassignedResSlots),
    newlyMatchedAccum: 0,
    remainingUnemployedAccum: 0,
  };
}

/** 准备找工作会话；若全城无未分配居民或无任何空岗位则立即返回快捷结果（O(1) 跳过最短路）。 */
export function beginJobMatchingSession(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  skipEarlyUnemployedCount = false,
): { session: JobMatchingSession | null; earlySummary: JobMatchingSummary } {
  ensureRoadGraphFresh(state, config);
  const index = getBuildingDenseIndex(state);
  const jobCache = getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes);
  const hasVocational = hasStateRewardBuilding(state, 'vocational_college');
  const openTierMask = getCachedZeroOpenTierMask(state, index, hasVocational)
    ? 0
    : computeEmployerOpenByStarIntoBuf(
        index,
        jobCache.empAssignedEdu,
        acquireEmpOpenStarBuf(index.count),
        hasVocational,
      );
  recordOpenTierMaskCache(state, index, hasVocational, openTierMask);
  if (openTierMask === 0) {
    return {
      session: null,
      earlySummary: {
        newlyMatched: 0,
        remainingUnemployed: skipEarlyUnemployedCount
          ? 0
          : countTotalUnassignedOnly(index, jobCache.resAssignedEdu),
      },
    };
  }
  const { slots: unassignedResSlots, totalUnassigned } = collectUnassignedResidentialSlots(
    index,
    jobCache.resAssignedEdu,
  );
  if (unassignedResSlots.length === 0) {
    return { session: null, earlySummary: { newlyMatched: 0, remainingUnemployed: 0 } };
  }
  const lookup = getCachedRoadTileGraphLookup(state);
  const built = buildEmployerSpatialIndexAndSeeds(
    state,
    index,
    lookup,
    EMP_OPEN_STAR_BUF,
    hasVocational,
  );
  return {
    session: createJobMatchingSession({
      state,
      index,
      lookup,
      resAssignedEdu: jobCache.resAssignedEdu,
      hasVocational,
      config,
      unassignedResSlots,
      totalUnassigned,
      built,
    }),
    earlySummary: { newlyMatched: 0, remainingUnemployed: totalUnassigned },
  };
}

/** 判断跨帧分片找工作会话是否仍与当前路网、建筑和就业分配状态一致。 */
export function isJobMatchingSessionValid(session: JobMatchingSession): boolean {
  const { state } = session;
  return (
    !session.aborted &&
    !state.roadGraphDirty &&
    state.roadGraph === session.roadGraph &&
    state.buildingsVersion === session.buildingsVersion &&
    state.buildingStatusVersion === session.buildingStatusVersion &&
    state.buildingMetaVersion === session.buildingMetaVersion &&
    state.jobAssignmentsVersion === session.jobAssignmentsVersion
  );
}

/** 执行单个学历/岗位星级档位（0..3）的多源最短路计算（零数组分配复用缓冲）。 */
export function stepJobMatchingTierPath(session: JobMatchingSession, tier: number): void {
  if (!isJobMatchingSessionValid(session)) {
    session.aborted = true;
    return;
  }
  const graph = session.roadGraph;
  const seeds = session.seedsByTier[tier] ?? [];
  const bufs = acquirePathBuffers(tier, graph.nodeCount);
  session.generalPaths[tier] = runMultiSourceRoadDijkstra(graph, seeds, ROAD_DIST_INF - 1, bufs);
  if (tier === 2 && session.hasVocational) {
    const indBufs = acquirePathBuffers(4, graph.nodeCount);
    session.vocationalInd3Path = runMultiSourceRoadDijkstra(
      graph,
      session.ind3Seeds,
      ROAD_DIST_INF - 1,
      indBufs,
    );
  }
}

function matchSingleEduBatchInSession(
  session: JobMatchingSession,
  res: SyncBuilding,
  resContact: RoadContact,
  existingEmpIds: Set<number>,
  batch: { edu: number; unassigned: number },
): number {
  let rem = batch.unassigned;
  let matched = 0;
  for (const tier of getEligibleJobTiersForEdu(batch.edu, session.hasVocational)) {
    if (rem <= 0) break;
    const indOnly = batch.edu < 2 && tier === 2;
    const shortest = indOnly ? session.vocationalInd3Path : (session.generalPaths[tier] ?? null);
    const taken = assignBatchToSingleTier(session.state, {
      res,
      resContact,
      edu: batch.edu,
      rem,
      tier,
      indOnly,
      existingEmpIds,
      empIndex: session.empIndex,
      shortest,
      config: session.config,
    });
    rem -= taken;
    matched += taken;
  }
  return matched;
}

function matchSingleHouseInSession(
  session: JobMatchingSession,
  resSlot: number,
): { matched: number; unemployed: number } {
  const res = session.index.all[resSlot];
  if (!res || !session.state.buildings.has(res.id)) return { matched: 0, unemployed: 0 };
  const resContact = getCachedBuildingRoadContact(
    session.state,
    session.index,
    resSlot,
    session.lookup,
  );
  let existingEmpIds = session.employersByRes.get(res.id);
  if (!existingEmpIds) {
    existingEmpIds = new Set<number>();
    session.employersByRes.set(res.id, existingEmpIds);
  }
  const base = resSlot << 2;
  let matched = 0;
  let unemployed = 0;

  for (let edu = 3; edu >= 0; edu--) {
    const unassigned = Math.max(
      0,
      atZero(res.residentsByEdu, edu) - i32At(session.resAssignedEdu, base + edu),
    );
    if (unassigned <= 0) continue;
    if (!resContact) {
      unemployed += unassigned;
      continue;
    }
    const taken = matchSingleEduBatchInSession(session, res, resContact, existingEmpIds, {
      edu,
      unassigned,
    });
    matched += taken;
    unemployed += unassigned - taken;
  }
  return { matched, unemployed };
}

function abortStaleJobMatchingSession(session: JobMatchingSession): JobMatchingSummary {
  session.aborted = true;
  if (session.newlyMatchedAccum > 0) {
    const { buildings } = session.state;
    session.state.jobAssignments = mergeAndSortJobAssignments(
      session.state.jobAssignments.filter(
        (r) => buildings.has(r.residentialId) && buildings.has(r.employerId),
      ),
    );
    session.state.jobAssignmentsVersion += 1;
    session.newlyMatchedAccum = 0;
  }
  return { newlyMatched: 0, remainingUnemployed: 0 };
}

/** 按分片区间执行部分住宅的找工作分配（`sliceIndex` 从 0 到 `totalSlices - 1`）。 */
export function stepJobMatchingAssignSlice(
  session: JobMatchingSession,
  sliceIndex: number,
  totalSlices: number,
): JobMatchingSummary | undefined {
  if (!isJobMatchingSessionValid(session)) {
    const res = abortStaleJobMatchingSession(session);
    return sliceIndex + 1 < totalSlices ? undefined : res;
  }
  const n = session.unassignedResSlots.length;
  const start = Math.trunc((n * sliceIndex) / totalSlices);
  const end = Math.trunc((n * (sliceIndex + 1)) / totalSlices);
  for (let i = start; i < end; i++) {
    const resSlot = session.unassignedResSlots[i] ?? 0;
    const r = matchSingleHouseInSession(session, resSlot);
    session.newlyMatchedAccum += r.matched;
    session.remainingUnemployedAccum += r.unemployed;
  }
  if (sliceIndex + 1 < totalSlices) return undefined;
  if (session.newlyMatchedAccum > 0) {
    session.state.jobAssignments = mergeAndSortJobAssignments(session.state.jobAssignments);
    session.state.jobAssignmentsVersion += 1;
  }
  return {
    newlyMatched: session.newlyMatchedAccum,
    remainingUnemployed: session.remainingUnemployedAccum,
  };
}

/** 完成找工作会话：按住宅 ID 升序分配未就业居民并合并排序分配表。 */
export function finishJobMatchingSession(session: JobMatchingSession): JobMatchingSummary {
  return (
    stepJobMatchingAssignSlice(session, 0, 1) ?? {
      newlyMatched: session.newlyMatchedAccum,
      remainingUnemployed: session.remainingUnemployedAccum,
    }
  );
}

/**
 * 每小时对 4 档学历各跑一次多源最短路找工作：
 * 优先已有雇主组（距最近空岗 ≤ 1.5 倍，受每宅最多 8 家雇主约束），否则填最近对口空岗或降档匹配。
 */
export function stepJobMatching(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): JobMatchingSummary {
  const { session, earlySummary } = beginJobMatchingSession(state, config);
  if (!session) return earlySummary;
  for (let tier = 0; tier < 4; tier++) {
    stepJobMatchingTierPath(session, tier);
  }
  return finishJobMatchingSession(session);
}

function commitJobSwitchMove(
  state: CitySimState,
  row: JobAssignmentRow,
  target: {
    empId: number;
    empSlot: number;
    tier: number;
    moveMax: number;
    newCommute: number;
    existingEmpIds: Set<number>;
    empIndex: EmployerSpatialIndex;
    maxEmps: number;
  },
): number {
  if (target.empId < 0 || target.empSlot < 0 || target.empId === row.employerId) return 0;
  if (!target.existingEmpIds.has(target.empId) && target.existingEmpIds.size >= target.maxEmps) {
    return 0;
  }
  const avail = i32At(target.empIndex.openBySlotStar, (target.empSlot << 2) + target.tier);
  if (avail <= 0) return 0;

  const move = Math.min(target.moveMax, avail);
  consumeEmployerOpenSlot(target.empIndex, target.empSlot, target.tier, move);
  row.count -= move;
  target.existingEmpIds.add(target.empId);
  state.jobAssignments.push({
    residentialId: row.residentialId,
    employerId: target.empId,
    edu: row.edu,
    count: move,
    transitRatioBps: 0,
    commuteMinutes: target.newCommute,
  });
  return move;
}

function trySwitchUnderemployedRow(
  state: CitySimState,
  row: JobAssignmentRow,
  ctx: {
    res: SyncBuilding;
    resContact: RoadContact;
    empStars: number;
    existingEmpIds: Set<number>;
    empIndex: EmployerSpatialIndex;
    generalPaths: readonly (RoadMultiSourceResult | null)[];
    config: BalanceConfig;
  },
): number {
  const willing = Math.min(
    row.count,
    mulDivCeil(row.count, ctx.config.growth.dailyJobSwitchUnderemployedBps, BPS_SCALE),
  );
  if (willing <= 0) return 0;

  for (let targetTier = row.edu; targetTier >= ctx.empStars; targetTier--) {
    const shortest = ctx.generalPaths[targetTier] ?? null;
    const cand = resolveNearestOpenEmployerForTier(ctx.empIndex, shortest, {
      res: ctx.res,
      resContact: ctx.resContact,
      tier: targetTier,
      indOnly: false,
    });
    const moved = commitJobSwitchMove(state, row, {
      empId: cand.empId,
      empSlot: cand.empSlot,
      tier: targetTier,
      moveMax: willing,
      newCommute: Math.max(1, floorDiv(cand.dist * 80, 100)),
      existingEmpIds: ctx.existingEmpIds,
      empIndex: ctx.empIndex,
      maxEmps: ctx.config.growth.maxEmployersPerResidential,
    });
    if (moved > 0) return moved;
  }
  return 0;
}

function trySwitchLongCommuteRow(
  state: CitySimState,
  row: JobAssignmentRow,
  ctx: {
    res: SyncBuilding;
    resContact: RoadContact;
    empStars: number;
    existingEmpIds: Set<number>;
    empIndex: EmployerSpatialIndex;
    generalPaths: readonly (RoadMultiSourceResult | null)[];
    config: BalanceConfig;
  },
): number {
  const willing = Math.min(
    row.count,
    mulDivCeil(row.count, ctx.config.growth.dailyJobSwitchLongCommuteBps, BPS_SCALE),
  );
  if (willing <= 0) return 0;

  const targetTier = clampInt(ctx.empStars - 1, 0, row.edu);
  const cand = resolveNearestOpenEmployerForTier(
    ctx.empIndex,
    ctx.generalPaths[targetTier] ?? null,
    { res: ctx.res, resContact: ctx.resContact, tier: targetTier, indOnly: false },
  );
  const newCommute = Math.max(1, floorDiv(cand.dist * 80, 100));
  if (cand.empId < 0 || newCommute >= row.commuteMinutes) return 0;

  return commitJobSwitchMove(state, row, {
    empId: cand.empId,
    empSlot: cand.empSlot,
    tier: targetTier,
    moveMax: willing,
    newCommute,
    existingEmpIds: ctx.existingEmpIds,
    empIndex: ctx.empIndex,
    maxEmps: ctx.config.growth.maxEmployersPerResidential,
  });
}

function switchJobsForSingleHouse(
  state: CitySimState,
  res: SyncBuilding,
  rows: readonly JobAssignmentRow[],
  ctx: {
    resContact: RoadContact;
    empIndex: EmployerSpatialIndex;
    generalPaths: readonly (RoadMultiSourceResult | null)[];
    config: BalanceConfig;
  },
): DailyJobSwitchSummary {
  const existingEmpIds = new Set<number>(rows.map((r) => r.employerId));
  const longThreshold = ctx.config.growth.longCommuteThresholdMinutes;
  let switchedUnderemployed = 0;
  let switchedLongCommute = 0;

  for (const row of rows) {
    const empSlot = lookupBuildingDenseSlot(ctx.empIndex.index, row.employerId);
    const emp = empSlot >= 0 ? ctx.empIndex.index.all[empSlot] : undefined;
    if (row.count <= 0 || !emp) continue;
    const rowCtx = { ...ctx, res, empStars: emp.stars, existingEmpIds };
    if (row.edu >= emp.stars) {
      switchedUnderemployed += trySwitchUnderemployedRow(state, row, rowCtx);
    }
    if (row.count > 0 && row.commuteMinutes > longThreshold) {
      switchedLongCommute += trySwitchLongCommuteRow(state, row, rowCtx);
    }
  }
  return { switchedUnderemployed, switchedLongCommute };
}

function collectSlotRowsForJobSwitch(
  state: CitySimState,
  slot: number,
  hoursPerDay: number,
): Map<number, JobAssignmentRow[]> {
  const rowsByRes = new Map<number, JobAssignmentRow[]>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0 || row.residentialId % hoursPerDay !== slot) continue;
    const list = rowsByRes.get(row.residentialId);
    if (list) list.push(row);
    else rowsByRes.set(row.residentialId, [row]);
  }
  return rowsByRes;
}

function buildSwitchGeneralPaths(
  state: CitySimState,
  seedsByTier: readonly (readonly RoadMultiSourceSeed[])[],
  activeMask: number,
): (RoadMultiSourceResult | null)[] {
  const generalPaths: (RoadMultiSourceResult | null)[] = [null, null, null, null];
  for (let t = 0; t < 4; t++) {
    if ((activeMask & (1 << t)) === 0) continue;
    const bufs = acquirePathBuffers(t, state.roadGraph.nodeCount);
    generalPaths[t] = runMultiSourceRoadDijkstra(
      state.roadGraph,
      seedsByTier[t] ?? [],
      ROAD_DIST_INF - 1,
      bufs,
    );
  }
  return generalPaths;
}

function executeJobSwitchesForSlotHouses(
  state: CitySimState,
  slotHouses: readonly SyncBuilding[],
  rowsByRes: Map<number, JobAssignmentRow[]>,
  ctx: {
    index: BuildingDenseIndex;
    lookup: RoadTileGraphLookup;
    empIndex: EmployerSpatialIndex;
    generalPaths: readonly (RoadMultiSourceResult | null)[];
    config: BalanceConfig;
  },
): DailyJobSwitchSummary {
  let switchedUnderemployed = 0;
  let switchedLongCommute = 0;
  for (const res of slotHouses) {
    if (res.status === 'constructing' || res.status === 'vacating') continue;
    const rows = rowsByRes.get(res.id);
    if (!rows || rows.length === 0) continue;
    const resSlot = lookupBuildingDenseSlot(ctx.index, res.id);
    const resContact =
      resSlot >= 0
        ? getCachedBuildingRoadContact(state, ctx.index, resSlot, ctx.lookup)
        : undefined;
    if (!resContact) continue;
    const delta = switchJobsForSingleHouse(state, res, rows, {
      resContact,
      empIndex: ctx.empIndex,
      generalPaths: ctx.generalPaths,
      config: ctx.config,
    });
    switchedUnderemployed += delta.switchedUnderemployed;
    switchedLongCommute += delta.switchedLongCommute;
  }
  return { switchedUnderemployed, switchedLongCommute };
}

function resolveActiveSwitchMask(
  state: CitySimState,
  index: BuildingDenseIndex,
  jobCache: JobAssignmentsCache,
  neededTiersMask: number,
  hasVocational: boolean,
): { activeMask: number; empOpenStar: Int32Array } {
  const empOpenStar = acquireEmpOpenStarBuf(index.count);
  if (getCachedZeroOpenTierMask(state, index, hasVocational)) {
    return { activeMask: 0, empOpenStar };
  }
  const openTierMask = computeEmployerOpenByStarIntoBuf(
    index,
    jobCache.empAssignedEdu,
    empOpenStar,
    hasVocational,
  );
  recordOpenTierMaskCache(state, index, hasVocational, openTierMask);
  return { activeMask: neededTiersMask & openTierMask, empOpenStar };
}

/**
 * 每日按 `residential.id % 24 === hourSlot` 轮转执行屈才换岗（15%）与长通勤换岗（>45 分钟，20%）。
 */
export function stepDailyJobSwitch(
  state: CitySimState,
  hourSlot: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): DailyJobSwitchSummary {
  const hoursPerDay = config.time.calendar.gameHoursPerDay;
  const slot = ((hourSlot % hoursPerDay) + hoursPerDay) % hoursPerDay;
  if (state.jobAssignments.length === 0) {
    return { switchedUnderemployed: 0, switchedLongCommute: 0 };
  }
  const index = getBuildingDenseIndex(state);
  const slotHouses =
    hoursPerDay === 24
      ? (index.resBySlot24[slot] ?? [])
      : index.residentials.filter((b) => b.id % hoursPerDay === slot);
  if (slotHouses.length === 0) return { switchedUnderemployed: 0, switchedLongCommute: 0 };

  const jobCache = getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes);
  const neededTiersMask = hoursPerDay === 24 ? u8At(jobCache.slot24NeededTiersMask, slot) : 0x0f;
  if ((neededTiersMask & index.nonZeroJobStarMask) === 0) {
    return { switchedUnderemployed: 0, switchedLongCommute: 0 };
  }

  const hasVocational = hasStateRewardBuilding(state, 'vocational_college');
  const { activeMask, empOpenStar } = resolveActiveSwitchMask(
    state,
    index,
    jobCache,
    neededTiersMask,
    hasVocational,
  );
  if (activeMask === 0) return { switchedUnderemployed: 0, switchedLongCommute: 0 };

  ensureRoadGraphFresh(state, config);
  const lookup = getCachedRoadTileGraphLookup(state);
  const { empIndex, seedsByTier } = buildEmployerSpatialIndexAndSeeds(
    state,
    index,
    lookup,
    empOpenStar,
    hasVocational,
  );
  const res = executeJobSwitchesForSlotHouses(
    state,
    slotHouses,
    collectSlotRowsForJobSwitch(state, slot, hoursPerDay),
    {
      index,
      lookup,
      empIndex,
      generalPaths: buildSwitchGeneralPaths(state, seedsByTier, activeMask),
      config,
    },
  );
  if (res.switchedUnderemployed + res.switchedLongCommute > 0) {
    state.jobAssignments = mergeAndSortJobAssignments(state.jobAssignments);
    state.jobAssignmentsVersion += 1;
  }
  return res;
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
