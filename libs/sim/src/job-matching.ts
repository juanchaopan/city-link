/** 找工作：没有工作的人按学历分四档，沿路网找最近的对口空岗，可以分片做。 */

import type { SyncBuilding } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { mergeAndSortJobAssignments } from './job-rows';
import {
  acquireEmpOpenStarBuf,
  acquirePathBuffers,
  buildEmployerSpatialIndexAndSeeds,
  computeEmployerOpenByStarIntoBuf,
  consumeEmployerOpenSlot,
  getCachedZeroOpenTierMask,
  hasAnyOpenJobsInComp,
  pickExistingEmployerForTier,
  recordOpenTierMaskCache,
  resolveNearestOpenEmployerForTier,
} from './employer-openings';
import type { EmployerSpatialIndex } from './employer-openings';
import {
  atZero,
  ensureRoadGraphFresh,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  getEligibleJobTiersForEdu,
  getJobAssignmentsCache,
  hasStateRewardBuilding,
  i32At,
  ROAD_DIST_INF,
  runMultiSourceRoadDijkstra,
} from './sim-helpers';
import type {
  BuildingDenseIndex,
  RoadContact,
  RoadMultiSourceResult,
  RoadMultiSourceSeed,
  RoadTileGraphLookup,
} from './sim-helpers';
import type { CitySimState, RoadGraph } from './sim-state';

/** 找工作单小时汇总结果。 */
export interface JobMatchingSummary {
  readonly newlyMatched: number;
  readonly remainingUnemployed: number;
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
    acquireEmpOpenStarBuf(index.count),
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
