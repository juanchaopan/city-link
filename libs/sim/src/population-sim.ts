/**
 * 人口搬进搬出、三段学历升学、四档学历多源最短路找工作、每日屈才/长通勤换岗与 C3/F4 人口汇总。
 *
 * 严格纯整数与最大余数法确定性计算，按对象 ID 升序遍历，保证跨引擎逐位一致。
 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { getSatisfactionTier } from './city-utilities-env';
import type { SatisfactionTier } from './city-utilities-env';
import type { JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivCeil, mulDivFloor } from './fixed-math';
import {
  apportionLargestRemainder,
  atZero,
  buildRoadTileGraphLookup,
  computeEmployerJobStatsMap,
  computeResidentialCapacity,
  ensureRoadGraphFresh,
  findRectRoadContact,
  getEligibleJobTiersForEdu,
  getSortedBuildings,
  hasStateRewardBuilding,
  i32At,
  mergeAndSortJobAssignments,
  queryNearestSourceFromContact,
  ROAD_DIST_INF,
  runMultiSourceRoadDijkstra,
} from './sim-helpers';
import type {
  EmployerJobStats,
  RoadContact,
  RoadMultiSourceResult,
  RoadMultiSourceSeed,
} from './sim-helpers';
import type { CitySimState } from './sim-state';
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
  const lvIdx = clampInt(cityLevel - 1, 0, 9);
  const base = config.growth.newResidentEducationBps[lvIdx] ?? [BPS_SCALE, 0, 0, 0];
  const dist: [number, number, number, number] = [base[0], base[1], base[2], base[3]];
  if (!hasStateRewardBuilding(state, 'talent_center')) return dist;

  const shift = config.growth.talentCenterShiftBps;
  const take0 = Math.min(dist[0], shift.totalShift);
  const take1 = Math.min(dist[1], shift.totalShift - take0);
  const actual = take0 + take1;
  if (actual <= 0) return dist;

  dist[0] -= take0;
  dist[1] -= take1;
  const addMid = mulDivFloor(actual, shift.toMiddle, shift.totalShift);
  dist[2] += addMid;
  dist[3] += actual - addMid;
  return dist;
}

function buildAssignedByResEdu(state: CitySimState): Map<number, [number, number, number, number]> {
  const map = new Map<number, [number, number, number, number]>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    let tuple = map.get(row.residentialId);
    if (!tuple) {
      tuple = [0, 0, 0, 0];
      map.set(row.residentialId, tuple);
    }
    const e = clampInt(row.edu, 0, 3);
    tuple[e] = (tuple[e] ?? 0) + row.count;
  }
  return map;
}

function deductEmployedResidentsOnLeave(
  state: CitySimState,
  b: SyncBuilding,
  fromEmployed: number,
  assigned: [number, number, number, number],
): void {
  const rows = state.jobAssignments
    .filter((r) => r.residentialId === b.id && r.count > 0)
    .sort((a, c) => a.employerId - c.employerId || a.edu - c.edu);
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
  state: CitySimState,
  b: SyncBuilding,
  leaveCount: number,
  assignedByResEdu: Map<number, [number, number, number, number]>,
): void {
  const assigned = assignedByResEdu.get(b.id) ?? [0, 0, 0, 0];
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
    deductEmployedResidentsOnLeave(state, b, fromEmployed, assigned);
  }
}

function applySingleHouseMoveInOut(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    eduDistBps: readonly [number, number, number, number];
    assignedByResEdu: Map<number, [number, number, number, number]>;
    config: BalanceConfig;
  },
): { movedIn: number; movedOut: number } {
  const sat =
    state.buildingRuntime.get(b.id)?.satisfaction ?? ctx.config.growth.satisfaction.baseScore;
  const tier = getSatisfactionTier(sat, ctx.config);
  const pop = b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
  if (tier === 0) {
    if (pop <= 0) return { movedIn: 0, movedOut: 0 };
    const leave = Math.min(
      pop,
      mulDivCeil(pop, ctx.config.growth.moveOutRateVeryPoorBps, BPS_SCALE),
    );
    removeResidentsFromBuilding(state, b, leave, ctx.assignedByResEdu);
    return { movedIn: 0, movedOut: leave };
  }
  const vacant = Math.max(0, computeResidentialCapacity(b, ctx.config) - pop);
  const enter =
    vacant > 0
      ? Math.min(vacant, mulDivCeil(vacant, getMoveInRateBps(tier, ctx.config), BPS_SCALE))
      : 0;
  if (enter <= 0) return { movedIn: 0, movedOut: 0 };
  const splits = apportionLargestRemainder(enter, ctx.eduDistBps);
  for (let e = 0; e < 4; e++) {
    b.residentsByEdu[e] = atZero(b.residentsByEdu, e) + atZero(splits, e);
  }
  return { movedIn: enter, movedOut: 0 };
}

/**
 * 每小时人口搬进搬出：按住宅满意度从高到低填空房，满意度“很差”按 8% 搬走（优先扣未分配）。
 */
export function stepPopulationMoveInOut(
  state: CitySimState,
  cityLevel: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): MoveInOutSummary {
  const eduDistBps = resolveNewResidentEduDistBps(state, cityLevel, config);
  const assignedByResEdu = buildAssignedByResEdu(state);
  const defaultSat = config.growth.satisfaction.baseScore;
  const houses = getSortedBuildings(state)
    .filter(
      (b) => b.type === 'residential' && b.status !== 'constructing' && b.status !== 'vacating',
    )
    .sort((a, b) => {
      const satA = state.buildingRuntime.get(a.id)?.satisfaction ?? defaultSat;
      const satB = state.buildingRuntime.get(b.id)?.satisfaction ?? defaultSat;
      return satB - satA || a.id - b.id;
    });

  let movedIn = 0;
  let movedOut = 0;
  for (const b of houses) {
    const delta = applySingleHouseMoveInOut(state, b, { eduDistBps, assignedByResEdu, config });
    movedIn += delta.movedIn;
    movedOut += delta.movedOut;
  }
  if (movedOut > 0) {
    state.jobAssignments = state.jobAssignments.filter((r) => r.count > 0);
  }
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

function splitBuildingJobAssignmentsOnAdvance(
  state: CitySimState,
  b: SyncBuilding,
  fromEdu: number,
  advCount: number,
  oldResidentsAtFrom: number,
): void {
  const toEdu = fromEdu + 1;
  const rows = state.jobAssignments
    .filter((r) => r.residentialId === b.id && r.edu === fromEdu && r.count > 0)
    .sort((a, c) => a.employerId - c.employerId);
  let assignedTotal = 0;
  for (const r of rows) assignedTotal += r.count;

  const unassigned = Math.max(0, oldResidentsAtFrom - assignedTotal);
  const fromAssigned = Math.max(0, advCount - unassigned);
  if (fromAssigned <= 0 || rows.length === 0) return;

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

function countResidentsAtOrAboveEdu(state: CitySimState, minEdu: number): number {
  let count = 0;
  for (const b of state.buildings.values()) {
    if (b.type !== 'residential') continue;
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
  let movedTotal = 0;
  for (let i = 0; i < eligibleHouses.length; i++) {
    const b = eligibleHouses[i];
    if (!b) continue;
    const oldFrom = atZero(b.residentsByEdu, fromEdu);
    const adv = Math.min(atZero(perHouse, i), oldFrom);
    if (adv <= 0) continue;
    b.residentsByEdu[fromEdu] = oldFrom - adv;
    b.residentsByEdu[fromEdu + 1] = atZero(b.residentsByEdu, fromEdu + 1) + adv;
    splitBuildingJobAssignmentsOnAdvance(state, b, fromEdu, adv, oldFrom);
    movedTotal += adv;
  }
  return movedTotal;
}

function advanceSingleEducationStage(
  state: CitySimState,
  eligibleHouses: readonly SyncBuilding[],
  params: { fromEdu: number; rateBps: number; capBps: number; totalPop: number },
): number {
  const { fromEdu, rateBps, capBps, totalPop } = params;
  if (eligibleHouses.length === 0 || totalPop <= 0 || rateBps <= 0) return 0;

  const headroom = Math.max(
    0,
    mulDivFloor(totalPop, capBps, BPS_SCALE) - countResidentsAtOrAboveEdu(state, fromEdu + 1),
  );
  const weights = eligibleHouses.map((b) => atZero(b.residentsByEdu, fromEdu));
  const eligiblePop = weights.reduce((acc, w) => acc + w, 0);
  const desired = computeDesiredStageAdvance(eligiblePop, rateBps, state.simHourCount);
  const actualTotal = Math.min(desired, headroom, eligiblePop);
  if (actualTotal <= 0) return 0;

  const perHouse = apportionLargestRemainder(actualTotal, weights);
  return applyPerHouseEducationAdvance(state, eligibleHouses, perHouse, fromEdu);
}

function collectSchoolCoveredHouses(
  state: CitySimState,
  houses: readonly SyncBuilding[],
  config: BalanceConfig,
): { elemCovered: SyncBuilding[]; bothCovered: SyncBuilding[] } {
  const elemSchools: SyncFacilityObject[] = [];
  const midSchools: SyncFacilityObject[] = [];
  for (const fac of state.facilities.values()) {
    if (isSchoolSubtype(fac, 'elementary')) elemSchools.push(fac);
    else if (isSchoolSubtype(fac, 'middle')) midSchools.push(fac);
  }
  const elemR = config.map.publicServices.elementarySchool.radius;
  const midR = config.map.publicServices.middleSchool.radius;
  const elemCovered: SyncBuilding[] = [];
  const bothCovered: SyncBuilding[] = [];
  for (const b of houses) {
    if (isBuildingCoveredBySchools(b, elemSchools, elemR)) {
      elemCovered.push(b);
      if (isBuildingCoveredBySchools(b, midSchools, midR)) bothCovered.push(b);
    }
  }
  return { elemCovered, bothCovered };
}

/**
 * 每小时严格按「没上学→小学→中学→大学」三段顺序推进学历，受全城上限约束并用最大余数法按住宅 ID 分配。
 */
export function stepEducationAdvance(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): EducationAdvanceSummary {
  const houses = getSortedBuildings(state).filter(
    (b) => b.type === 'residential' && b.status !== 'constructing' && b.status !== 'vacating',
  );
  const totalPop = houses.reduce(
    (sum, b) =>
      sum + b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3],
    0,
  );
  if (totalPop <= 0) return { toElementary: 0, toMiddle: 0, toUniversity: 0 };

  const { elemCovered, bothCovered } = collectSchoolCoveredHouses(state, houses, config);
  const hasLibrary = hasStateRewardBuilding(state, 'library');
  const rates = config.growth.educationAdvanceRateBps;
  const caps = config.growth.educationCapBps;

  const toElementary = advanceSingleEducationStage(state, elemCovered, {
    fromEdu: 0,
    rateBps: rates.elementary,
    capBps: caps.elementary,
    totalPop,
  });
  const toMiddle = advanceSingleEducationStage(state, bothCovered, {
    fromEdu: 1,
    rateBps: hasLibrary ? rates.middleWithLibrary : rates.middle,
    capBps: hasLibrary ? caps.middleWithLibrary : caps.middle,
    totalPop,
  });
  const toUniversity = hasStateRewardBuilding(state, 'university')
    ? advanceSingleEducationStage(state, houses, {
        fromEdu: 2,
        rateBps: rates.university,
        capBps: caps.university,
        totalPop,
      })
    : 0;

  if (toElementary + toMiddle + toUniversity > 0) {
    state.jobAssignments = mergeAndSortJobAssignments(state.jobAssignments);
  }
  return { toElementary, toMiddle, toUniversity };
}

interface EmployerSpatialIndex {
  readonly contacts: Map<number, RoadContact>;
  readonly stats: Map<number, EmployerJobStats>;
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

function estimateRoadDistBetweenContacts(a: RoadContact, b: RoadContact): number {
  if (a.segmentId === b.segmentId) {
    return Math.abs(a.pos - b.pos);
  }
  const ax = a.roadTile & 255;
  const ay = a.roadTile >> 8;
  const bx = b.roadTile & 255;
  const by = b.roadTile >> 8;
  return Math.abs(ax - bx) + Math.abs(ay - by);
}

function registerEmployerInSpatialIndex(
  b: SyncBuilding,
  contact: RoadContact,
  st: EmployerJobStats,
  index: EmployerSpatialIndex,
): void {
  const zIdx = zoneIndexOfBuilding(b);
  const compBase = contact.componentId * 4;
  for (let t = 0; t < 4; t++) {
    const open = atZero(st.openByStar, t);
    if (open <= 0) continue;
    index.byTierZone[t]?.[zIdx]?.push(b.id);
    index.openByCompTier[compBase + t] = i32At(index.openByCompTier, compBase + t) + open;
  }
  if (b.type === 'industrial' && st.openByStar[2] > 0) {
    index.openInd3ByComp[contact.componentId] =
      i32At(index.openInd3ByComp, contact.componentId) + st.openByStar[2];
  }
}

function buildEmployerSpatialIndex(
  state: CitySimState,
  buildings: readonly SyncBuilding[],
  lookup: ReturnType<typeof buildRoadTileGraphLookup>,
  hasVocational: boolean,
): EmployerSpatialIndex {
  const compCount = Math.max(1, state.roadGraph.componentCount);
  const index: EmployerSpatialIndex = {
    contacts: new Map<number, RoadContact>(),
    stats: computeEmployerJobStatsMap(state, hasVocational),
    byTierZone: Array.from({ length: 4 }, () =>
      Array.from({ length: TRAFFIC_ZONE_COUNT }, () => []),
    ),
    openByCompTier: new Int32Array(compCount * 4),
    openInd3ByComp: new Int32Array(compCount),
    compCount,
  };

  for (const b of buildings) {
    if (b.type === 'residential' || !isObjectOperational(b.status)) continue;
    const contact = findRectRoadContact(lookup, b, b.doorRoadId);
    if (!contact || contact.componentId < 0) continue;
    index.contacts.set(b.id, contact);
    const st = index.stats.get(b.id);
    if (st) registerEmployerInSpatialIndex(b, contact, st, index);
  }
  return index;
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
  state: CitySimState,
  empIndex: EmployerSpatialIndex,
  empId: number,
  tier: number,
  take: number,
): void {
  const st = empIndex.stats.get(empId);
  if (!st) return;
  st.openByStar[tier] = Math.max(0, atZero(st.openByStar, tier) - take);
  const compId = empIndex.contacts.get(empId)?.componentId ?? -1;
  if (compId < 0 || compId >= empIndex.compCount) return;
  const idx = compId * 4 + tier;
  empIndex.openByCompTier[idx] = Math.max(0, i32At(empIndex.openByCompTier, idx) - take);
  if (tier === 2 && state.buildings.get(empId)?.type === 'industrial') {
    empIndex.openInd3ByComp[compId] = Math.max(0, i32At(empIndex.openInd3ByComp, compId) - take);
  }
}

function pushEmployerSeeds(
  b: SyncBuilding,
  contact: RoadContact,
  st: EmployerJobStats,
  buckets: {
    seedsByTier: RoadMultiSourceSeed[][];
    ind3Seeds: RoadMultiSourceSeed[];
    hasVocational: boolean;
  },
): void {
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
    if (atZero(st.openByStar, t) > 0) buckets.seedsByTier[t]?.push(seed);
  }
  if (buckets.hasVocational && b.type === 'industrial' && st.openByStar[2] > 0) {
    buckets.ind3Seeds.push(seed);
  }
}

function buildTierShortestPaths(
  state: CitySimState,
  buildings: readonly SyncBuilding[],
  empIndex: EmployerSpatialIndex,
  hasVocational: boolean,
): {
  readonly general: readonly RoadMultiSourceResult[];
  readonly vocationalInd3: RoadMultiSourceResult | null;
} {
  const seedsByTier: RoadMultiSourceSeed[][] = [[], [], [], []];
  const ind3Seeds: RoadMultiSourceSeed[] = [];
  for (const b of buildings) {
    if (b.type === 'residential' || !isObjectOperational(b.status)) continue;
    const contact = empIndex.contacts.get(b.id);
    const st = empIndex.stats.get(b.id);
    if (contact && st) {
      pushEmployerSeeds(b, contact, st, { seedsByTier, ind3Seeds, hasVocational });
    }
  }
  return {
    general: seedsByTier.map((seeds) => runMultiSourceRoadDijkstra(state.roadGraph, seeds)),
    vocationalInd3: hasVocational ? runMultiSourceRoadDijkstra(state.roadGraph, ind3Seeds) : null,
  };
}

function isEmployerCandidateOpen(
  state: CitySimState,
  empIndex: EmployerSpatialIndex,
  empId: number,
  filter: { compId: number; tier: number; indOnly: boolean },
): RoadContact | undefined {
  const st = empIndex.stats.get(empId);
  if (!st || atZero(st.openByStar, filter.tier) <= 0) return undefined;
  if (filter.indOnly && state.buildings.get(empId)?.type !== 'industrial') return undefined;
  const empContact = empIndex.contacts.get(empId);
  return empContact?.componentId === filter.compId ? empContact : undefined;
}

function pickBestEmployerFromIds(
  state: CitySimState,
  empIndex: EmployerSpatialIndex,
  empIds: readonly number[],
  query: {
    resContact: RoadContact;
    tier: number;
    indOnly: boolean;
    maxDistAllowed: number;
    best: { empId: number; dist: number };
  },
): void {
  const filter = { compId: query.resContact.componentId, tier: query.tier, indOnly: query.indOnly };
  for (const empId of empIds) {
    const empContact = isEmployerCandidateOpen(state, empIndex, empId, filter);
    if (!empContact) continue;
    const d = estimateRoadDistBetweenContacts(query.resContact, empContact);
    if (d > query.maxDistAllowed) continue;
    const better =
      d < query.best.dist ||
      (d === query.best.dist && (query.best.empId < 0 || empId < query.best.empId));
    if (better) {
      query.best.dist = d;
      query.best.empId = empId;
    }
  }
}

function isBetterEmployerCandidate(
  empId: number,
  dist: number,
  best: { empId: number; dist: number },
): boolean {
  if (dist < best.dist) return true;
  if (dist > best.dist) return false;
  return best.empId < 0 || empId < best.empId;
}

function scanTierZoneBucketWithPrune(
  state: CitySimState,
  empIndex: EmployerSpatialIndex,
  bucket: number[],
  query: {
    resContact: RoadContact;
    tier: number;
    indOnly: boolean;
    best: { empId: number; dist: number };
  },
): void {
  let write = 0;
  for (let i = 0; i < bucket.length; i++) {
    const empId = atZero(bucket, i);
    const st = empIndex.stats.get(empId);
    if (!st || atZero(st.openByStar, query.tier) <= 0) continue;
    bucket[write] = empId;
    write += 1;
    if (query.indOnly && state.buildings.get(empId)?.type !== 'industrial') continue;
    const empContact = empIndex.contacts.get(empId);
    if (empContact?.componentId !== query.resContact.componentId) continue;
    const d = estimateRoadDistBetweenContacts(query.resContact, empContact);
    if (isBetterEmployerCandidate(empId, d, query.best)) {
      query.best.dist = d;
      query.best.empId = empId;
    }
  }
  bucket.length = write;
}

function isInsideRingInterior(
  zx: number,
  zy: number,
  bounds: { x0: number; x1: number; y0: number; y1: number; radius: number },
): boolean {
  return bounds.radius > 0 && zx > bounds.x0 && zx < bounds.x1 && zy > bounds.y0 && zy < bounds.y1;
}

function scanZoneRingForOpenEmployer(
  state: CitySimState,
  empIndex: EmployerSpatialIndex,
  ring: { czx: number; czy: number; radius: number },
  query: { resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; dist: number } {
  const best = { empId: -1, dist: ROAD_DIST_INF };
  const tierBuckets = empIndex.byTierZone[query.tier];
  if (!tierBuckets) return best;
  const bounds = {
    x0: Math.max(0, ring.czx - ring.radius),
    x1: Math.min(TRAFFIC_ZONE_DIM - 1, ring.czx + ring.radius),
    y0: Math.max(0, ring.czy - ring.radius),
    y1: Math.min(TRAFFIC_ZONE_DIM - 1, ring.czy + ring.radius),
    radius: ring.radius,
  };
  for (let zy = bounds.y0; zy <= bounds.y1; zy++) {
    for (let zx = bounds.x0; zx <= bounds.x1; zx++) {
      if (isInsideRingInterior(zx, zy, bounds)) continue;
      const bucket = tierBuckets[zy * TRAFFIC_ZONE_DIM + zx];
      if (bucket && bucket.length > 0) {
        scanTierZoneBucketWithPrune(state, empIndex, bucket, { ...query, best });
      }
    }
  }
  return best;
}

function findFallbackOpenEmployer(
  state: CitySimState,
  empIndex: EmployerSpatialIndex,
  params: { res: SyncBuilding; resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; dist: number } {
  if (!hasAnyOpenJobsInComp(empIndex, params.resContact.componentId, params.tier, params.indOnly)) {
    return { empId: -1, dist: ROAD_DIST_INF };
  }
  const czx = clampInt(params.res.anchorX >> TRAFFIC_ZONE_SHIFT, 0, TRAFFIC_ZONE_DIM - 1);
  const czy = clampInt(params.res.anchorY >> TRAFFIC_ZONE_SHIFT, 0, TRAFFIC_ZONE_DIM - 1);
  for (let radius = 0; radius < TRAFFIC_ZONE_DIM; radius++) {
    const found = scanZoneRingForOpenEmployer(state, empIndex, { czx, czy, radius }, params);
    if (found.empId >= 0) return found;
  }
  return { empId: -1, dist: ROAD_DIST_INF };
}

function pickExistingEmployerForTier(
  state: CitySimState,
  empIndex: EmployerSpatialIndex,
  existingEmpIds: ReadonlySet<number>,
  params: { resContact: RoadContact; tier: number; indOnly: boolean; maxDistAllowed: number },
): { empId: number; dist: number } {
  const best = { empId: -1, dist: ROAD_DIST_INF };
  const sortedIds = Array.from(existingEmpIds).sort((a, b) => a - b);
  pickBestEmployerFromIds(state, empIndex, sortedIds, { ...params, best });
  return best;
}

function resolveNearestOpenEmployerForTier(
  state: CitySimState,
  empIndex: EmployerSpatialIndex,
  shortest: RoadMultiSourceResult | null,
  params: { res: SyncBuilding; resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; dist: number } {
  if (!shortest) return { empId: -1, dist: ROAD_DIST_INF };
  const q = queryNearestSourceFromContact(shortest, params.resContact);
  if (q.sourceId >= 0 && q.dist < ROAD_DIST_INF) {
    const st = empIndex.stats.get(q.sourceId);
    if (st && atZero(st.openByStar, params.tier) > 0) {
      return { empId: q.sourceId, dist: q.dist };
    }
  }
  return findFallbackOpenEmployer(state, empIndex, params);
}

function chooseEmployerForSingleStep(
  state: CitySimState,
  ctx: {
    res: SyncBuilding;
    resContact: RoadContact;
    tier: number;
    indOnly: boolean;
    existingEmpIds: ReadonlySet<number>;
    empIndex: EmployerSpatialIndex;
    shortest: RoadMultiSourceResult | null;
    config: BalanceConfig;
  },
): { empId: number; dist: number } | undefined {
  const nearest = resolveNearestOpenEmployerForTier(state, ctx.empIndex, ctx.shortest, ctx);
  const limit =
    nearest.dist < ROAD_DIST_INF
      ? mulDivFloor(nearest.dist, ctx.config.growth.existingGroupDistanceMultiplierBps, BPS_SCALE)
      : ROAD_DIST_INF - 1;
  const existingPick = pickExistingEmployerForTier(state, ctx.empIndex, ctx.existingEmpIds, {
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
    const chosen = chooseEmployerForSingleStep(state, ctx);
    if (!chosen) break;
    const st = ctx.empIndex.stats.get(chosen.empId);
    const avail = st ? atZero(st.openByStar, ctx.tier) : 0;
    if (!st || avail <= 0) break;

    const take = Math.min(rem, avail);
    consumeEmployerOpenSlot(state, ctx.empIndex, chosen.empId, ctx.tier, take);
    ctx.existingEmpIds.add(chosen.empId);
    state.jobAssignments.push({
      residentialId: ctx.res.id,
      employerId: chosen.empId,
      edu: ctx.edu,
      count: take,
      transitRatioBps: 0,
      commuteMinutes: Math.max(1, floorDiv(chosen.dist * 80, 100)),
    });
    rem -= take;
    matched += take;
  }
  return matched;
}

function matchWorkerBatchForEdu(
  state: CitySimState,
  ctx: {
    res: SyncBuilding;
    resContact: RoadContact;
    edu: number;
    unassigned: number;
    existingEmpIds: Set<number>;
    empIndex: EmployerSpatialIndex;
    paths: ReturnType<typeof buildTierShortestPaths>;
    hasVocational: boolean;
    config: BalanceConfig;
  },
): number {
  let rem = ctx.unassigned;
  let matched = 0;
  for (const tier of getEligibleJobTiersForEdu(ctx.edu, ctx.hasVocational)) {
    if (rem <= 0) break;
    const indOnly = ctx.edu < 2 && tier === 2;
    const shortest = indOnly ? ctx.paths.vocationalInd3 : (ctx.paths.general[tier] ?? null);
    const taken = assignBatchToSingleTier(state, { ...ctx, rem, tier, indOnly, shortest });
    rem -= taken;
    matched += taken;
  }
  return matched;
}

function buildEmployersByResMap(state: CitySimState): Map<number, Set<number>> {
  const map = new Map<number, Set<number>>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    let set = map.get(row.residentialId);
    if (!set) {
      set = new Set<number>();
      map.set(row.residentialId, set);
    }
    set.add(row.employerId);
  }
  return map;
}

function matchSingleHouseUnassigned(
  state: CitySimState,
  res: SyncBuilding,
  ctx: {
    lookup: ReturnType<typeof buildRoadTileGraphLookup>;
    assigned: readonly [number, number, number, number];
    existingEmpIds: Set<number>;
    empIndex: EmployerSpatialIndex;
    paths: ReturnType<typeof buildTierShortestPaths>;
    hasVocational: boolean;
    config: BalanceConfig;
  },
): { matched: number; unemployed: number } {
  const resContact = findRectRoadContact(ctx.lookup, res, res.doorRoadId);
  let matched = 0;
  let unemployed = 0;
  for (let edu = 3; edu >= 0; edu--) {
    const unassigned = Math.max(0, atZero(res.residentsByEdu, edu) - atZero(ctx.assigned, edu));
    if (unassigned <= 0) continue;
    if (!resContact) {
      unemployed += unassigned;
      continue;
    }
    const taken = matchWorkerBatchForEdu(state, {
      res,
      resContact,
      edu,
      unassigned,
      existingEmpIds: ctx.existingEmpIds,
      empIndex: ctx.empIndex,
      paths: ctx.paths,
      hasVocational: ctx.hasVocational,
      config: ctx.config,
    });
    matched += taken;
    unemployed += unassigned - taken;
  }
  return { matched, unemployed };
}

/**
 * 每小时对 4 档学历各跑一次多源最短路找工作：
 * 优先已有雇主组（距最近空岗 ≤ 1.5 倍，受每宅最多 8 家雇主约束），否则填最近对口空岗或降档匹配。
 */
export function stepJobMatching(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): JobMatchingSummary {
  ensureRoadGraphFresh(state, config);
  const buildings = getSortedBuildings(state);
  const hasVocational = hasStateRewardBuilding(state, 'vocational_college');
  const lookup = buildRoadTileGraphLookup(state);
  const empIndex = buildEmployerSpatialIndex(state, buildings, lookup, hasVocational);
  const paths = buildTierShortestPaths(state, buildings, empIndex, hasVocational);
  const assignedByResEdu = buildAssignedByResEdu(state);
  const employersByRes = buildEmployersByResMap(state);

  let newlyMatched = 0;
  let remainingUnemployed = 0;
  for (const res of buildings) {
    if (res.type !== 'residential' || res.status === 'constructing' || res.status === 'vacating') {
      continue;
    }
    let existingEmpIds = employersByRes.get(res.id);
    if (!existingEmpIds) {
      existingEmpIds = new Set<number>();
      employersByRes.set(res.id, existingEmpIds);
    }
    const r = matchSingleHouseUnassigned(state, res, {
      lookup,
      assigned: assignedByResEdu.get(res.id) ?? [0, 0, 0, 0],
      existingEmpIds,
      empIndex,
      paths,
      hasVocational,
      config,
    });
    newlyMatched += r.matched;
    remainingUnemployed += r.unemployed;
  }
  if (newlyMatched > 0) {
    state.jobAssignments = mergeAndSortJobAssignments(state.jobAssignments);
  }
  return { newlyMatched, remainingUnemployed };
}

function commitJobSwitchMove(
  state: CitySimState,
  row: JobAssignmentRow,
  target: {
    empId: number;
    tier: number;
    moveMax: number;
    newCommute: number;
    existingEmpIds: Set<number>;
    empIndex: EmployerSpatialIndex;
    maxEmps: number;
  },
): number {
  if (target.empId < 0 || target.empId === row.employerId) return 0;
  if (!target.existingEmpIds.has(target.empId) && target.existingEmpIds.size >= target.maxEmps) {
    return 0;
  }
  const st = target.empIndex.stats.get(target.empId);
  const avail = st ? atZero(st.openByStar, target.tier) : 0;
  if (!st || avail <= 0) return 0;

  const move = Math.min(target.moveMax, avail);
  consumeEmployerOpenSlot(state, target.empIndex, target.empId, target.tier, move);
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
    paths: ReturnType<typeof buildTierShortestPaths>;
    config: BalanceConfig;
  },
): number {
  const willing = Math.min(
    row.count,
    mulDivCeil(row.count, ctx.config.growth.dailyJobSwitchUnderemployedBps, BPS_SCALE),
  );
  if (willing <= 0) return 0;

  for (let targetTier = row.edu; targetTier >= ctx.empStars; targetTier--) {
    const shortest = ctx.paths.general[targetTier] ?? null;
    const cand = resolveNearestOpenEmployerForTier(state, ctx.empIndex, shortest, {
      res: ctx.res,
      resContact: ctx.resContact,
      tier: targetTier,
      indOnly: false,
    });
    const moved = commitJobSwitchMove(state, row, {
      empId: cand.empId,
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
    paths: ReturnType<typeof buildTierShortestPaths>;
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
    state,
    ctx.empIndex,
    ctx.paths.general[targetTier] ?? null,
    { res: ctx.res, resContact: ctx.resContact, tier: targetTier, indOnly: false },
  );
  const newCommute = Math.max(1, floorDiv(cand.dist * 80, 100));
  if (cand.empId < 0 || newCommute >= row.commuteMinutes) return 0;

  return commitJobSwitchMove(state, row, {
    empId: cand.empId,
    tier: targetTier,
    moveMax: willing,
    newCommute,
    existingEmpIds: ctx.existingEmpIds,
    empIndex: ctx.empIndex,
    maxEmps: ctx.config.growth.maxEmployersPerResidential,
  });
}

function groupJobRowsByResidential(state: CitySimState): Map<number, JobAssignmentRow[]> {
  const map = new Map<number, JobAssignmentRow[]>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    const list = map.get(row.residentialId);
    if (list) list.push(row);
    else map.set(row.residentialId, [row]);
  }
  return map;
}

function switchJobsForSingleHouse(
  state: CitySimState,
  res: SyncBuilding,
  rows: readonly JobAssignmentRow[],
  ctx: {
    resContact: RoadContact;
    empIndex: EmployerSpatialIndex;
    paths: ReturnType<typeof buildTierShortestPaths>;
    config: BalanceConfig;
  },
): DailyJobSwitchSummary {
  const existingEmpIds = new Set<number>(rows.map((r) => r.employerId));
  const longThreshold = ctx.config.growth.longCommuteThresholdMinutes;
  let switchedUnderemployed = 0;
  let switchedLongCommute = 0;

  for (const row of rows) {
    const emp = state.buildings.get(row.employerId);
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
  const buildings = getSortedBuildings(state);
  const slotHouses = buildings.filter(
    (b) =>
      b.type === 'residential' &&
      b.status !== 'constructing' &&
      b.status !== 'vacating' &&
      b.id % hoursPerDay === slot,
  );
  if (slotHouses.length === 0 || state.jobAssignments.length === 0) {
    return { switchedUnderemployed: 0, switchedLongCommute: 0 };
  }

  ensureRoadGraphFresh(state, config);
  const hasVocational = hasStateRewardBuilding(state, 'vocational_college');
  const lookup = buildRoadTileGraphLookup(state);
  const empIndex = buildEmployerSpatialIndex(state, buildings, lookup, hasVocational);
  const paths = buildTierShortestPaths(state, buildings, empIndex, hasVocational);
  const rowsByRes = groupJobRowsByResidential(state);

  let switchedUnderemployed = 0;
  let switchedLongCommute = 0;
  for (const res of slotHouses) {
    const resContact = findRectRoadContact(lookup, res, res.doorRoadId);
    const rows = rowsByRes.get(res.id);
    if (!resContact || !rows || rows.length === 0) continue;
    const delta = switchJobsForSingleHouse(state, res, rows, {
      resContact,
      empIndex,
      paths,
      config,
    });
    switchedUnderemployed += delta.switchedUnderemployed;
    switchedLongCommute += delta.switchedLongCommute;
  }
  if (switchedUnderemployed + switchedLongCommute > 0) {
    state.jobAssignments = mergeAndSortJobAssignments(state.jobAssignments);
  }
  return { switchedUnderemployed, switchedLongCommute };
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
  const residentsByEdu: [number, number, number, number] = [0, 0, 0, 0];
  const jobsByStars: [number, number, number, number] = [0, 0, 0, 0];

  for (const b of state.buildings.values()) {
    if (b.type === 'residential') {
      residentsByEdu[0] += b.residentsByEdu[0];
      residentsByEdu[1] += b.residentsByEdu[1];
      residentsByEdu[2] += b.residentsByEdu[2];
      residentsByEdu[3] += b.residentsByEdu[3];
    } else {
      jobsByStars[0] += b.jobsByStars[0];
      jobsByStars[1] += b.jobsByStars[1];
      jobsByStars[2] += b.jobsByStars[2];
      jobsByStars[3] += b.jobsByStars[3];
    }
  }

  let filledJobs = 0;
  for (const row of state.jobAssignments) {
    if (row.count > 0) filledJobs += row.count;
  }

  const totalPopulation =
    residentsByEdu[0] + residentsByEdu[1] + residentsByEdu[2] + residentsByEdu[3];
  const totalJobs = jobsByStars[0] + jobsByStars[1] + jobsByStars[2] + jobsByStars[3];
  const lvIdx = clampInt(cityLevel - 1, 0, 9);
  const starCap = config.experience.resComStarCaps[lvIdx] ?? 1;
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
