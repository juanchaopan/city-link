/**
 * 模拟引擎内部共用的纯整数确定性辅助原语。
 *
 * 包含：最大余数法整数分摊、建筑容量/岗位分配、搬空线性进度缩减、
 * 路网格-图映射与平坦二叉堆多源最短路、以及奖励建筑查询。
 */

import type {
  BuildingType,
  DensityTier,
  SyncBuilding,
  SyncFacilityObject,
} from '@city-link/protocol';
import type { BuildingRuntimeState, JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  createDefaultBuildingRuntime,
  getRoadSegmentTiles,
  OBJECT_STATUS_CODE,
  ROAD_GRADE_CODE,
  ROAD_LAYER_KIND,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState, RoadGraph } from './sim-state';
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

/** 单个雇主在 4 个星级档位（1★..4★）上的空岗统计与总在岗人数。 */
export interface EmployerJobStats {
  readonly openByStar: [number, number, number, number];
  readonly totalAssigned: number;
}

interface VacatingBaseline {
  readonly statusSince: number;
  readonly residentsByEdu: [number, number, number, number];
  readonly jobsByStars: [number, number, number, number];
}

const VACATING_BASELINES = new WeakMap<CitySimState, Map<number, VacatingBaseline>>();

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

/** 安全读取带哨兵值的普通整数数组下标，缺省返回 -1。 */
export function atNeg1(arr: readonly number[], idx: number): number {
  return arr[idx] ?? -1;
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

/** 按对象 ID 升序返回当前全部建筑数组（已按升序插入时跳过 O(N log N) 排序）。 */
export function getSortedBuildings(state: CitySimState): SyncBuilding[] {
  const out: SyncBuilding[] = [];
  let prevId = -1;
  let sorted = true;
  for (const b of state.buildings.values()) {
    out.push(b);
    if (b.id < prevId) sorted = false;
    prevId = b.id;
  }
  if (!sorted) out.sort((a, b) => a.id - b.id);
  return out;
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

/** 判断城市是否拥有生效中的指定奖励建筑。 */
export function hasStateRewardBuilding(state: CitySimState, rewardId: string): boolean {
  for (const fac of state.facilities.values()) {
    if (
      fac.kind === 'reward_building' &&
      fac.subtype === rewardId &&
      isObjectOperational(fac.status)
    ) {
      return true;
    }
  }
  return false;
}

/** 汇总所有生效中奖励建筑对指定 `target` 的 `add` 型修正总和。 */
export function sumStateRewardAddBonus(
  state: CitySimState,
  target: string,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  let sum = 0;
  for (const fac of state.facilities.values()) {
    if (fac.kind !== 'reward_building' || !isObjectOperational(fac.status)) continue;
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
export function applyVacatingProgress(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  if (state.buildings.size === 0) return;
  const baselines = getOrCreateVacatingMap(state);
  let anyTrimmed = false;

  for (const b of getSortedBuildings(state)) {
    if (b.status !== 'vacating') {
      baselines.delete(b.id);
      continue;
    }
    const base = getOrResetVacatingBaseline(baselines, b);
    const remBps = getVacatingRemainingBps(b, simNowMs, config);
    if (shrinkVacatingBuilding(state, b, base, remBps)) {
      anyTrimmed = true;
    }
  }

  for (const id of Array.from(baselines.keys())) {
    if (!state.buildings.has(id)) baselines.delete(id);
  }
  if (anyTrimmed) {
    state.jobAssignments = state.jobAssignments.filter((r) => r.count > 0);
  }
}

/** 合并同 `(residentialId, employerId, edu)` 的就业分配行、移除空行并按确定性顺序排序。 */
export function mergeAndSortJobAssignments(rows: readonly JobAssignmentRow[]): JobAssignmentRow[] {
  const byKey = new Map<number, JobAssignmentRow>();
  for (const row of rows) {
    if (row.count <= 0) continue;
    const key = (row.residentialId * 1_048_576 + row.employerId) * 4 + (row.edu & 3);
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

function allocateWorkersToJobSlots(
  b: SyncBuilding,
  assignedByEdu: readonly [number, number, number, number],
  hasVocational: boolean,
): [number, number, number, number] {
  const open: [number, number, number, number] = [...b.jobsByStars];
  const isInd = b.type === 'industrial';
  for (let edu = 3; edu >= 0; edu--) {
    let rem = assignedByEdu[edu] ?? 0;
    if (rem <= 0) continue;
    const tiers = getEligibleJobTiersForEdu(edu, isInd && hasVocational);
    for (const s of tiers) {
      if (rem <= 0) break;
      const avail = open[s] ?? 0;
      if (avail <= 0) continue;
      const take = Math.min(rem, avail);
      open[s] = avail - take;
      rem -= take;
    }
  }
  return open;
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

/** 汇总所有非住宅雇主建筑的各星级剩余空岗与总在岗人数。 */
export function computeEmployerJobStatsMap(
  state: CitySimState,
  hasVocational: boolean,
): Map<number, EmployerJobStats> {
  const assignedByEmp = new Map<number, [number, number, number, number]>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    let tuple = assignedByEmp.get(row.employerId);
    if (!tuple) {
      tuple = [0, 0, 0, 0];
      assignedByEmp.set(row.employerId, tuple);
    }
    const eduIdx = clampInt(row.edu, 0, 3);
    tuple[eduIdx] = (tuple[eduIdx] ?? 0) + row.count;
  }

  const result = new Map<number, EmployerJobStats>();
  for (const b of state.buildings.values()) {
    if (b.type === 'residential') continue;
    const byEdu = assignedByEmp.get(b.id) ?? [0, 0, 0, 0];
    const totalAssigned = byEdu[0] + byEdu[1] + byEdu[2] + byEdu[3];
    const openByStar = allocateWorkersToJobSlots(b, byEdu, hasVocational);
    result.set(b.id, { openByStar, totalAssigned });
  }
  return result;
}

function isOperationalNormalRoadSlot(state: CitySimState, slot: number): boolean {
  const status = state.roads.status[slot] ?? 0;
  const isOp =
    status === OBJECT_STATUS_CODE.ACTIVE ||
    status === OBJECT_STATUS_CODE.UPGRADING ||
    status === OBJECT_STATUS_CODE.DEMOLISHING;
  if (!isOp) return false;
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
  readonly dist: Int32Array;
  readonly node: Int32Array;
  size: number;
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
  if (target.node < 0 || target.newDist > target.maxDist) return;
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
export function runMultiSourceRoadDijkstra(
  graph: RoadGraph,
  seeds: readonly RoadMultiSourceSeed[],
  maxDist = ROAD_DIST_INF - 1,
): RoadMultiSourceResult {
  const n = graph.nodeCount;
  const dist = new Int32Array(n);
  dist.fill(ROAD_DIST_INF);
  const sourceId = new Int32Array(n);
  sourceId.fill(-1);
  const segmentSources = new Map<number, RoadMultiSourceSeed[]>();

  if (n === 0 || seeds.length === 0) {
    return { dist, sourceId, segmentSources };
  }

  const heapCap = Math.max(256, n * 4 + seeds.length * 2);
  const heap: FlatMinHeap = {
    dist: new Int32Array(heapCap),
    node: new Int32Array(heapCap),
    size: 0,
  };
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

/** 查询某个路网接触点到多源最短路最近起点的精确路网距离与起点编号（含同路段二分直连校正）。 */
export function queryNearestSourceFromContact(
  res: RoadMultiSourceResult,
  contact: RoadContact,
): { readonly dist: number; readonly sourceId: number } {
  const best = { dist: ROAD_DIST_INF, sourceId: -1 };
  if (contact.nodeA >= 0) {
    const dA = res.dist[contact.nodeA] ?? ROAD_DIST_INF;
    if (dA < ROAD_DIST_INF) {
      considerCandidateDist(best, dA + contact.distA, i32At(res.sourceId, contact.nodeA));
    }
  }
  if (contact.nodeB >= 0) {
    const dB = res.dist[contact.nodeB] ?? ROAD_DIST_INF;
    if (dB < ROAD_DIST_INF) {
      considerCandidateDist(best, dB + contact.distB, i32At(res.sourceId, contact.nodeB));
    }
  }
  const sameSeg = res.segmentSources.get(contact.segmentId);
  if (sameSeg && sameSeg.length > 0) {
    querySameSegmentNearest(sameSeg, contact.pos, best);
  }
  return best;
}
