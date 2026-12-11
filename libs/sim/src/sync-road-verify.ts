/**
 * 服务端同步与基线重建共用的道路等级解锁、地形合法性核验与造价下限计算。
 *
 * 直接复用 `road-geometry.ts` 的 `classifyRoadPath` 与 `computeRoadTileUnitCost`，
 * 保证服务端权威下限与客户端 `road-planner.ts` 口径逐格一致。
 */

import type { RoadGrade, SyncFacilityObject, SyncRoadSegment } from '@city-link/protocol';
import type { ClearedForestRun } from './codec-sections';
import type { BalanceConfig } from './config/types';
import {
  classifyRoadPath,
  computeRoadTileUnitCost,
  EMPTY_TILE_ROAD_INFO,
  getRoadUnlockLevel,
  isSameElevationHighwayContinuationAtTile,
  resolveRoadTileTerrainKind,
} from './road-geometry';
import type {
  ClassifiedRoadTile,
  RoadOccupancyLookup,
  TileExistingRoadInfo,
} from './road-geometry';
import { getEffectiveSegmentLength } from './sync-costs';
import { isSlopeTile, isTerrainSurfaceForest } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
const MAX_CLEARED_FOREST_RUN_LEN = 65_535;
const DIR_IDX_BY_DELTA = [0, 1, 2, 3, -1, 4, 5, 6, 7] as const;

interface TileLayerCounts {
  groundNormal: number;
  twoLane: number;
  fourLane: number;
  groundHighway: number;
  elevatedHighway: number;
  groundHighwayEndpoint: number;
  elevatedHighwayEndpoint: number;
  normalDirCounts?: Uint16Array;
  groundHighwayDirCounts?: Uint16Array;
  elevatedHighwayDirCounts?: Uint16Array;
}

type TileDirCountsKey = 'normalDirCounts' | 'groundHighwayDirCounts' | 'elevatedHighwayDirCounts';

/** 批次内被裁剪/移除旧路段在各格留下的历史规格凭证（每条旧段在单格仅允许抵扣一次，防重复抵扣）。 */
export interface RemovedRoadTileSpec {
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  /** 可选共享抵扣预算上限（用于取消含历史旧格抵扣的 build 道路纵深防御，确保总抵扣不超过未退还旧格价值）。 */
  readonly creditBudget?: { value: number };
}

/** 按同层道路格键分桶保存的历史规格凭证表（每移除/取消一条路段在对应格压入一条凭证）。 */
export type RemovedRoadTileCreditMap = Map<number, RemovedRoadTileSpec[]>;

function dirIndexBetween(fromTile: number, toTile: number): number {
  const dx = (toTile & 255) - (fromTile & 255);
  const dy = (toTile >> 8) - (fromTile >> 8);
  if (Math.abs(dx) > 1 || Math.abs(dy) > 1 || (dx === 0 && dy === 0)) return -1;
  return DIR_IDX_BY_DELTA[(dy + 1) * 3 + (dx + 1)] ?? -1;
}

function adjustDirCountByKey(
  counts: TileLayerCounts,
  key: TileDirCountsKey,
  dirIdx: number,
  delta: 1 | -1,
): void {
  if (dirIdx < 0) return;
  if (delta > 0) {
    counts[key] ??= new Uint16Array(8);
    counts[key][dirIdx] = (counts[key][dirIdx] ?? 0) + 1;
    return;
  }
  const arr = counts[key];
  if (!arr) return;
  const cur = arr[dirIdx] ?? 0;
  if (cur > 0) arr[dirIdx] = cur - 1;
}

function buildDirMask(dirCounts: Uint16Array | undefined): number {
  if (!dirCounts) return 0;
  let mask = 0;
  for (let d = 0; d < 8; d++) {
    if ((dirCounts[d] ?? 0) > 0) mask |= 1 << d;
  }
  return mask;
}

function dirCountsKeyForRoad(grade: RoadGrade, elevated: boolean): TileDirCountsKey {
  if (grade !== 'highway') return 'normalDirCounts';
  return elevated ? 'elevatedHighwayDirCounts' : 'groundHighwayDirCounts';
}

function decrementTileLayerCounts(
  counts: TileLayerCounts,
  grade: RoadGrade,
  isElevated: boolean,
): boolean {
  if (grade === 'two_lane') {
    counts.twoLane = Math.max(0, counts.twoLane - 1);
    counts.groundNormal = counts.twoLane + counts.fourLane;
  } else if (grade === 'four_lane') {
    counts.fourLane = Math.max(0, counts.fourLane - 1);
    counts.groundNormal = counts.twoLane + counts.fourLane;
  } else if (isElevated) {
    counts.elevatedHighway = Math.max(0, counts.elevatedHighway - 1);
  } else {
    counts.groundHighway = Math.max(0, counts.groundHighway - 1);
  }
  return counts.groundNormal === 0 && counts.groundHighway === 0 && counts.elevatedHighway === 0;
}

function pickMaxGroundNormalSpec(
  counts: TileLayerCounts,
  config: BalanceConfig,
): { grade: RoadGrade; elevated: boolean } | undefined {
  if (counts.twoLane > 0 && counts.fourLane > 0) {
    const fourCost = computeRoadTileUnitCost('four_lane', false, 'flat', config);
    const twoCost = computeRoadTileUnitCost('two_lane', false, 'flat', config);
    return fourCost >= twoCost
      ? { grade: 'four_lane', elevated: false }
      : { grade: 'two_lane', elevated: false };
  }
  if (counts.fourLane > 0) return { grade: 'four_lane', elevated: false };
  if (counts.twoLane > 0) return { grade: 'two_lane', elevated: false };
  return undefined;
}

/** 支持按路段增删的轻量路网分层占位计数器，用于单批多段道路顺序核验跨线桥、坡地跨笔转向与同层共享格静态抵扣。 */
export class MutableRoadOccupancy {
  private readonly tiles = new Map<number, TileLayerCounts>();

  constructor(initialSegments: Iterable<SyncRoadSegment>) {
    for (const seg of initialSegments) {
      this.addSegment(seg);
    }
  }

  private getOrCreate(tile: number): TileLayerCounts {
    let counts = this.tiles.get(tile);
    if (!counts) {
      counts = {
        groundNormal: 0,
        twoLane: 0,
        fourLane: 0,
        groundHighway: 0,
        elevatedHighway: 0,
        groundHighwayEndpoint: 0,
        elevatedHighwayEndpoint: 0,
      };
      this.tiles.set(tile, counts);
    }
    return counts;
  }

  private adjustSegmentDirs(tiles: readonly number[], key: TileDirCountsKey, delta: 1 | -1): void {
    for (let i = 0; i + 1 < tiles.length; i++) {
      const a = tiles[i] ?? 0;
      const b = tiles[i + 1] ?? 0;
      const ab = dirIndexBetween(a, b);
      if (ab < 0) continue;
      const ba = dirIndexBetween(b, a);
      const ca = delta > 0 ? this.getOrCreate(a) : this.tiles.get(a);
      const cb = delta > 0 ? this.getOrCreate(b) : this.tiles.get(b);
      if (ca) adjustDirCountByKey(ca, key, ab, delta);
      if (cb) adjustDirCountByKey(cb, key, ba, delta);
    }
  }

  private adjustHighwayEndpoints(tiles: readonly number[], elevated: boolean, delta: 1 | -1): void {
    if (tiles.length === 0) return;
    const epKey = elevated ? 'elevatedHighwayEndpoint' : 'groundHighwayEndpoint';
    const endpoints =
      tiles.length === 1 ? [tiles[0] ?? 0] : [tiles[0] ?? 0, tiles[tiles.length - 1] ?? 0];
    for (const tile of endpoints) {
      const counts = delta > 0 ? this.getOrCreate(tile) : this.tiles.get(tile);
      if (counts) counts[epKey] = Math.max(0, counts[epKey] + delta);
    }
  }

  addSegment(seg: SyncRoadSegment): void {
    const isHighway = seg.grade === 'highway';
    const isElevated = isHighway && seg.elevated;
    for (const tile of seg.tiles) {
      const counts = this.getOrCreate(tile);
      if (seg.grade === 'two_lane') {
        counts.twoLane += 1;
        counts.groundNormal += 1;
      } else if (seg.grade === 'four_lane') {
        counts.fourLane += 1;
        counts.groundNormal += 1;
      } else if (isElevated) {
        counts.elevatedHighway += 1;
      } else {
        counts.groundHighway += 1;
      }
    }
    this.adjustSegmentDirs(seg.tiles, dirCountsKeyForRoad(seg.grade, isElevated), 1);
    if (isHighway) {
      this.adjustHighwayEndpoints(seg.tiles, isElevated, 1);
    }
  }

  removeSegment(seg: SyncRoadSegment): void {
    const isHighway = seg.grade === 'highway';
    const isElevated = isHighway && seg.elevated;
    this.adjustSegmentDirs(seg.tiles, dirCountsKeyForRoad(seg.grade, isElevated), -1);
    if (isHighway) {
      this.adjustHighwayEndpoints(seg.tiles, isElevated, -1);
    }
    for (const tile of seg.tiles) {
      const counts = this.tiles.get(tile);
      if (counts && decrementTileLayerCounts(counts, seg.grade, isElevated)) {
        this.tiles.delete(tile);
      }
    }
  }

  /** 查询目标道路在第 `tileIdx` 格处可抵扣的既有同层最高道路规格（高速仅在端点续接/共线重合时抵扣）。 */
  getMaxExistingSameLayerSpec(
    road: Pick<SyncRoadSegment, 'grade' | 'elevated' | 'tiles'>,
    tileIdx: number,
    config: BalanceConfig,
  ): { grade: RoadGrade; elevated: boolean } | undefined {
    const tile = road.tiles[tileIdx] ?? -1;
    const counts = this.tiles.get(tile);
    if (!counts) return undefined;
    if (road.grade !== 'highway') {
      return pickMaxGroundNormalSpec(counts, config);
    }
    const elevated = road.elevated;
    const count = elevated ? counts.elevatedHighway : counts.groundHighway;
    if (count <= 0) return undefined;
    const epCount = elevated ? counts.elevatedHighwayEndpoint : counts.groundHighwayEndpoint;
    const dirMask = buildDirMask(
      elevated ? counts.elevatedHighwayDirCounts : counts.groundHighwayDirCounts,
    );
    return isSameElevationHighwayContinuationAtTile(road.tiles, tileIdx, epCount > 0, dirMask)
      ? { grade: 'highway', elevated }
      : undefined;
  }

  readonly lookup: RoadOccupancyLookup = (tileIndex: number): TileExistingRoadInfo => {
    const counts = this.tiles.get(tileIndex);
    if (!counts) return EMPTY_TILE_ROAD_INFO;
    return {
      hasGroundNormal: counts.groundNormal > 0,
      groundNormalDirMask: buildDirMask(counts.normalDirCounts),
      hasGroundHighway: counts.groundHighway > 0,
      hasElevatedHighway: counts.elevatedHighway > 0,
    };
  };
}

/** 构造同层道路格键（按普通路 / 地面高速 / 高架高速三层隔离）。 */
export function roadLayerTileKey(grade: RoadGrade, elevated: boolean, tileIndex: number): number {
  const layer = grade !== 'highway' ? 0 : elevated ? 2 : 1;
  return layer * MAP_TILE_COUNT + tileIndex;
}

function pushRemovedTileCredit(
  credits: RemovedRoadTileCreditMap,
  key: number,
  spec: RemovedRoadTileSpec,
): void {
  const bucket = credits.get(key);
  if (bucket) {
    bucket.push(spec);
  } else {
    credits.set(key, [spec]);
  }
}

/** 记录本批 `roadsRemove` 中原已核路段各格的历史规格，供局部换等级拆分旧段时按段数逐次抵扣。 */
export function recordRemovedRoadTileCredits(
  seg: SyncRoadSegment,
  credits: RemovedRoadTileCreditMap,
): void {
  const seen = new Set<number>();
  for (const tile of seg.tiles) {
    if (seen.has(tile)) continue;
    seen.add(tile);
    pushRemovedTileCredit(credits, roadLayerTileKey(seg.grade, seg.elevated, tile), {
      grade: seg.grade,
      elevated: seg.elevated,
    });
  }
}

/** 记录取消带历史旧格抵扣的 build 道路时未退还的旧格价值预算，供同批恢复原路段抵扣。 */
export function recordCancelledBuildRoadTileCredits(
  seg: SyncRoadSegment,
  priorCreditAmount: number,
  credits: RemovedRoadTileCreditMap,
): void {
  if (priorCreditAmount <= 0 || seg.tiles.length === 0) return;
  const budget = { value: priorCreditAmount };
  const seen = new Set<number>();
  for (const tile of seg.tiles) {
    if (seen.has(tile)) continue;
    seen.add(tile);
    pushRemovedTileCredit(credits, roadLayerTileKey(seg.grade, seg.elevated, tile), {
      grade: seg.grade,
      elevated: seg.elevated,
      creditBudget: budget,
    });
  }
}

function computeCandidateEffectiveCredit(
  nextUnitCost: number,
  rawOldUnitCost: number,
  credit: RemovedRoadTileSpec,
): number {
  const effectiveOld = Math.min(nextUnitCost, rawOldUnitCost);
  if (!credit.creditBudget) return effectiveOld;
  return Math.min(effectiveOld, Math.max(0, credit.creditBudget.value));
}

function applyTileCreditBudget(
  nextUnitCost: number,
  rawOldUnitCost: number,
  credit: RemovedRoadTileSpec,
): number {
  const applied = computeCandidateEffectiveCredit(nextUnitCost, rawOldUnitCost, credit);
  if (credit.creditBudget) {
    credit.creditBudget.value -= applied;
  }
  return applied;
}

/** 校验道路等级是否满足当前城市解锁等级；已有路段保持同级不变时放行。 */
export function isRoadUpsertLevelAllowed(
  road: SyncRoadSegment,
  prev: SyncRoadSegment | undefined,
  cityLevel: number,
): boolean {
  if (prev?.grade === road.grade) {
    return true;
  }
  return cityLevel >= getRoadUnlockLevel(road.grade);
}

interface CreditCandidateRank {
  readonly effectiveCredit: number;
  readonly isUnlimited: boolean;
  readonly rawOldUnitCost: number;
  readonly remainingBudget: number;
}

function rankRemovedCreditCandidate(
  spec: RemovedRoadTileSpec,
  nextUnitCost: number,
  computeOldUnitCost: (spec: RemovedRoadTileSpec) => number,
): CreditCandidateRank {
  const rawOldUnitCost = computeOldUnitCost(spec);
  const effectiveCredit = computeCandidateEffectiveCredit(nextUnitCost, rawOldUnitCost, spec);
  return {
    effectiveCredit,
    isUnlimited: spec.creditBudget === undefined,
    rawOldUnitCost,
    remainingBudget: spec.creditBudget ? Math.max(0, spec.creditBudget.value) : 0,
  };
}

function isBetterRemovedCreditRank(cand: CreditCandidateRank, best: CreditCandidateRank): boolean {
  if (cand.effectiveCredit !== best.effectiveCredit) {
    return cand.effectiveCredit > best.effectiveCredit;
  }
  if (cand.isUnlimited !== best.isUnlimited) {
    return cand.isUnlimited;
  }
  if (cand.rawOldUnitCost !== best.rawOldUnitCost) {
    return cand.rawOldUnitCost < best.rawOldUnitCost;
  }
  return cand.remainingBudget > best.remainingBudget;
}

function selectBestRemovedCredit(
  bucket: readonly RemovedRoadTileSpec[],
  nextUnitCost: number,
  computeOldUnitCost: (spec: RemovedRoadTileSpec) => number,
): { readonly index: number; readonly rank: CreditCandidateRank } | undefined {
  const first = bucket[0];
  if (!first) return undefined;
  let bestIdx = 0;
  let bestRank = rankRemovedCreditCandidate(first, nextUnitCost, computeOldUnitCost);
  for (let i = 1; i < bucket.length; i++) {
    const spec = bucket[i];
    if (!spec) continue;
    const rank = rankRemovedCreditCandidate(spec, nextUnitCost, computeOldUnitCost);
    if (isBetterRemovedCreditRank(rank, bestRank)) {
      bestIdx = i;
      bestRank = rank;
    }
  }
  return { index: bestIdx, rank: bestRank };
}

function consumeRemovedTileCredit(params: {
  grade: RoadGrade;
  elevated: boolean;
  tileIndex: number;
  nextUnitCost: number;
  existingStaticUnitCost: number;
  credits: RemovedRoadTileCreditMap | undefined;
  computeOldUnitCost: (spec: RemovedRoadTileSpec) => number;
}):
  { readonly credit: RemovedRoadTileSpec; readonly removedRawStaticUnitCost: number } | undefined {
  const {
    grade,
    elevated,
    tileIndex,
    nextUnitCost,
    existingStaticUnitCost,
    credits,
    computeOldUnitCost,
  } = params;
  if (!credits || existingStaticUnitCost >= nextUnitCost) return undefined;
  const key = roadLayerTileKey(grade, elevated, tileIndex);
  const bucket = credits.get(key);
  if (!bucket || bucket.length === 0) return undefined;
  const best = selectBestRemovedCredit(bucket, nextUnitCost, computeOldUnitCost);
  if (!best || best.rank.effectiveCredit <= existingStaticUnitCost) return undefined;
  const [picked] = bucket.splice(best.index, 1);
  if (bucket.length === 0) credits.delete(key);
  return picked
    ? { credit: picked, removedRawStaticUnitCost: best.rank.rawOldUnitCost }
    : undefined;
}

function resolveNewTilePriorCredit(params: {
  nextUnitCost: number;
  existingStaticUnitCost: number;
  credit: RemovedRoadTileSpec | undefined;
  removedRawStaticUnitCost: number;
}): number {
  const { nextUnitCost, existingStaticUnitCost, credit, removedRawStaticUnitCost } = params;
  if (!credit) {
    return existingStaticUnitCost;
  }
  return applyTileCreditBudget(nextUnitCost, removedRawStaticUnitCost, credit);
}

function computeFlatTilePriorCredit(params: {
  road: SyncRoadSegment;
  tileIdx: number;
  nextUnit: number;
  removedCredits: RemovedRoadTileCreditMap | undefined;
  occupancy: MutableRoadOccupancy | undefined;
  config: BalanceConfig;
}): number {
  const { road, tileIdx, nextUnit, removedCredits, occupancy, config } = params;
  const tile = road.tiles[tileIdx] ?? 0;
  const existingSpec = occupancy?.getMaxExistingSameLayerSpec(road, tileIdx, config);
  const existingStaticUnitCost = existingSpec
    ? computeRoadTileUnitCost(existingSpec.grade, existingSpec.elevated, 'flat', config)
    : 0;
  const consumed = consumeRemovedTileCredit({
    grade: road.grade,
    elevated: road.elevated,
    tileIndex: tile,
    nextUnitCost: nextUnit,
    existingStaticUnitCost,
    credits: removedCredits,
    computeOldUnitCost: (spec) =>
      computeRoadTileUnitCost(spec.grade, spec.elevated, 'flat', config),
  });
  return resolveNewTilePriorCredit({
    nextUnitCost: nextUnit,
    existingStaticUnitCost,
    credit: consumed?.credit,
    removedRawStaticUnitCost: consumed?.removedRawStaticUnitCost ?? 0,
  });
}

function computeFlatRoadDeltaCost(params: {
  road: SyncRoadSegment;
  prev: SyncRoadSegment | undefined;
  nextLen: number;
  removedCredits: RemovedRoadTileCreditMap | undefined;
  occupancy: MutableRoadOccupancy | undefined;
  config: BalanceConfig;
}): number {
  const { road, prev, nextLen, removedCredits, occupancy, config } = params;
  const nextUnit = computeRoadTileUnitCost(road.grade, road.elevated, 'flat', config);
  if (prev) {
    const prevLen = getEffectiveSegmentLength(prev);
    const prevUnit = computeRoadTileUnitCost(prev.grade, prev.elevated, 'flat', config);
    const commonLen = Math.min(prevLen, nextLen);
    const addedLen = Math.max(0, nextLen - prevLen);
    return commonLen * Math.max(0, nextUnit - prevUnit) + addedLen * nextUnit;
  }
  if ((!removedCredits || removedCredits.size === 0) && !occupancy) {
    return nextLen * nextUnit;
  }
  let sum = Math.max(0, nextLen - road.tiles.length) * nextUnit;
  for (let i = 0; i < road.tiles.length; i++) {
    const priorCredit = computeFlatTilePriorCredit({
      road,
      tileIdx: i,
      nextUnit,
      removedCredits,
      occupancy,
      config,
    });
    sum += Math.max(0, nextUnit - priorCredit);
  }
  return sum;
}

function resolveBaseTerrainKind(
  tile: ClassifiedRoadTile,
  terrain: SimTerrainView,
): 'flat' | 'slope' | 'bridge' {
  if (tile.isBridge) return 'bridge';
  return isSlopeTile(terrain, tile.x, tile.y) ? 'slope' : 'flat';
}

function computeExtraLengthDeltaCost(
  road: SyncRoadSegment,
  prev: SyncRoadSegment | undefined,
  nextLen: number,
  config: BalanceConfig,
): number {
  const nextExtra = Math.max(0, nextLen - road.tiles.length);
  const nextFlat = computeRoadTileUnitCost(road.grade, road.elevated, 'flat', config);
  if (!prev) {
    return nextExtra * nextFlat;
  }
  const prevExtra = Math.max(0, getEffectiveSegmentLength(prev) - prev.tiles.length);
  const prevFlat = computeRoadTileUnitCost(prev.grade, prev.elevated, 'flat', config);
  const commonExtra = Math.min(prevExtra, nextExtra);
  const addedExtra = Math.max(0, nextExtra - prevExtra);
  return commonExtra * Math.max(0, nextFlat - prevFlat) + addedExtra * nextFlat;
}

function computeImmutableOldUnitCost(
  ct: ClassifiedRoadTile,
  spec: { grade: RoadGrade; elevated: boolean },
  terrain: SimTerrainView,
  config: BalanceConfig,
): number {
  const baseKind = resolveBaseTerrainKind(ct, terrain);
  const oldKind = resolveRoadTileTerrainKind(
    baseKind,
    spec.grade,
    spec.elevated,
    EMPTY_TILE_ROAD_INFO,
  );
  return computeRoadTileUnitCost(spec.grade, spec.elevated, oldKind, config);
}

function computeNewTerrainTilePriorCredit(params: {
  road: SyncRoadSegment;
  ct: ClassifiedRoadTile;
  tileIdx: number;
  occupancy: MutableRoadOccupancy;
  removedCredits: RemovedRoadTileCreditMap | undefined;
  terrain: SimTerrainView;
  config: BalanceConfig;
}): number {
  const { road, ct, tileIdx, occupancy, removedCredits, terrain, config } = params;
  const existingSpec = occupancy.getMaxExistingSameLayerSpec(road, tileIdx, config);
  const existingStaticUnitCost = existingSpec
    ? computeImmutableOldUnitCost(ct, existingSpec, terrain, config)
    : 0;
  const consumed = consumeRemovedTileCredit({
    grade: road.grade,
    elevated: road.elevated,
    tileIndex: ct.tileIndex,
    nextUnitCost: ct.unitCost,
    existingStaticUnitCost,
    credits: removedCredits,
    computeOldUnitCost: (spec) => computeImmutableOldUnitCost(ct, spec, terrain, config),
  });
  return resolveNewTilePriorCredit({
    nextUnitCost: ct.unitCost,
    existingStaticUnitCost,
    credit: consumed?.credit,
    removedRawStaticUnitCost: consumed?.removedRawStaticUnitCost ?? 0,
  });
}

function computeTerrainTilesDeltaCost(params: {
  road: SyncRoadSegment;
  classifiedTiles: readonly ClassifiedRoadTile[];
  prev: SyncRoadSegment | undefined;
  occupancy: MutableRoadOccupancy;
  removedCredits: RemovedRoadTileCreditMap | undefined;
  terrain: SimTerrainView;
  config: BalanceConfig;
}): number {
  const { road, classifiedTiles, prev, occupancy, removedCredits, terrain, config } = params;
  const prevTileSet = prev ? new Set<number>(prev.tiles) : undefined;
  let sum = 0;
  for (let i = 0; i < classifiedTiles.length; i++) {
    const ct = classifiedTiles[i];
    if (!ct) continue;
    if (prev) {
      const oldUnitCost = prevTileSet?.has(ct.tileIndex)
        ? computeImmutableOldUnitCost(ct, prev, terrain, config)
        : 0;
      sum += Math.max(0, ct.unitCost - oldUnitCost);
      continue;
    }
    const priorCredit = computeNewTerrainTilePriorCredit({
      road,
      ct,
      tileIdx: i,
      occupancy,
      removedCredits,
      terrain,
      config,
    });
    sum += Math.max(0, ct.unitCost - priorCredit);
  }
  return sum;
}

/** 计算既有路段升级至目标规格的全造价与差价（历史旧单价严格按不可变地形核算）。 */
export function computeRoadUpgradeCosts(params: {
  road: SyncRoadSegment;
  targetGrade: RoadGrade;
  targetElevated: boolean;
  terrain: SimTerrainView | undefined;
  occupancy: MutableRoadOccupancy | undefined;
  config: BalanceConfig;
}): { readonly fullCost: number; readonly deltaCost: number } {
  const { road, targetGrade, targetElevated, terrain, occupancy, config } = params;
  const len = getEffectiveSegmentLength(road);
  const nextFlat = computeRoadTileUnitCost(targetGrade, targetElevated, 'flat', config);
  if (!terrain || !occupancy) {
    const oldFlat = computeRoadTileUnitCost(road.grade, road.elevated, 'flat', config);
    return { fullCost: len * nextFlat, deltaCost: len * Math.max(0, nextFlat - oldFlat) };
  }
  occupancy.removeSegment(road);
  const classified = classifyRoadPath(
    {
      tiles: road.tiles,
      grade: targetGrade,
      elevated: targetElevated,
      terrain,
      existingRoads: occupancy.lookup,
    },
    config,
  );
  occupancy.addSegment(road);
  const extraLen = Math.max(0, len - road.tiles.length);
  const oldFlat = computeRoadTileUnitCost(road.grade, road.elevated, 'flat', config);
  let fullCost = extraLen * nextFlat;
  let deltaCost = extraLen * Math.max(0, nextFlat - oldFlat);
  for (const ct of classified.tiles) {
    fullCost += ct.unitCost;
    const oldUnit = computeImmutableOldUnitCost(ct, road, terrain, config);
    deltaCost += Math.max(0, ct.unitCost - oldUnit);
  }
  return { fullCost, deltaCost };
}

/** 单条 `roadsUpsert` 核验结果。 */
export type VerifyRoadUpsertResult =
  | { readonly accepted: true; readonly road: SyncRoadSegment; readonly costFloor: number }
  | { readonly accepted: false };

function verifyFlatRoadUpsert(params: {
  road: SyncRoadSegment;
  prev: SyncRoadSegment | undefined;
  nextLen: number;
  occupancy: MutableRoadOccupancy | undefined;
  removedCredits: RemovedRoadTileCreditMap | undefined;
  config: BalanceConfig;
}): VerifyRoadUpsertResult {
  const { road, prev, nextLen, occupancy, removedCredits, config } = params;
  if (prev && occupancy) occupancy.removeSegment(prev);
  const costFloor = computeFlatRoadDeltaCost({
    road,
    prev,
    nextLen,
    removedCredits,
    occupancy,
    config,
  });
  const verifiedRoad: SyncRoadSegment = { ...road, length: nextLen };
  occupancy?.addSegment(verifiedRoad);
  return { accepted: true, road: verifiedRoad, costFloor };
}

/**
 * 核验单条 `roadsUpsert` 的等级解锁、地形合法性，并计算权威造价下限。
 *
 * 当传入 `terrain` 与 `occupancy` 时执行完整地形与跨线桥校验并维护占位计数；
 * 未传 `terrain` 时执行等级解锁校验并回退平地基准造价差价。
 */
export function verifySingleRoadUpsert(params: {
  road: SyncRoadSegment;
  prev: SyncRoadSegment | undefined;
  cityLevel: number;
  terrain: SimTerrainView | undefined;
  occupancy: MutableRoadOccupancy | undefined;
  removedCredits?: RemovedRoadTileCreditMap;
  config: BalanceConfig;
}): VerifyRoadUpsertResult {
  const { road, prev, cityLevel, terrain, occupancy, removedCredits, config } = params;
  if (!isRoadUpsertLevelAllowed(road, prev, cityLevel)) {
    return { accepted: false };
  }
  const nextLen = getEffectiveSegmentLength(road);
  if (!terrain || !occupancy) {
    return verifyFlatRoadUpsert({ road, prev, nextLen, occupancy, removedCredits, config });
  }
  if (prev) occupancy.removeSegment(prev);
  const classified = classifyRoadPath(
    {
      tiles: road.tiles,
      grade: road.grade,
      elevated: road.elevated,
      terrain,
      existingRoads: occupancy.lookup,
    },
    config,
  );
  if (!classified.valid) {
    if (prev) occupancy.addSegment(prev);
    return { accepted: false };
  }
  const tilesCost = computeTerrainTilesDeltaCost({
    road,
    classifiedTiles: classified.tiles,
    prev,
    occupancy,
    removedCredits,
    terrain,
    config,
  });
  const extraCost = computeExtraLengthDeltaCost(road, prev, nextLen, config);
  const verifiedRoad: SyncRoadSegment = { ...road, length: nextLen };
  occupancy.addSegment(verifiedRoad);
  return { accepted: true, road: verifiedRoad, costFloor: tilesCost + extraCost };
}

/** 将升序游程编码的已核清森林格展开至目标格集合。 */
export function addClearedForestRunsToSet(
  runs: readonly ClearedForestRun[],
  target: Set<number>,
): void {
  for (const run of runs) {
    const end = Math.min(MAP_TILE_COUNT, run.start + run.count);
    for (let tile = Math.max(0, run.start); tile < end; tile++) {
      target.add(tile);
    }
  }
}

/** 将已核清森林格集合压缩为规范的升序非重叠 RLE（相邻游程自动合并，每段长度不超过 u16 上限）。 */
export function encodeTileSetToClearedForestRuns(tiles: ReadonlySet<number>): ClearedForestRun[] {
  if (tiles.size === 0) return [];
  const sorted = Array.from(tiles).sort((a, b) => a - b);
  const runs: ClearedForestRun[] = [];
  let start = sorted[0] ?? 0;
  let count = 1;
  for (let i = 1; i < sorted.length; i++) {
    const tile = sorted[i] ?? 0;
    if (tile === start + count && count < MAX_CLEARED_FOREST_RUN_LEN) {
      count += 1;
    } else {
      runs.push({ start, count });
      start = tile;
      count = 1;
    }
  }
  runs.push({ start, count });
  return runs;
}

/** 将已被既有道路或设施覆盖的原生森林格并入已清森林集合（用于拆除旧路段/旧设施时保留已清状态）。 */
export function markRemovedRoadForestCleared(
  road: SyncRoadSegment,
  terrain: SimTerrainView | undefined,
  clearedForestSet: Set<number>,
): void {
  if (!terrain) return;
  for (const tile of road.tiles) {
    if (isTerrainSurfaceForest(terrain.surface[tile] ?? 0)) {
      clearedForestSet.add(tile);
    }
  }
}

/** 将已被拆除旧设施覆盖的原生森林格并入已清森林集合。 */
export function markRemovedFacilityForestCleared(
  obj: SyncFacilityObject,
  terrain: SimTerrainView | undefined,
  clearedForestSet: Set<number>,
): void {
  if (!terrain) return;
  for (let dy = 0; dy < obj.depth; dy++) {
    const row = (obj.anchorY + dy) * terrain.size;
    for (let dx = 0; dx < obj.width; dx++) {
      const tile = row + obj.anchorX + dx;
      if (isTerrainSurfaceForest(terrain.surface[tile] ?? 0)) {
        clearedForestSet.add(tile);
      }
    }
  }
}

/** 收集批处理前已核路网、设施与历史已清森林覆盖的格集合（这些格上的森林在历史批次已清除）。 */
export function collectPreExistingCoveredTiles(
  roads: Iterable<SyncRoadSegment>,
  objects: Iterable<SyncFacilityObject>,
  clearedForestTiles?: ReadonlySet<number>,
): Set<number> {
  const covered = new Set<number>(clearedForestTiles);
  for (const road of roads) {
    for (const tile of road.tiles) {
      covered.add(tile);
    }
  }
  for (const obj of objects) {
    for (let dy = 0; dy < obj.depth; dy++) {
      const row = (obj.anchorY + dy) * MAP_GRID_SIZE;
      for (let dx = 0; dx < obj.width; dx++) {
        covered.add(row + obj.anchorX + dx);
      }
    }
  }
  return covered;
}

/** 记录本批新增道路格落于原生森林的去重格索引。 */
export function collectNewRoadForestTiles(
  road: SyncRoadSegment,
  prev: SyncRoadSegment | undefined,
  preExistingCovered: ReadonlySet<number>,
  terrain: SimTerrainView,
  requiredForestOut: Set<number>,
): void {
  const prevSet = prev ? new Set<number>(prev.tiles) : undefined;
  for (const tile of road.tiles) {
    if (prevSet?.has(tile) || preExistingCovered.has(tile)) continue;
    if (isTerrainSurfaceForest(terrain.surface[tile] ?? 0)) {
      requiredForestOut.add(tile);
    }
  }
}

function isCoordInsideFacility(
  x: number,
  y: number,
  rect: Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
): boolean {
  return (
    x >= rect.anchorX &&
    x < rect.anchorX + rect.width &&
    y >= rect.anchorY &&
    y < rect.anchorY + rect.depth
  );
}

/** 记录本批新增设施占地落于原生森林的去重格索引。 */
export function collectNewFacilityForestTiles(
  obj: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  preExistingCovered: ReadonlySet<number>,
  terrain: SimTerrainView,
  requiredForestOut: Set<number>,
): void {
  for (let dy = 0; dy < obj.depth; dy++) {
    const y = obj.anchorY + dy;
    const row = y * terrain.size;
    for (let dx = 0; dx < obj.width; dx++) {
      const x = obj.anchorX + dx;
      if (prev && isCoordInsideFacility(x, y, prev)) continue;
      const tile = row + x;
      if (!preExistingCovered.has(tile) && isTerrainSurfaceForest(terrain.surface[tile] ?? 0)) {
        requiredForestOut.add(tile);
      }
    }
  }
}

/** 统计地形中的原生森林总格数，用于夹紧 `clearedForestTiles` 上界。 */
export function countTerrainForestTiles(terrain: SimTerrainView): number {
  let count = 0;
  for (const surfaceByte of terrain.surface) {
    if (isTerrainSurfaceForest(surfaceByte)) {
      count += 1;
    }
  }
  return count;
}

/** 核算本批权威有效清森林格数：上界夹紧至地形森林总数，下界不低于本批新建道路/设施踩中的原生森林去重格数。 */
export function computeEffectiveClearedForestTiles(
  reportedClearedForestTiles: number,
  requiredForestTiles: number,
  terrain: SimTerrainView | undefined,
): number {
  const safeReported = Math.max(0, reportedClearedForestTiles);
  if (terrain === undefined) {
    return safeReported;
  }
  const totalTerrainForest = countTerrainForestTiles(terrain);
  return Math.max(Math.min(safeReported, totalTerrainForest), requiredForestTiles);
}
