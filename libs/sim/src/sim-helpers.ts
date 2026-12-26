/**
 * 模拟引擎内部共用的纯整数确定性辅助原语。
 *
 * 包含：最大余数法整数分摊、建筑容量/岗位分配、搬空线性进度缩减、
 * 路网格-图映射与平坦二叉堆多源最短路、以及奖励建筑查询。
 */

import type {
  BuildingType,
  DensityTier,
  ObjectStatus,
  SyncBuilding,
  SyncFacilityObject,
} from '@city-link/protocol';
import { getBuildingCategorySpec } from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import type { BuildingRuntimeState, JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  createDefaultBuildingRuntime,
  getRoadSegmentTiles,
  markBuildingDerivedDirty,
  OBJECT_STATUS_CODE,
  ROAD_GRADE_CODE,
  ROAD_LAYER_KIND,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState, RoadGraph, SavedVacatingBaseline } from './sim-state';
import { findRewardBuilding, isObjectOperational } from './sync-costs';

/** 多源最短路无穷大距离哨兵值。 */
export const ROAD_DIST_INF = 0x3fff_ffff;

/** 四邻域正交偏移（0=N, 1=E, 2=S, 3=W）。 */
export const ORTHO_DX = new Int8Array([0, 1, 0, -1]);
export const ORTHO_DY = new Int8Array([-1, 0, 1, 0]);

/** 建筑或设施在路网上的开门接触点。 */
export interface RoadContact {
  readonly roadTile: number;
  readonly segmentId: number;
  readonly pos: number;
  readonly gradeCode: number;
  readonly componentId: number;
  readonly nodeA: number;
  readonly distA: number;
  readonly nodeB: number;
  readonly distB: number;
  readonly doorDir: number;
}

/** 路网普通路面格到 RoadGraph 端点与分片的紧凑 TypedArray 映射。 */
export interface RoadTileGraphLookup {
  readonly segmentId: Uint32Array;
  readonly pos: Uint16Array;
  readonly gradeCode: Uint8Array;
  readonly componentId: Int32Array;
  readonly nodeA: Int32Array;
  readonly distA: Uint16Array;
  readonly nodeB: Int32Array;
  readonly distB: Uint16Array;
}

/** 多源最短路的单个起点（挂在普通路格的双向图端点上）。 */
export interface RoadMultiSourceSeed {
  readonly sourceId: number;
  readonly segmentId: number;
  readonly pos: number;
  readonly nodeA: number;
  readonly distA: number;
  readonly nodeB: number;
  readonly distB: number;
}

/** 多源最短路输出（按图节点索引记录最近距离与最近起点编号）。 */
export interface RoadMultiSourceResult {
  readonly dist: Int32Array;
  readonly sourceId: Int32Array;
  readonly segmentSources: Map<number, RoadMultiSourceSeed[]>;
}

interface VacatingBaseline {
  readonly statusSince: number;
  readonly residentsByEdu: [number, number, number, number];
  readonly jobsByStars: [number, number, number, number];
}

const VACATING_BASELINES = new WeakMap<CitySimState, Map<number, VacatingBaseline>>();

const MAX_DENSE_ID_TABLE = 131_072;

/** 市场 7 类商品/服务键对应的紧凑整数下标（0..6）。 */
export const MARKET_KEY_TO_INDEX: Readonly<Record<MarketCommodityKey, number>> = {
  agriculture: 0,
  mineral: 1,
  buildingMaterial: 2,
  industrialGood: 3,
  consumerGood: 4,
  highTech: 5,
  officeService: 6,
};

/** 四类建筑分区画刷类型。 */
export type BrushZoneType = 'residential' | 'commercial' | 'industrial' | 'agricultural';

/** 查询分区类型对应的刷子切比雪夫裁切深度（格）。 */
export function getZoneBrushDepth(
  zone: BrushZoneType,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  if (zone === 'residential') return config.growth.brushDepth.residential;
  if (zone === 'commercial') return config.growth.brushDepth.commercial;
  if (zone === 'industrial') return config.growth.brushDepth.industrial;
  return config.growth.brushDepth.agriculture;
}

/** 建筑密集索引缓存（在建筑增删 `buildingsVersion` 或元信息 `buildingMetaVersion` 变化时重建，热循环零 Map 查找）。 */
export interface BuildingDenseIndex {
  readonly version: number;
  readonly metaVersion: number;
  readonly count: number;
  readonly all: readonly SyncBuilding[];
  readonly runtimes: (BuildingRuntimeState | undefined)[];
  readonly residentials: readonly SyncBuilding[];
  readonly residentialSlots: Int32Array;
  readonly employers: readonly SyncBuilding[];
  readonly employerSlots: Int32Array;
  readonly bySlot24: readonly (readonly SyncBuilding[])[];
  readonly resBySlot24: readonly (readonly SyncBuilding[])[];
  readonly idToDense: Int32Array;
  readonly idToDenseOverflow: Map<number, number> | null;
  readonly marketKeyIdx: Int8Array;
  readonly isMall: Uint8Array;
  readonly isOffice: Uint8Array;
  readonly requiresPower: Uint8Array;
  readonly pollutionCode: Uint8Array;
  readonly nonZeroJobStarMask: number;
}

const BUILDING_INDEX_CACHE = new WeakMap<CitySimState, BuildingDenseIndex>();
const ROAD_LOOKUP_CACHE = new WeakMap<RoadGraph, RoadTileGraphLookup>();

interface BuildingContactCache {
  roadGraph: RoadGraph;
  buildingsVersion: number;
  contacts: (RoadContact | null | undefined)[];
}

interface NonActiveBuildingsCache {
  statusVersion: number;
  buildingsVersion: number;
  count: number;
  readonly vacating: SyncBuilding[];
  readonly autoBuild: SyncBuilding[];
}

const NON_ACTIVE_BUILDINGS_CACHE = new WeakMap<CitySimState, NonActiveBuildingsCache>();

function isNonActiveCacheFresh(
  state: CitySimState,
  index: BuildingDenseIndex,
  cache: NonActiveBuildingsCache,
): boolean {
  return (
    index.count > 256 &&
    cache.statusVersion === state.buildingStatusVersion &&
    cache.buildingsVersion === index.version &&
    cache.count === index.count
  );
}

/** 获取当前处于搬空/施工/重建态的建筑缓存列表（稳态全 active 时 O(1) 返回空数组）。 */
export function getNonActiveBuildingsCache(state: CitySimState): {
  readonly vacating: readonly SyncBuilding[];
  readonly autoBuild: readonly SyncBuilding[];
} {
  const index = getBuildingDenseIndex(state);
  let cache = NON_ACTIVE_BUILDINGS_CACHE.get(state);
  if (cache && isNonActiveCacheFresh(state, index, cache)) return cache;
  if (!cache) {
    cache = { statusVersion: -1, buildingsVersion: -1, count: -1, vacating: [], autoBuild: [] };
    NON_ACTIVE_BUILDINGS_CACHE.set(state, cache);
  }
  cache.vacating.length = 0;
  cache.autoBuild.length = 0;
  for (const b of index.all) {
    if (b.status === 'active') continue;
    if (b.status === 'vacating') cache.vacating.push(b);
    else if (b.status === 'constructing' || b.status === 'rebuilding') cache.autoBuild.push(b);
  }
  cache.statusVersion = state.buildingStatusVersion;
  cache.buildingsVersion = index.version;
  cache.count = index.count;
  return cache;
}

const BUILDING_CONTACT_CACHE = new WeakMap<CitySimState, BuildingContactCache>();

function encodePollutionCode(level: 'none' | 'light' | 'medium' | 'heavy'): number {
  if (level === 'heavy') return 3;
  if (level === 'medium') return 2;
  if (level === 'light') return 1;
  return 0;
}

function collectSortedBuildingsRaw(state: CitySimState): SyncBuilding[] {
  const all: SyncBuilding[] = [];
  let prevId = -1;
  let sorted = true;
  for (const b of state.buildings.values()) {
    all.push(b);
    if (b.id < prevId) sorted = false;
    prevId = b.id;
  }
  if (!sorted) all.sort((a, b) => a.id - b.id);
  return all;
}

function scanDenseIdBounds(all: readonly SyncBuilding[]): {
  maxDenseId: number;
  hasOverflow: boolean;
} {
  let maxDenseId = -1;
  let hasOverflow = false;
  for (const b of all) {
    if (b.id >= 0 && b.id < MAX_DENSE_ID_TABLE) {
      if (b.id > maxDenseId) maxDenseId = b.id;
    } else if (b.id >= MAX_DENSE_ID_TABLE) {
      hasOverflow = true;
    }
  }
  return { maxDenseId, hasOverflow };
}

function populateDenseIdLookup(all: readonly SyncBuilding[]): {
  idToDense: Int32Array;
  idToDenseOverflow: Map<number, number> | null;
} {
  const { maxDenseId, hasOverflow } = scanDenseIdBounds(all);
  const idToDense = new Int32Array(maxDenseId + 1);
  idToDense.fill(-1);
  const idToDenseOverflow = hasOverflow ? new Map<number, number>() : null;
  for (let i = 0; i < all.length; i++) {
    const id = all[i]?.id ?? -1;
    if (id >= 0 && id < idToDense.length) idToDense[id] = i;
    else if (idToDenseOverflow && id >= MAX_DENSE_ID_TABLE) idToDenseOverflow.set(id, i);
  }
  return { idToDense, idToDenseOverflow };
}

function fillBuildingCategoryColumns(all: readonly SyncBuilding[]): {
  marketKeyIdx: Int8Array;
  isMall: Uint8Array;
  isOffice: Uint8Array;
  requiresPower: Uint8Array;
  pollutionCode: Uint8Array;
} {
  const n = all.length;
  const marketKeyIdx = new Int8Array(n);
  marketKeyIdx.fill(-1);
  const isMall = new Uint8Array(n);
  const isOffice = new Uint8Array(n);
  const requiresPower = new Uint8Array(n);
  const pollutionCode = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const b = all[i];
    if (!b) continue;
    const spec = getBuildingCategorySpec(b.category);
    if (spec) {
      marketKeyIdx[i] = spec.marketKey ? MARKET_KEY_TO_INDEX[spec.marketKey] : -1;
      isMall[i] = spec.isMall ? 1 : 0;
      isOffice[i] = spec.isOffice ? 1 : 0;
      requiresPower[i] = spec.requiresPower ? 1 : 0;
      pollutionCode[i] = encodePollutionCode(spec.pollution);
    } else {
      requiresPower[i] = b.type !== 'agricultural' ? 1 : 0;
    }
  }
  return { marketKeyIdx, isMall, isOffice, requiresPower, pollutionCode };
}

function buildBuildingDenseIndex(state: CitySimState): BuildingDenseIndex {
  const all = collectSortedBuildingsRaw(state);
  const n = all.length;
  const runtimes = new Array<BuildingRuntimeState | undefined>(n);
  const residentials: SyncBuilding[] = [];
  const resSlotsArr: number[] = [];
  const employers: SyncBuilding[] = [];
  const empSlotsArr: number[] = [];
  const bySlot24: SyncBuilding[][] = Array.from({ length: 24 }, () => []);
  const resBySlot24: SyncBuilding[][] = Array.from({ length: 24 }, () => []);

  let nonZeroJobStarMask = 0;
  for (let i = 0; i < n; i++) {
    const b = all[i];
    if (!b) continue;
    runtimes[i] = state.buildingRuntime.get(b.id);
    const s24 = ((b.id % 24) + 24) % 24;
    bySlot24[s24]?.push(b);
    if (b.type === 'residential') {
      residentials.push(b);
      resSlotsArr.push(i);
      resBySlot24[s24]?.push(b);
    } else {
      employers.push(b);
      empSlotsArr.push(i);
      const j = b.jobsByStars;
      if (j[0] > 0) nonZeroJobStarMask |= 1;
      if (j[1] > 0) nonZeroJobStarMask |= 2;
      if (j[2] > 0) nonZeroJobStarMask |= 4;
      if (j[3] > 0) nonZeroJobStarMask |= 8;
    }
  }

  return {
    version: state.buildingsVersion,
    metaVersion: state.buildingMetaVersion,
    count: n,
    all,
    runtimes,
    residentials,
    residentialSlots: Int32Array.from(resSlotsArr),
    employers,
    employerSlots: Int32Array.from(empSlotsArr),
    bySlot24,
    resBySlot24,
    ...populateDenseIdLookup(all),
    ...fillBuildingCategoryColumns(all),
    nonZeroJobStarMask,
  };
}

/** 获取或重建按 ID 升序的建筑密集索引缓存（稳态 O(1) 零分配）。 */
export function getBuildingDenseIndex(state: CitySimState): BuildingDenseIndex {
  const cached = BUILDING_INDEX_CACHE.get(state);
  if (
    cached?.version === state.buildingsVersion &&
    cached.metaVersion === state.buildingMetaVersion &&
    cached.count === state.buildings.size
  ) {
    return cached;
  }
  const built = buildBuildingDenseIndex(state);
  BUILDING_INDEX_CACHE.set(state, built);
  return built;
}

/** 按建筑 ID 在密集索引中 O(1) 查找槽位，不存在返回 -1。 */
export function lookupBuildingDenseSlot(index: BuildingDenseIndex, id: number): number {
  if (id >= 0 && id < index.idToDense.length) {
    return index.idToDense[id] ?? -1;
  }
  return index.idToDenseOverflow?.get(id) ?? -1;
}

/** 按密集槽位 O(1) 读取或惰性初始化建筑扩展运行态。 */
export function getOrInitDenseRuntime(
  state: CitySimState,
  index: BuildingDenseIndex,
  slot: number,
  simTimeSec?: number,
): BuildingRuntimeState {
  let rt = index.runtimes[slot];
  if (rt) return rt;
  const b = index.all[slot];
  if (!b) throw new RangeError(`Invalid building dense slot: ${String(slot)}`);
  rt = ensureBuildingRuntime(state, b, simTimeSec);
  index.runtimes[slot] = rt;
  return rt;
}

/** 就业分配表的列式派生聚合缓存（仅在分配表/建筑/雇主星级变化时单次重建，稳态零扫描）。 */
export interface JobAssignmentsCache {
  rowsRef: JobAssignmentRow[] | null;
  rowsLen: number;
  jobVersion: number;
  buildingsVersion: number;
  buildingMetaVersion: number;
  empStarsHash: number;
  longCommuteThreshold: number;
  rowCount: number;
  hasExternalEmployer: boolean;
  totalFilledJobs: number;
  underemployedWorkers: number;
  colResSlot: Int32Array;
  colEmpSlot: Int32Array;
  colEmpId: Int32Array;
  colCount: Int32Array;
  empWorkers: Int32Array;
  resEmployed: Int32Array;
  resUnderemp2: Int32Array;
  resExcessCommute: Int32Array;
  resAssignedEdu: Int32Array;
  empAssignedEdu: Int32Array;
  readonly slot24NeededTiersMask: Uint8Array;
}

const JOB_CACHE = new WeakMap<CitySimState, JobAssignmentsCache>();

function computeEmployerStarsHash(index: BuildingDenseIndex): number {
  const all = index.all;
  const slots = index.employerSlots;
  let h = slots.length;
  for (let i = 0; i < slots.length; i++) {
    const b = all[i32At(slots, i)];
    if (b) h = (Math.imul(h, 31) + b.stars) | 0;
  }
  return h;
}

function createEmptyJobCache(): JobAssignmentsCache {
  return {
    rowsRef: null,
    rowsLen: -1,
    jobVersion: -1,
    buildingsVersion: -1,
    buildingMetaVersion: -1,
    empStarsHash: 0,
    longCommuteThreshold: -1,
    rowCount: 0,
    hasExternalEmployer: false,
    totalFilledJobs: 0,
    underemployedWorkers: 0,
    colResSlot: new Int32Array(0),
    colEmpSlot: new Int32Array(0),
    colEmpId: new Int32Array(0),
    colCount: new Int32Array(0),
    empWorkers: new Int32Array(0),
    resEmployed: new Int32Array(0),
    resUnderemp2: new Int32Array(0),
    resExcessCommute: new Int32Array(0),
    resAssignedEdu: new Int32Array(0),
    empAssignedEdu: new Int32Array(0),
    slot24NeededTiersMask: new Uint8Array(24),
  };
}

function resizeJobCacheBuffers(
  cache: JobAssignmentsCache,
  buildingCount: number,
  rowCap: number,
): void {
  if (cache.colResSlot.length < rowCap) {
    let cap = Math.max(256, cache.colResSlot.length);
    while (cap < rowCap) cap <<= 1;
    cache.colResSlot = new Int32Array(cap);
    cache.colEmpSlot = new Int32Array(cap);
    cache.colEmpId = new Int32Array(cap);
    cache.colCount = new Int32Array(cap);
  }
  if (cache.empWorkers.length < buildingCount) {
    let cap = Math.max(256, cache.empWorkers.length);
    while (cap < buildingCount) cap <<= 1;
    cache.empWorkers = new Int32Array(cap);
    cache.resEmployed = new Int32Array(cap);
    cache.resUnderemp2 = new Int32Array(cap);
    cache.resExcessCommute = new Int32Array(cap);
    cache.resAssignedEdu = new Int32Array(cap * 4);
    cache.empAssignedEdu = new Int32Array(cap * 4);
  }
  cache.empWorkers.fill(0, 0, buildingCount);
  cache.resEmployed.fill(0, 0, buildingCount);
  cache.resUnderemp2.fill(0, 0, buildingCount);
  cache.resExcessCommute.fill(0, 0, buildingCount);
  cache.resAssignedEdu.fill(0, 0, buildingCount * 4);
  cache.empAssignedEdu.fill(0, 0, buildingCount * 4);
  cache.slot24NeededTiersMask.fill(0);
}

function computeRowSwitchTierMask(
  row: JobAssignmentRow,
  empStars: number,
  longThreshold: number,
): number {
  let mask = 0;
  if (row.edu >= empStars) {
    for (let t = empStars; t <= row.edu; t++) mask |= 1 << t;
  }
  if (row.commuteMinutes > longThreshold) {
    mask |= 1 << clampInt(empStars - 1, 0, row.edu);
  }
  return mask;
}

function accumulateResStatsIntoJobCache(
  row: JobAssignmentRow,
  resSlot: number,
  emp: SyncBuilding | undefined,
  cache: JobAssignmentsCache,
  longThreshold: number,
): void {
  const cnt = row.count;
  const e = clampInt(row.edu, 0, 3);
  cache.resEmployed[resSlot] = (cache.resEmployed[resSlot] ?? 0) + cnt;
  const rIdx = (resSlot << 2) + e;
  cache.resAssignedEdu[rIdx] = (cache.resAssignedEdu[rIdx] ?? 0) + cnt;
  if (emp && row.edu - (emp.stars - 1) >= 2) {
    cache.resUnderemp2[resSlot] = (cache.resUnderemp2[resSlot] ?? 0) + cnt;
  }
  if (row.commuteMinutes > longThreshold) {
    cache.resExcessCommute[resSlot] =
      (cache.resExcessCommute[resSlot] ?? 0) + cnt * (row.commuteMinutes - longThreshold);
  }
}

function recordEmployerJobRowIntoCache(
  row: JobAssignmentRow,
  empSlot: number,
  emp: SyncBuilding | undefined,
  cache: JobAssignmentsCache,
  longThreshold: number,
): void {
  if (empSlot >= 0) {
    const e = clampInt(row.edu, 0, 3);
    cache.empWorkers[empSlot] = (cache.empWorkers[empSlot] ?? 0) + row.count;
    const eIdx = (empSlot << 2) + e;
    cache.empAssignedEdu[eIdx] = (cache.empAssignedEdu[eIdx] ?? 0) + row.count;
  }
  if (!emp) return;
  if (row.edu >= emp.stars) cache.underemployedWorkers += row.count;
  const mask = computeRowSwitchTierMask(row, emp.stars, longThreshold);
  if (mask !== 0) {
    const s24 = ((row.residentialId % 24) + 24) % 24;
    cache.slot24NeededTiersMask[s24] = (cache.slot24NeededTiersMask[s24] ?? 0) | mask;
  }
}

function accumulateSingleJobRowIntoCache(
  row: JobAssignmentRow,
  writeIdx: number,
  index: BuildingDenseIndex,
  cache: JobAssignmentsCache,
  longThreshold: number,
): boolean {
  const resSlot = lookupBuildingDenseSlot(index, row.residentialId);
  const empSlot = lookupBuildingDenseSlot(index, row.employerId);
  cache.colResSlot[writeIdx] = resSlot;
  cache.colEmpSlot[writeIdx] = empSlot;
  cache.colEmpId[writeIdx] = row.employerId;
  cache.colCount[writeIdx] = row.count;
  cache.totalFilledJobs += row.count;

  const emp = empSlot >= 0 ? index.all[empSlot] : undefined;
  recordEmployerJobRowIntoCache(row, empSlot, emp, cache, longThreshold);
  if (resSlot >= 0) accumulateResStatsIntoJobCache(row, resSlot, emp, cache, longThreshold);
  return empSlot < 0;
}

function isJobCacheFresh(
  state: CitySimState,
  index: BuildingDenseIndex,
  starsHash: number,
  longThreshold: number,
  cache: JobAssignmentsCache,
): boolean {
  return (
    cache.rowsRef === state.jobAssignments &&
    cache.rowsLen === state.jobAssignments.length &&
    cache.jobVersion === state.jobAssignmentsVersion &&
    cache.buildingsVersion === index.version &&
    cache.buildingMetaVersion === index.metaVersion &&
    cache.empStarsHash === starsHash &&
    cache.longCommuteThreshold === longThreshold
  );
}

/** 获取或单次重建就业分配表的列式与按楼聚合缓存（稳态 O(1) 零全表扫描）。 */
export function getJobAssignmentsCache(
  state: CitySimState,
  index: BuildingDenseIndex,
  longCommuteThreshold: number,
): JobAssignmentsCache {
  let cache = JOB_CACHE.get(state);
  const rows = state.jobAssignments;
  const starsHash = index.count <= 256 ? computeEmployerStarsHash(index) : 0;
  if (cache && isJobCacheFresh(state, index, starsHash, longCommuteThreshold, cache)) return cache;
  if (!cache) {
    cache = createEmptyJobCache();
    JOB_CACHE.set(state, cache);
  }
  resizeJobCacheBuffers(cache, index.count, rows.length);
  cache.totalFilledJobs = 0;
  cache.underemployedWorkers = 0;
  let hasExternal = false;
  let writeIdx = 0;

  for (const row of rows) {
    if (row.count <= 0) continue;
    if (accumulateSingleJobRowIntoCache(row, writeIdx, index, cache, longCommuteThreshold)) {
      hasExternal = true;
    }
    writeIdx += 1;
  }

  cache.rowCount = writeIdx;
  cache.hasExternalEmployer = hasExternal;
  cache.rowsRef = rows;
  cache.rowsLen = rows.length;
  cache.jobVersion = state.jobAssignmentsVersion;
  cache.buildingsVersion = index.version;
  cache.buildingMetaVersion = index.metaVersion;
  cache.empStarsHash = starsHash;
  cache.longCommuteThreshold = longCommuteThreshold;
  return cache;
}

function getOrCreateVacatingMap(state: CitySimState): Map<number, VacatingBaseline> {
  let map = VACATING_BASELINES.get(state);
  if (!map) {
    map = new Map<number, VacatingBaseline>();
    VACATING_BASELINES.set(state, map);
  }
  return map;
}

/** 单态 TypedArray 索引读取辅助（避免热循环多态分派，供 V8 TurboFan 内联）。 */
export function u8At(arr: Uint8Array, idx: number): number {
  return arr[idx] ?? 0;
}

export function i8At(arr: Int8Array, idx: number): number {
  return arr[idx] ?? 0;
}

export function u16At(arr: Uint16Array, idx: number): number {
  return arr[idx] ?? 0;
}

export function i16At(arr: Int16Array, idx: number): number {
  return arr[idx] ?? 0;
}

export function u32At(arr: Uint32Array, idx: number): number {
  return arr[idx] ?? 0;
}

export function i32At(arr: Int32Array, idx: number): number {
  return arr[idx] ?? -1;
}

/** 安全读取普通数值数组下标，缺省返回 0。 */
export function atZero(arr: readonly number[], idx: number): number {
  return arr[idx] ?? 0;
}

/** 对 4 元组指定下标安全累加增量。 */
export function addTuple4At(
  tuple: [number, number, number, number],
  idx: number,
  delta: number,
): void {
  const safe = clampInt(idx, 0, 3);
  tuple[safe] = (tuple[safe] ?? 0) + delta;
}

/**
 * 纯整数最大余数法（Largest Remainder Method）按权重分摊总额。
 * 余数相同时按较小数组下标优先，确保输入按 ID 升序时结果 100% 确定性。
 */
export function apportionLargestRemainder(total: number, weights: readonly number[]): number[] {
  const n = weights.length;
  const out = new Array<number>(n).fill(0);
  let sumW = 0;
  for (let i = 0; i < n; i++) {
    const w = atZero(weights, i);
    if (w > 0) sumW += w;
  }
  if (total <= 0 || sumW <= 0) return out;

  const rems = new Array<number>(n).fill(0);
  const order = new Array<number>(n);
  let assigned = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.max(0, atZero(weights, i));
    const q = mulDivFloor(total, w, sumW);
    out[i] = q;
    rems[i] = total * w - q * sumW;
    order[i] = i;
    assigned += q;
  }

  distributeRemainderSlots(out, rems, order, total - assigned);
  return out;
}

function distributeRemainderSlots(
  out: number[],
  rems: readonly number[],
  order: number[],
  leftover: number,
): void {
  if (leftover <= 0) return;
  order.sort((a, b) => atZero(rems, b) - atZero(rems, a) || a - b);
  const limit = Math.min(leftover, order.length);
  for (let k = 0; k < limit; k++) {
    const idx = atZero(order, k);
    out[idx] = atZero(out, idx) + 1;
  }
}

/** 按对象 ID 升序返回当前全部建筑只读数组（命中缓存时 O(1) 零分配）。 */
export function getSortedBuildings(state: CitySimState): readonly SyncBuilding[] {
  return getBuildingDenseIndex(state).all;
}

/** 按对象 ID 升序返回当前全部设施数组（已按升序插入时跳过排序）。 */
export function getSortedFacilities(state: CitySimState): SyncFacilityObject[] {
  const out: SyncFacilityObject[] = [];
  let prevId = -1;
  let sorted = true;
  for (const f of state.facilities.values()) {
    out.push(f);
    if (f.id < prevId) sorted = false;
    prevId = f.id;
  }
  if (!sorted) out.sort((a, b) => a.id - b.id);
  return out;
}

/** 获取或按默认值初始化建筑扩展运行态。 */
export function ensureBuildingRuntime(
  state: CitySimState,
  building: Pick<SyncBuilding, 'id' | 'stars'>,
  simTimeSec?: number,
): BuildingRuntimeState {
  let rt = state.buildingRuntime.get(building.id);
  if (!rt) {
    rt = createDefaultBuildingRuntime(building, simTimeSec ?? state.simTime);
    state.buildingRuntime.set(building.id, rt);
  }
  return rt;
}

/** 若路网图已标脏则先同步重建，保证最短路与连通分片一致。 */
export function ensureRoadGraphFresh(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): RoadGraph {
  if (state.roadGraphDirty) {
    return rebuildRoadGridAndGraph(state, config);
  }
  return state.roadGraph;
}

interface ActiveRewardCache {
  readonly roadGraph: RoadGraph;
  readonly facilitiesVersion: number;
  readonly byId: ReadonlyMap<string, SyncFacilityObject>;
  readonly list: readonly SyncFacilityObject[];
}

const ACTIVE_REWARD_CACHE = new WeakMap<CitySimState, ActiveRewardCache>();

function collectConnectedRewards(
  state: CitySimState,
  byId: Map<string, SyncFacilityObject>,
  list: SyncFacilityObject[],
): void {
  const lookup = getCachedRoadTileGraphLookup(state);
  for (const fac of getSortedFacilities(state)) {
    if (fac.kind !== 'reward_building' || !isObjectOperational(fac.status)) continue;
    if (byId.has(fac.subtype) || !findRectRoadContact(lookup, fac)) continue;
    byId.set(fac.subtype, fac);
    list.push(fac);
  }
}

function getOrBuildActiveRewardCache(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ActiveRewardCache {
  const graph = ensureRoadGraphFresh(state, config);
  const cached = ACTIVE_REWARD_CACHE.get(state);
  if (cached?.roadGraph === graph && cached.facilitiesVersion === state.facilitiesVersion) {
    return cached;
  }
  const byId = new Map<string, SyncFacilityObject>();
  const list: SyncFacilityObject[] = [];
  if (graph.nodeCount > 0 && state.facilities.size > 0) {
    collectConnectedRewards(state, byId, list);
  }
  const next: ActiveRewardCache = {
    roadGraph: graph,
    facilitiesVersion: state.facilitiesVersion,
    byId,
    list,
  };
  ACTIVE_REWARD_CACHE.set(state, next);
  return next;
}

/** 判断单座设施矩形占地外圈是否 4-邻接至少 1 个在用非高架普通道路格。 */
export function isFacilityConnectedToRoad(
  state: CitySimState,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  const graph = ensureRoadGraphFresh(state, config);
  if (graph.nodeCount === 0) return false;
  return findRectRoadContact(getCachedRoadTileGraphLookup(state), rect) !== undefined;
}

/** 返回当前所有在用且已连路的生效奖励建筑列表（按设施 ID 升序，每种最多 1 座）。 */
export function getConnectedRewardBuildings(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly SyncFacilityObject[] {
  return getOrBuildActiveRewardCache(state, config).list;
}

/** 判断城市是否拥有在用且已连路的指定奖励建筑。 */
export function hasStateRewardBuilding(
  state: CitySimState,
  rewardId: string,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  return getOrBuildActiveRewardCache(state, config).byId.has(rewardId);
}

/** 汇总所有已连路生效中奖励建筑对指定 `target` 的 `add` 型修正总和。 */
export function sumStateRewardAddBonus(
  state: CitySimState,
  target: string,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  let sum = 0;
  for (const fac of getOrBuildActiveRewardCache(state, config).list) {
    const spec = findRewardBuilding(fac.subtype, config);
    if (!spec) continue;
    for (const mod of spec.modifiers) {
      if (mod.modifierType === 'add' && mod.target === target) {
        sum += mod.value;
      }
    }
  }
  return sum;
}

/** 累乘所有已连路生效中奖励建筑对指定 `target` 的 `multiply` 型修正万分比（默认 10_000）。 */
export function getStateRewardMultiplyBps(
  state: CitySimState,
  target: string,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  let multBps = BPS_SCALE;
  for (const fac of getOrBuildActiveRewardCache(state, config).list) {
    const spec = findRewardBuilding(fac.subtype, config);
    if (!spec) continue;
    for (const mod of spec.modifiers) {
      if (mod.modifierType === 'multiply' && mod.target === target) {
        multBps = mulDivFloor(multBps, mod.value, BPS_SCALE);
      }
    }
  }
  return multBps;
}

function pruneStaleServiceFlagKeys(state: CitySimState, maxExpected: number): void {
  if (state.buildingServiceFlags.size <= maxExpected) return;
  for (const id of Array.from(state.buildingServiceFlags.keys())) {
    if (!state.buildings.has(id)) state.buildingServiceFlags.delete(id);
  }
}

function writeBuildingFlagEntry(flags: Map<number, number>, id: number, next: number): void {
  const prev = flags.get(id) ?? 0;
  if (next === prev) return;
  if (next === 0) flags.delete(id);
  else flags.set(id, next);
}

/** 按掩码分组原地更新 `state.buildingServiceFlags` 中全部建筑的标志位并清理失效建筑键。 */
export function applyBuildingServiceFlagGroup(
  state: CitySimState,
  index: BuildingDenseIndex,
  clearMask: number,
  nextBitsBySlot: Uint16Array,
): void {
  const flags = state.buildingServiceFlags;
  const keepMask = ~clearMask;
  pruneStaleServiceFlagKeys(state, index.count);
  for (let slot = 0; slot < index.count; slot++) {
    const b = index.all[slot];
    if (!b) continue;
    const prev = flags.get(b.id) ?? 0;
    writeBuildingFlagEntry(flags, b.id, (prev & keepMask) | (nextBitsBySlot[slot] ?? 0));
  }
}

/**
 * 计算新居民 [无, 小学, 中学, 大学] 四档学历比例（bps，总和 10_000）：
 * 按城市等级查表，有人才中心时先从无学历再从小学转移固定比例到中学与大学。
 */
export function computeNewResidentEducationBps(
  levelIdx: number,
  hasTalentCenter: boolean,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): [number, number, number, number] {
  const base = config.growth.newResidentEducationBps[clampInt(levelIdx, 0, 9)] ?? [
    BPS_SCALE,
    0,
    0,
    0,
  ];
  const dist: [number, number, number, number] = [base[0], base[1], base[2], base[3]];
  if (!hasTalentCenter) return dist;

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

/** 按城市等级下标（0..9）与建筑大类查询允许的最高星级上限。 */
export function getBuildingTypeStarCapForLevel(
  type: BuildingType,
  levelIdx: number,
  hasAgriTechPark: boolean,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const idx = clampInt(levelIdx, 0, 9);
  if (type === 'industrial') return config.experience.indStarCaps[idx] ?? 1;
  if (type === 'agricultural') {
    const caps = hasAgriTechPark
      ? config.experience.agrStarCapsWithTechPark
      : config.experience.agrStarCaps;
    return caps[idx] ?? 1;
  }
  return config.experience.resComStarCaps[idx] ?? 1;
}

/** 计算单栋住宅最大可住人口上限。 */
export function computeResidentialCapacity(
  building: Pick<SyncBuilding, 'width' | 'depth' | 'density'>,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const area = building.width * building.depth;
  const mult = config.growth.densityMultipliers[building.density];
  return area * config.growth.lowDensityBasePerTile.residentialResidents * mult;
}

/** 计算单栋建筑的水/电标准用量（占地格数 × 密度系数）。 */
export function computeBuildingUtilityUsage(
  building: Pick<SyncBuilding, 'type' | 'width' | 'depth' | 'density'>,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const area = building.width * building.depth;
  const mult =
    building.type === 'agricultural' ? 1 : config.growth.densityMultipliers[building.density];
  return area * mult;
}

/** 计算非住宅建筑的总岗位容量。 */
export function computeBuildingTotalJobCapacity(
  type: BuildingType,
  area: number,
  density: DensityTier,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const base = config.growth.lowDensityBasePerTile;
  if (type === 'residential') return 0;
  if (type === 'agricultural') {
    return Math.max(1, mulDivFloor(area, base.agricultureJobsBps, BPS_SCALE));
  }
  const mult = config.growth.densityMultipliers[density];
  const perTile = type === 'commercial' ? base.mallJobs : base.industrialJobs;
  return area * perTile * mult;
}

/** 按配置 `jobStarDistributionBps` 与最大余数法计算单栋建筑的 1★..4★ 岗位分布。 */
export function computeBuildingJobsByStars(
  type: BuildingType,
  area: number,
  density: DensityTier,
  stars: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): [number, number, number, number] {
  if (type === 'residential') return [0, 0, 0, 0];
  const total = computeBuildingTotalJobCapacity(type, area, density, config);
  const starIdx = clampInt(stars - 1, 0, 3);
  const weights = config.growth.jobStarDistributionBps[starIdx] ?? [BPS_SCALE, 0, 0, 0];
  const dist = apportionLargestRemainder(total, weights);
  return [atZero(dist, 0), atZero(dist, 1), atZero(dist, 2), atZero(dist, 3)];
}

/** 获取 `vacating` 状态建筑剩余未搬空比例（万分比 bps，0..10_000）；非搬空态恒返回 10_000。 */
export function getVacatingRemainingBps(
  building: Pick<SyncBuilding, 'status' | 'statusSince'>,
  simNowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  if (building.status !== 'vacating') return BPS_SCALE;
  const vacateMs = config.time.constructionSec.expropriateOrDisconnectVacate * 1_000;
  if (vacateMs <= 0) return 0;
  const elapsed = simNowMs - building.statusSince;
  if (elapsed <= 0) return BPS_SCALE;
  if (elapsed >= vacateMs) return 0;
  return floorDiv((vacateMs - elapsed) * BPS_SCALE, vacateMs);
}

/** 清理建筑的搬空基线缓存（移除建筑或撤销搬空时调用）。 */
export function clearVacatingBaseline(state: CitySimState, buildingId: number): void {
  VACATING_BASELINES.get(state)?.delete(buildingId);
}

/** 导出当前仍处于 `vacating` 状态建筑的搬空基线（按建筑 ID 升序，供 CTSV v3 持久化）。 */
export function exportVacatingBaselines(state: CitySimState): SavedVacatingBaseline[] {
  const map = VACATING_BASELINES.get(state);
  if (!map || map.size === 0) return [];
  const out: SavedVacatingBaseline[] = [];
  for (const [buildingId, base] of map.entries()) {
    const b = state.buildings.get(buildingId);
    if (b?.status !== 'vacating' || b.statusSince !== base.statusSince) continue;
    out.push({
      buildingId,
      statusSince: base.statusSince,
      residentsByEdu: [...base.residentsByEdu],
      jobsByStars: [...base.jobsByStars],
    });
  }
  out.sort((a, b) => a.buildingId - b.buildingId);
  return out;
}

/** 读档恢复搬空中建筑的初始人口/岗位基线（防读档后二次腰斩）。 */
export function restoreVacatingBaselines(
  state: CitySimState,
  baselines: readonly SavedVacatingBaseline[],
): void {
  if (baselines.length === 0) return;
  const map = getOrCreateVacatingMap(state);
  for (const item of baselines) {
    const b = state.buildings.get(item.buildingId);
    if (b?.status !== 'vacating' || b.statusSince !== item.statusSince) continue;
    map.set(item.buildingId, {
      statusSince: item.statusSince,
      residentsByEdu: [...item.residentsByEdu],
      jobsByStars: [...item.jobsByStars],
    });
  }
}

/** 收集与指定建筑关联的全部就业分配行深拷贝（供 10 秒撤销快照保存）。 */
export function collectBuildingJobAssignmentsSnapshot(
  state: CitySimState,
  buildingId: number,
): JobAssignmentRow[] {
  const rows: JobAssignmentRow[] = [];
  for (const row of state.jobAssignments) {
    if (row.count > 0 && (row.residentialId === buildingId || row.employerId === buildingId)) {
      rows.push({ ...row });
    }
  }
  return rows;
}

/** 单栋建筑撤销恢复项。 */
export interface BuildingUndoRestoreItem {
  readonly id: number;
  readonly previousStatus: ObjectStatus;
  readonly previousStatusSince: number;
  readonly previousResidentsByEdu?: readonly [number, number, number, number];
  readonly previousJobsByStars?: readonly [number, number, number, number];
  readonly previousJobAssignments?: readonly JobAssignmentRow[];
}

function restoreJobAssignmentsFromSnapshots(
  state: CitySimState,
  snapshots: readonly BuildingUndoRestoreItem[],
  restoredWithJobs: ReadonlySet<number>,
): void {
  const kept = state.jobAssignments.filter(
    (r) => !restoredWithJobs.has(r.residentialId) && !restoredWithJobs.has(r.employerId),
  );
  const seenKeys = new Set<string>();
  for (const snap of snapshots) {
    if (!snap.previousJobAssignments || !restoredWithJobs.has(snap.id)) continue;
    for (const row of snap.previousJobAssignments) {
      if (row.count <= 0) continue;
      if (!state.buildings.has(row.residentialId) || !state.buildings.has(row.employerId)) continue;
      const key = `${String(row.residentialId)}:${String(row.employerId)}:${String(row.edu & 3)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      kept.push({ ...row });
    }
  }
  state.jobAssignments = mergeAndSortJobAssignments(kept);
  state.jobAssignmentsVersion += 1;
}

/** 按撤销快照原样恢复建筑状态、人口、岗位与就业分配行，并清理搬空基线。 */
export function restoreBuildingUndoSnapshots(
  state: CitySimState,
  snapshots: readonly BuildingUndoRestoreItem[],
): SyncBuilding[] {
  const upserts: SyncBuilding[] = [];
  const restoredWithJobs = new Set<number>();
  for (const snap of snapshots) {
    const b = state.buildings.get(snap.id);
    if (!b) continue;
    b.status = snap.previousStatus;
    b.statusSince = snap.previousStatusSince;
    if (snap.previousResidentsByEdu) {
      b.residentsByEdu = [...snap.previousResidentsByEdu];
    }
    if (snap.previousJobsByStars) {
      b.jobsByStars = [...snap.previousJobsByStars];
    }
    if (snap.previousJobAssignments) {
      restoredWithJobs.add(b.id);
    }
    clearVacatingBaseline(state, b.id);
    state.buildingMetaVersion += 1;
    markBuildingDerivedDirty(state, b);
    upserts.push({
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    });
  }
  if (restoredWithJobs.size > 0) {
    restoreJobAssignmentsFromSnapshots(state, snapshots, restoredWithJobs);
  }
  return upserts;
}

/** 查询建筑是否已由 `applyVacatingProgress` 缩减过人口/岗位基线。 */
export function hasAppliedVacatingProgress(state: CitySimState, buildingId: number): boolean {
  return VACATING_BASELINES.get(state)?.has(buildingId) ?? false;
}

function trimJobAssignmentsForResidentCap(
  rows: JobAssignmentRow[],
  resId: number,
  edu: number,
  maxAllowed: number,
): void {
  let sum = 0;
  for (const row of rows) {
    if (row.residentialId === resId && row.edu === edu) sum += row.count;
  }
  let excess = sum - maxAllowed;
  if (excess <= 0) return;
  for (let i = rows.length - 1; i >= 0 && excess > 0; i--) {
    const row = rows[i];
    if (row?.residentialId !== resId || row.edu !== edu) continue;
    const cut = Math.min(row.count, excess);
    row.count -= cut;
    excess -= cut;
  }
}

function trimJobAssignmentsForEmployerCap(
  rows: JobAssignmentRow[],
  empId: number,
  maxAllowed: number,
): void {
  let sum = 0;
  for (const row of rows) {
    if (row.employerId === empId) sum += row.count;
  }
  let excess = sum - maxAllowed;
  if (excess <= 0) return;
  for (let i = rows.length - 1; i >= 0 && excess > 0; i--) {
    const row = rows[i];
    if (row?.employerId !== empId) continue;
    const cut = Math.min(row.count, excess);
    row.count -= cut;
    excess -= cut;
  }
}

function shrinkVacatingBuilding(
  state: CitySimState,
  b: SyncBuilding,
  base: VacatingBaseline,
  remainingBps: number,
): boolean {
  let trimmedJobs = false;
  for (let e = 0; e < 4; e++) {
    const target = mulDivFloor(atZero(base.residentsByEdu, e), remainingBps, BPS_SCALE);
    if (target < atZero(b.residentsByEdu, e)) {
      b.residentsByEdu[e] = target;
      trimJobAssignmentsForResidentCap(state.jobAssignments, b.id, e, target);
      trimmedJobs = true;
    }
  }
  let totalJobs = 0;
  for (let s = 0; s < 4; s++) {
    const target = mulDivFloor(atZero(base.jobsByStars, s), remainingBps, BPS_SCALE);
    if (target < atZero(b.jobsByStars, s)) {
      b.jobsByStars[s] = target;
      trimmedJobs = true;
    }
    totalJobs += atZero(b.jobsByStars, s);
  }
  if (trimmedJobs && b.type !== 'residential') {
    trimJobAssignmentsForEmployerCap(state.jobAssignments, b.id, totalJobs);
  }
  return trimmedJobs;
}

function getOrResetVacatingBaseline(
  baselines: Map<number, VacatingBaseline>,
  b: SyncBuilding,
): VacatingBaseline {
  const existing = baselines.get(b.id);
  if (existing?.statusSince === b.statusSince) return existing;
  const created: VacatingBaseline = {
    statusSince: b.statusSince,
    residentsByEdu: [...b.residentsByEdu],
    jobsByStars: [...b.jobsByStars],
  };
  baselines.set(b.id, created);
  return created;
}

/**
 * 幂等按已过时间线性缩减 `vacating` 搬空中楼宇的人口、岗位与就业分配。
 * 无论逐帧调用还是离线恢复后一次跳步调用，结果完全一致且不依赖帧率。
 */
function pruneStaleVacatingBaselines(
  state: CitySimState,
  baselines: Map<number, VacatingBaseline>,
): void {
  for (const id of Array.from(baselines.keys())) {
    if (state.buildings.get(id)?.status !== 'vacating') baselines.delete(id);
  }
}

export function applyVacatingProgress(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  if (state.buildings.size === 0) return;
  const { vacating } = getNonActiveBuildingsCache(state);
  if (vacating.length === 0) {
    VACATING_BASELINES.get(state)?.clear();
    return;
  }
  const baselines = getOrCreateVacatingMap(state);
  let anyTrimmed = false;

  for (const b of vacating) {
    const base = getOrResetVacatingBaseline(baselines, b);
    const remBps = getVacatingRemainingBps(b, simNowMs, config);
    if (shrinkVacatingBuilding(state, b, base, remBps)) anyTrimmed = true;
  }

  pruneStaleVacatingBaselines(state, baselines);
  if (anyTrimmed) {
    state.jobAssignments = state.jobAssignments.filter((r) => r.count > 0);
    state.jobAssignmentsVersion += 1;
  }
}

/** 合并同 `(residentialId, employerId, edu)` 的就业分配行、移除空行并按确定性顺序排序。 */
export function mergeAndSortJobAssignments(rows: readonly JobAssignmentRow[]): JobAssignmentRow[] {
  const byKey = new Map<string, JobAssignmentRow>();
  for (const row of rows) {
    if (row.count <= 0) continue;
    const key = `${String(row.residentialId)}:${String(row.employerId)}:${String(row.edu & 3)}`;
    const existing = byKey.get(key);
    if (existing) {
      const total = existing.count + row.count;
      existing.transitRatioBps = floorDiv(
        existing.transitRatioBps * existing.count + row.transitRatioBps * row.count,
        total,
      );
      existing.commuteMinutes = floorDiv(
        existing.commuteMinutes * existing.count + row.commuteMinutes * row.count,
        total,
      );
      existing.count = total;
    } else {
      byKey.set(key, { ...row });
    }
  }
  return Array.from(byKey.values()).sort(
    (a, b) => a.residentialId - b.residentialId || a.employerId - b.employerId || a.edu - b.edu,
  );
}

/** 查询给定学历档位（0..3）可胜任的岗位星级索引（0..3）优先级序列。 */
export function getEligibleJobTiersForEdu(
  edu: number,
  allowVocationalStar3: boolean,
): readonly number[] {
  if (edu >= 3) return [3, 2, 1, 0];
  if (edu === 2) return [2, 1, 0];
  if (edu === 1) return allowVocationalStar3 ? [2, 1, 0] : [1, 0];
  return allowVocationalStar3 ? [2, 0] : [0];
}

/** 判断道路/对象紧凑状态码是否为在用态（active / upgrading / demolishing）。 */
export function isOperationalStatusCode(code: number): boolean {
  return (
    code === OBJECT_STATUS_CODE.ACTIVE ||
    code === OBJECT_STATUS_CODE.UPGRADING ||
    code === OBJECT_STATUS_CODE.DEMOLISHING
  );
}

/** 判断道路槽位是否为在用且非高架、非高速的普通路面段。 */
export function isOperationalNormalRoadSlot(state: CitySimState, slot: number): boolean {
  if (!isOperationalStatusCode(state.roads.status[slot] ?? 0)) return false;
  const grade = state.roads.grade[slot] ?? 0;
  const elevated = state.roads.elevated[slot] ?? 0;
  return elevated === 0 && grade !== ROAD_GRADE_CODE.HIGHWAY;
}

function buildNormalNodeByTile(graph: RoadGraph): Int32Array {
  const nodeByTile = new Int32Array(SIM_TILE_COUNT);
  nodeByTile.fill(-1);
  for (let n = 0; n < graph.nodeCount; n++) {
    if ((graph.nodeLayer[n] ?? 0) === ROAD_LAYER_KIND.GROUND_NORMAL) {
      nodeByTile[graph.nodeTile[n] ?? 0] = n;
    }
  }
  return nodeByTile;
}

function findNextGraphNodeOnSegment(
  tiles: Uint16Array,
  startIdx: number,
  nodeByTile: Int32Array,
  fallbackNode: number,
): { node: number; idx: number } {
  for (let j = startIdx + 1; j < tiles.length; j++) {
    const n = nodeByTile[tiles[j] ?? 0] ?? -1;
    if (n >= 0) return { node: n, idx: j };
  }
  return { node: fallbackNode, idx: tiles.length - 1 };
}

function populateSegmentRoadLookup(
  lookup: RoadTileGraphLookup,
  tiles: Uint16Array,
  meta: { segId: number; gradeCode: number; comp: number },
  nodeByTile: Int32Array,
): void {
  const cnt = tiles.length;
  if (cnt === 0) return;
  let prevNode = i32At(nodeByTile, u16At(tiles, 0));
  let prevIdx = 0;
  let next = findNextGraphNodeOnSegment(tiles, 0, nodeByTile, prevNode);

  for (let i = 0; i < cnt; i++) {
    const tile = u16At(tiles, i);
    const hereNode = i32At(nodeByTile, tile);
    if (hereNode >= 0) {
      prevNode = hereNode;
      prevIdx = i;
      next = findNextGraphNodeOnSegment(tiles, i, nodeByTile, prevNode);
    }
    if (u32At(lookup.segmentId, tile) !== 0 && meta.gradeCode + 1 <= u8At(lookup.gradeCode, tile)) {
      continue;
    }
    lookup.segmentId[tile] = meta.segId;
    lookup.pos[tile] = i;
    lookup.gradeCode[tile] = meta.gradeCode + 1;
    lookup.componentId[tile] = meta.comp;
    lookup.nodeA[tile] = prevNode;
    lookup.distA[tile] = i - prevIdx;
    lookup.nodeB[tile] = next.node >= 0 ? next.node : prevNode;
    lookup.distB[tile] = next.node >= 0 ? next.idx - i : i - prevIdx;
  }
}

/** 构造普通地面路面格到 `RoadGraph` 双端点与连通分片的紧凑查找表。 */
export function buildRoadTileGraphLookup(state: CitySimState): RoadTileGraphLookup {
  const graph = state.roadGraph;
  const componentId = new Int32Array(SIM_TILE_COUNT);
  componentId.fill(-1);
  const nodeA = new Int32Array(SIM_TILE_COUNT);
  nodeA.fill(-1);
  const nodeB = new Int32Array(SIM_TILE_COUNT);
  nodeB.fill(-1);

  const lookup: RoadTileGraphLookup = {
    segmentId: new Uint32Array(SIM_TILE_COUNT),
    pos: new Uint16Array(SIM_TILE_COUNT),
    gradeCode: new Uint8Array(SIM_TILE_COUNT),
    componentId,
    nodeA,
    distA: new Uint16Array(SIM_TILE_COUNT),
    nodeB,
    distB: new Uint16Array(SIM_TILE_COUNT),
  };

  if (state.roads.count === 0 || graph.nodeCount === 0) return lookup;
  const nodeByTile = buildNormalNodeByTile(graph);

  const slots: number[] = [];
  for (let slot = 0; slot < state.roads.count; slot++) {
    if (isOperationalNormalRoadSlot(state, slot)) slots.push(slot);
  }
  slots.sort((a, b) => (state.roads.id[a] ?? 0) - (state.roads.id[b] ?? 0));

  for (const slot of slots) {
    const segId = state.roads.id[slot] ?? 0;
    const comp = graph.segmentComponent.get(segId) ?? -1;
    if (comp < 0) continue;
    const gradeCode = state.roads.grade[slot] ?? 0;
    populateSegmentRoadLookup(
      lookup,
      getRoadSegmentTiles(state, slot),
      { segId, gradeCode, comp },
      nodeByTile,
    );
  }
  return lookup;
}

/** 获取按当前 `state.roadGraph` 实例缓存的路面格-图映射表（路网重建自动失效）。 */
export function getCachedRoadTileGraphLookup(state: CitySimState): RoadTileGraphLookup {
  const cached = ROAD_LOOKUP_CACHE.get(state.roadGraph);
  if (cached) return cached;
  const built = buildRoadTileGraphLookup(state);
  ROAD_LOOKUP_CACHE.set(state.roadGraph, built);
  return built;
}

/** 按密集建筑槽位获取缓存的开门路网接触点（路网重建或建筑增删自动失效）。 */
export function getCachedBuildingRoadContact(
  state: CitySimState,
  index: BuildingDenseIndex,
  slot: number,
  lookup: RoadTileGraphLookup,
): RoadContact | undefined {
  let cache = BUILDING_CONTACT_CACHE.get(state);
  if (
    cache?.roadGraph !== state.roadGraph ||
    cache.buildingsVersion !== index.version ||
    cache.contacts.length !== index.count
  ) {
    cache = {
      roadGraph: state.roadGraph,
      buildingsVersion: index.version,
      contacts: new Array<RoadContact | null | undefined>(index.count),
    };
    BUILDING_CONTACT_CACHE.set(state, cache);
  }
  const existing = cache.contacts[slot];
  if (existing !== undefined) return existing ?? undefined;
  const b = index.all[slot];
  if (!b) return undefined;
  const found = findRectRoadContact(lookup, b, b.doorRoadId) ?? null;
  cache.contacts[slot] = found;
  return found ?? undefined;
}

function readContactAtTile(
  lookup: RoadTileGraphLookup,
  tile: number,
  doorDir: number,
): RoadContact | undefined {
  const segId = lookup.segmentId[tile] ?? 0;
  if (segId === 0) return undefined;
  return {
    roadTile: tile,
    segmentId: segId,
    pos: lookup.pos[tile] ?? 0,
    gradeCode: (lookup.gradeCode[tile] ?? 1) - 1,
    componentId: lookup.componentId[tile] ?? -1,
    nodeA: lookup.nodeA[tile] ?? -1,
    distA: lookup.distA[tile] ?? 0,
    nodeB: lookup.nodeB[tile] ?? -1,
    distB: lookup.distB[tile] ?? 0,
    doorDir,
  };
}

function isBetterContact(
  cand: RoadContact,
  best: RoadContact | undefined,
  preferredRoadId: number,
): boolean {
  if (!best) return true;
  const candPref = preferredRoadId > 0 && cand.segmentId === preferredRoadId ? 1 : 0;
  const bestPref = preferredRoadId > 0 && best.segmentId === preferredRoadId ? 1 : 0;
  if (candPref !== bestPref) return candPref > bestPref;
  if (cand.gradeCode !== best.gradeCode) return cand.gradeCode > best.gradeCode;
  return cand.roadTile < best.roadTile;
}

function checkContactSide(
  lookup: RoadTileGraphLookup,
  x: number,
  y: number,
  doorDir: number,
  stateRef: { best: RoadContact | undefined; preferredRoadId: number },
): void {
  if (x < 0 || y < 0 || x >= SIM_MAP_SIZE || y >= SIM_MAP_SIZE) return;
  const cand = readContactAtTile(lookup, y * SIM_MAP_SIZE + x, doorDir);
  if (cand && isBetterContact(cand, stateRef.best, stateRef.preferredRoadId)) {
    stateRef.best = cand;
  }
}

/** 查找矩形建筑/设施周边的最佳贴路接触点（优先 `preferredRoadId`，次高道路等级，次小格编号）。 */
export function findRectRoadContact(
  lookup: RoadTileGraphLookup,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  preferredRoadId = 0,
): RoadContact | undefined {
  const ref: { best: RoadContact | undefined; preferredRoadId: number } = {
    best: undefined,
    preferredRoadId,
  };
  const { anchorX: ax, anchorY: ay, width: w, depth: d } = rect;
  for (let dx = 0; dx < w; dx++) {
    checkContactSide(lookup, ax + dx, ay - 1, 0, ref);
    checkContactSide(lookup, ax + dx, ay + d, 2, ref);
  }
  for (let dy = 0; dy < d; dy++) {
    checkContactSide(lookup, ax + w, ay + dy, 1, ref);
    checkContactSide(lookup, ax - 1, ay + dy, 3, ref);
  }
  return ref.best;
}

interface FlatMinHeap {
  dist: Int32Array;
  node: Int32Array;
  size: number;
}

const SHARED_DIJKSTRA_HEAP: FlatMinHeap = {
  dist: new Int32Array(16_384),
  node: new Int32Array(16_384),
  size: 0,
};

function acquireSharedDijkstraHeap(minCap: number): FlatMinHeap {
  if (SHARED_DIJKSTRA_HEAP.dist.length < minCap) {
    let cap = SHARED_DIJKSTRA_HEAP.dist.length;
    while (cap < minCap) cap <<= 1;
    SHARED_DIJKSTRA_HEAP.dist = new Int32Array(cap);
    SHARED_DIJKSTRA_HEAP.node = new Int32Array(cap);
  }
  SHARED_DIJKSTRA_HEAP.size = 0;
  return SHARED_DIJKSTRA_HEAP;
}

function heapPush(heap: FlatMinHeap, d: number, n: number): void {
  let i = heap.size;
  heap.size = i + 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    const pd = heap.dist[p] ?? 0;
    const pn = heap.node[p] ?? 0;
    if (pd < d || (pd === d && pn <= n)) break;
    heap.dist[i] = pd;
    heap.node[i] = pn;
    i = p;
  }
  heap.dist[i] = d;
  heap.node[i] = n;
}

function isHeapPairLess(dA: number, nA: number, dB: number, nB: number): boolean {
  return dA < dB || (dA === dB && nA < nB);
}

function siftDownHeap(heap: FlatMinHeap, limit: number, d: number, n: number): void {
  let i = 0;
  while ((i << 1) + 1 < limit) {
    let c = (i << 1) + 1;
    const r = c + 1;
    if (
      r < limit &&
      isHeapPairLess(
        i32At(heap.dist, r),
        i32At(heap.node, r),
        i32At(heap.dist, c),
        i32At(heap.node, c),
      )
    ) {
      c = r;
    }
    const cd = i32At(heap.dist, c);
    const cn = i32At(heap.node, c);
    if (!isHeapPairLess(cd, cn, d, n)) break;
    heap.dist[i] = cd;
    heap.node[i] = cn;
    i = c;
  }
  heap.dist[i] = d;
  heap.node[i] = n;
}

function heapPop(heap: FlatMinHeap): { d: number; n: number } {
  const topD = i32At(heap.dist, 0);
  const topN = i32At(heap.node, 0);
  const lastIdx = heap.size - 1;
  heap.size = lastIdx;
  if (lastIdx > 0) {
    siftDownHeap(heap, lastIdx, i32At(heap.dist, lastIdx), i32At(heap.node, lastIdx));
  }
  return { d: topD, n: topN };
}

function relaxNode(
  dist: Int32Array,
  sourceId: Int32Array,
  heap: FlatMinHeap,
  target: { node: number; newDist: number; srcId: number; maxDist: number },
): void {
  if (target.node < 0 || target.node >= dist.length || target.newDist > target.maxDist) return;
  const curD = dist[target.node] ?? ROAD_DIST_INF;
  const curSrc = i32At(sourceId, target.node);
  const betterTie = target.newDist === curD && (curSrc < 0 || target.srcId < curSrc);
  if (target.newDist < curD || betterTie) {
    dist[target.node] = target.newDist;
    sourceId[target.node] = target.srcId;
    if (heap.size < heap.dist.length) {
      heapPush(heap, target.newDist, target.node);
    }
  }
}

function seedMultiSourceHeap(
  seeds: readonly RoadMultiSourceSeed[],
  dist: Int32Array,
  sourceId: Int32Array,
  heap: FlatMinHeap,
  meta: { maxDist: number; segmentSources: Map<number, RoadMultiSourceSeed[]> },
): void {
  for (const s of seeds) {
    const segList = meta.segmentSources.get(s.segmentId);
    if (segList) segList.push(s);
    else meta.segmentSources.set(s.segmentId, [s]);
    relaxNode(dist, sourceId, heap, {
      node: s.nodeA,
      newDist: s.distA,
      srcId: s.sourceId,
      maxDist: meta.maxDist,
    });
    if (s.nodeB !== s.nodeA) {
      relaxNode(dist, sourceId, heap, {
        node: s.nodeB,
        newDist: s.distB,
        srcId: s.sourceId,
        maxDist: meta.maxDist,
      });
    }
  }
  for (const list of meta.segmentSources.values()) {
    if (list.length > 1) {
      list.sort((a, b) => a.pos - b.pos || a.sourceId - b.sourceId);
    }
  }
}

/**
 * 在 `RoadGraph` 上运行多源最短路（纯整数二叉堆 Dijkstra，支持距离截断与同段直连查询）。
 * 距离相等时按较小 `sourceId` 确定性破平局。
 */
function allocateDijkstraBuffers(
  n: number,
  reuseBuffers?: { dist: Int32Array; sourceId: Int32Array },
): { dist: Int32Array; sourceId: Int32Array } {
  const dist =
    reuseBuffers && reuseBuffers.dist.length >= n ? reuseBuffers.dist : new Int32Array(n);
  dist.fill(ROAD_DIST_INF, 0, n);
  const sourceId =
    reuseBuffers && reuseBuffers.sourceId.length >= n ? reuseBuffers.sourceId : new Int32Array(n);
  sourceId.fill(-1, 0, n);
  return { dist, sourceId };
}

export function runMultiSourceRoadDijkstra(
  graph: RoadGraph,
  seeds: readonly RoadMultiSourceSeed[],
  maxDist = ROAD_DIST_INF - 1,
  reuseBuffers?: { dist: Int32Array; sourceId: Int32Array },
): RoadMultiSourceResult {
  const n = graph.nodeCount;
  const { dist, sourceId } = allocateDijkstraBuffers(n, reuseBuffers);
  const segmentSources = new Map<number, RoadMultiSourceSeed[]>();

  if (n === 0 || seeds.length === 0) {
    return { dist, sourceId, segmentSources };
  }

  const heapCap = Math.max(256, n * 4 + seeds.length * 2);
  const heap = acquireSharedDijkstraHeap(heapCap);
  seedMultiSourceHeap(seeds, dist, sourceId, heap, { maxDist, segmentSources });

  while (heap.size > 0) {
    const { d, n: u } = heapPop(heap);
    if (d > (dist[u] ?? ROAD_DIST_INF)) continue;
    const src = i32At(sourceId, u);
    const start = u32At(graph.adjOffset, u);
    const end = u32At(graph.adjOffset, u + 1);
    for (let k = start; k < end; k++) {
      const v = u32At(graph.adjNeighborNode, k);
      const w = graph.edgeLength[u32At(graph.adjEdgeIndex, k)] ?? 1;
      relaxNode(dist, sourceId, heap, { node: v, newDist: d + w, srcId: src, maxDist });
    }
  }
  return { dist, sourceId, segmentSources };
}

function considerCandidateDist(
  best: { dist: number; sourceId: number },
  candDist: number,
  candSrc: number,
): void {
  const tie =
    candDist === best.dist && candSrc >= 0 && (best.sourceId < 0 || candSrc < best.sourceId);
  if (candDist < best.dist || tie) {
    best.dist = candDist;
    best.sourceId = candSrc;
  }
}

function lowerBoundSegSources(list: readonly RoadMultiSourceSeed[], pos: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((list[mid]?.pos ?? 0) < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function querySameSegmentNearest(
  list: readonly RoadMultiSourceSeed[],
  pos: number,
  best: { dist: number; sourceId: number },
): void {
  const idx = lowerBoundSegSources(list, pos);
  const right = list[idx];
  if (right) {
    considerCandidateDist(best, Math.abs(right.pos - pos), right.sourceId);
  }
  if (idx > 0) {
    const leftPos = list[idx - 1]?.pos ?? -1;
    let lIdx = idx - 1;
    while (lIdx > 0 && list[lIdx - 1]?.pos === leftPos) lIdx -= 1;
    const left = list[lIdx];
    if (left) considerCandidateDist(best, Math.abs(left.pos - pos), left.sourceId);
  }
}

function considerContactEndpoint(
  res: RoadMultiSourceResult,
  node: number,
  distOffset: number,
  best: { dist: number; sourceId: number },
): void {
  if (node < 0 || node >= res.dist.length) return;
  const d = res.dist[node] ?? ROAD_DIST_INF;
  if (d < ROAD_DIST_INF) {
    considerCandidateDist(best, d + distOffset, i32At(res.sourceId, node));
  }
}

/** 查询某个路网接触点到多源最短路最近起点的精确路网距离与起点编号（含同路段二分直连校正）。 */
export function queryNearestSourceFromContact(
  res: RoadMultiSourceResult,
  contact: RoadContact,
): { readonly dist: number; readonly sourceId: number } {
  const best = { dist: ROAD_DIST_INF, sourceId: -1 };
  considerContactEndpoint(res, contact.nodeA, contact.distA, best);
  considerContactEndpoint(res, contact.nodeB, contact.distB, best);
  const sameSeg = res.segmentSources.get(contact.segmentId);
  if (sameSeg && sameSeg.length > 0) {
    querySameSegmentNearest(sameSeg, contact.pos, best);
  }
  return best;
}
