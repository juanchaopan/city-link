/**
 * 服务端同步与基线重建共用的道路等级解锁、地形合法性核验与造价下限计算。
 *
 * 直接复用 `road-geometry.ts` 的 `classifyRoadPath` 与 `computeRoadTileUnitCost`，
 * 保证服务端权威下限与客户端 `road-planner.ts` 口径逐格一致。
 *
 * 造价按格子补差价：几段合成一段、一段拆成几段时，覆盖同样格子的部分不收钱也不退钱。
 */

import type { RoadGrade, SyncFacilityObject, SyncRoadSegment } from '@city-link/protocol';
import type { ClearedForestRun } from './codec-sections';
import type { BalanceConfig } from './config/types';
import { chargeTiles, sumCharges, sumFullCost } from './line-billing';
import type { TileCharge, TilePrice } from './line-billing';
import { withOverpassTiles } from './rail-crossing';
import type { CrossedLines } from './rail-crossing';
import {
  classifyRoadPath,
  computeRoadTileUnitCost,
  EMPTY_TILE_ROAD_INFO,
  encodeRoadLevelCode,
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
import { findPaidOverpassTiles } from './sync-overpass';
import { isSlopeTile, isTerrainSurfaceForest } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
const MAX_CLEARED_FOREST_RUN_LEN = 65_535;
const DIR_IDX_BY_DELTA = [0, 1, 2, 3, -1, 4, 5, 6, 7] as const;

type RoadSpec = Pick<SyncRoadSegment, 'grade' | 'elevated'>;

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

/** 批次内被裁剪/移除旧路段在各格留下的历史规格凭证（旧段每经过一格留一张，用一次就作废，防重复抵扣）。 */
export interface RemovedRoadTileSpec {
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  /** 可选共享抵扣预算上限（用于取消含历史旧格抵扣的 build 道路纵深防御，确保总抵扣不超过未退还旧格价值）。 */
  readonly creditBudget?: { value: number };
}

/** 按同层道路格键分桶保存的历史规格凭证表（每移除/取消一条路段在对应格压入一条凭证）。 */
export type RemovedRoadTileCreditMap = Map<number, RemovedRoadTileSpec[]>;

/** 每张凭证表里登记过的全部同层道路格键；凭证用掉以后仍然查得到这一格原来有路。 */
const REMOVED_TILE_KEYS = new WeakMap<RemovedRoadTileCreditMap, Set<number>>();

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
): RoadSpec | undefined {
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
  private readonly initialTileKeys = new Set<number>();

  constructor(initialSegments: Iterable<SyncRoadSegment>) {
    for (const seg of initialSegments) {
      this.addSegment(seg);
      for (const tile of seg.tiles) {
        this.initialTileKeys.add(roadLayerTileKey(seg.grade, seg.elevated, tile));
      }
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

  /** 这一格在核验开始时就有这一层的路，不是本批新修的。 */
  hadLayerAtStart(tileKey: number): boolean {
    return this.initialTileKeys.has(tileKey);
  }

  /** 一格上和 `spec` 同一层的路里等级最高的，不管走向。 */
  getTopSameLayerSpec(spec: RoadSpec, tile: number, config: BalanceConfig): RoadSpec | undefined {
    const counts = this.tiles.get(tile);
    if (!counts) return undefined;
    if (spec.grade !== 'highway') return pickMaxGroundNormalSpec(counts, config);
    const count = spec.elevated ? counts.elevatedHighway : counts.groundHighway;
    return count > 0 ? { grade: 'highway', elevated: spec.elevated } : undefined;
  }

  /** 查询目标道路在第 `tileIdx` 格处可抵扣的既有同层最高道路规格（高速仅在端点续接/共线重合时抵扣）。 */
  getMaxExistingSameLayerSpec(
    road: Pick<SyncRoadSegment, 'grade' | 'elevated' | 'tiles'>,
    tileIdx: number,
    config: BalanceConfig,
  ): RoadSpec | undefined {
    const tile = road.tiles[tileIdx] ?? -1;
    const spec = this.getTopSameLayerSpec(road, tile, config);
    const counts = this.tiles.get(tile);
    if (!spec || !counts || spec.grade !== 'highway') return spec;
    const [endpointCount, dirCounts] = spec.elevated
      ? [counts.elevatedHighwayEndpoint, counts.elevatedHighwayDirCounts]
      : [counts.groundHighwayEndpoint, counts.groundHighwayDirCounts];
    return isSameElevationHighwayContinuationAtTile(
      road.tiles,
      tileIdx,
      endpointCount > 0,
      buildDirMask(dirCounts),
    )
      ? spec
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

/** 判断两种道路规格是不是同一层。 */
export function isSameRoadLayer(a: RoadSpec, b: RoadSpec): boolean {
  return roadLayerTileKey(a.grade, a.elevated, 0) === roadLayerTileKey(b.grade, b.elevated, 0);
}

function isSameRoadSpec(a: RoadSpec, b: RoadSpec): boolean {
  return a.grade === b.grade && a.elevated === b.elevated;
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

/** 本批移除的旧路里，这一格有没有和 `spec` 同样等级、还没抵给别的新路的。 */
export function hasRemovedRoad(
  credits: RemovedRoadTileCreditMap,
  spec: RoadSpec,
  tile: number,
): boolean {
  const bucket = credits.get(roadLayerTileKey(spec.grade, spec.elevated, tile)) ?? [];
  return bucket.some((removed) => !removed.creditBudget && isSameRoadSpec(removed, spec));
}

/** 记录本批 `roadsRemove` 中原已核路段各格的历史规格，供拆分和合并旧段时逐次抵扣；两次经过同一格的旧段留两张。 */
export function recordRemovedRoadTileCredits(
  seg: SyncRoadSegment,
  credits: RemovedRoadTileCreditMap,
): void {
  const removedKeys = REMOVED_TILE_KEYS.get(credits) ?? new Set<number>();
  REMOVED_TILE_KEYS.set(credits, removedKeys);
  for (const tile of seg.tiles) {
    const key = roadLayerTileKey(seg.grade, seg.elevated, tile);
    removedKeys.add(key);
    pushRemovedTileCredit(credits, key, { grade: seg.grade, elevated: seg.elevated });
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
  for (const tile of new Set(seg.tiles)) {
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
  /** 抵得一样多时先用等级低的旧路，等级高的留给更贵的新路。 */
  readonly level: number;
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
    level: encodeRoadLevelCode(spec.grade, spec.elevated),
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
  if (cand.level !== best.level) return cand.level < best.level;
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

type TilePrior = Pick<TilePrice, 'prior' | 'isPriorRemoved'>;

/** 一格上仍在的同层旧路和本批移除的旧路，取抵得多的一个。 */
function computeTilePriorCredit(params: {
  road: SyncRoadSegment;
  tileIdx: number;
  nextUnitCost: number;
  occupancy: MutableRoadOccupancy | undefined;
  removedCredits: RemovedRoadTileCreditMap | undefined;
  computeOldUnitCost: (spec: RoadSpec) => number;
  config: BalanceConfig;
}): TilePrior {
  const { road, tileIdx, nextUnitCost, occupancy, removedCredits, computeOldUnitCost, config } =
    params;
  const existingSpec = occupancy?.getMaxExistingSameLayerSpec(road, tileIdx, config);
  const existingStaticUnitCost = existingSpec ? computeOldUnitCost(existingSpec) : 0;
  const consumed = consumeRemovedTileCredit({
    grade: road.grade,
    elevated: road.elevated,
    tileIndex: road.tiles[tileIdx] ?? 0,
    nextUnitCost,
    existingStaticUnitCost,
    credits: removedCredits,
    computeOldUnitCost,
  });
  if (!consumed) return { prior: existingStaticUnitCost, isPriorRemoved: false };
  return {
    prior: applyTileCreditBudget(nextUnitCost, consumed.removedRawStaticUnitCost, consumed.credit),
    isPriorRemoved: true,
  };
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

interface RoadDeltaCostParams {
  readonly road: SyncRoadSegment;
  readonly prev: SyncRoadSegment | undefined;
  readonly occupancy: MutableRoadOccupancy | undefined;
  readonly removedCredits: RemovedRoadTileCreditMap | undefined;
  readonly config: BalanceConfig;
}

/** 查一格同一层原来有没有还在的路，这条路自己原来的格子也算。 */
function createHeldLookup(params: RoadDeltaCostParams): (tile: number) => boolean {
  const { road, prev, occupancy, config } = params;
  const ownTiles = new Set(prev && isSameRoadLayer(prev, road) ? prev.tiles : []);
  return (tile) =>
    ownTiles.has(tile) || occupancy?.getTopSameLayerSpec(road, tile, config) !== undefined;
}

/** 没有地形时一律按平地价逐格补差价。 */
function chargeFlatTiles(params: RoadDeltaCostParams): TileCharge[] {
  const { road, prev, config } = params;
  const prevTiles = new Set(prev?.tiles);
  const isHeld = createHeldLookup(params);
  const flatCostOf = (spec: RoadSpec): number =>
    computeRoadTileUnitCost(spec.grade, spec.elevated, 'flat', config);
  const unitCost = flatCostOf(road);
  return chargeTiles(road.tiles, (tile, tileIdx) => {
    const wasHeld = isHeld(tile);
    if (prev && prevTiles.has(tile)) {
      return { unitCost, prior: flatCostOf(prev), isPriorRemoved: false, wasHeld };
    }
    const prior = computeTilePriorCredit({
      ...params,
      tileIdx,
      nextUnitCost: unitCost,
      computeOldUnitCost: flatCostOf,
    });
    return { unitCost, ...prior, wasHeld };
  });
}

function resolveBaseTerrainKind(
  tile: ClassifiedRoadTile,
  terrain: SimTerrainView,
): 'flat' | 'slope' | 'bridge' {
  if (tile.isBridge) return 'bridge';
  return isSlopeTile(terrain, tile.x, tile.y) ? 'slope' : 'flat';
}

function computeImmutableOldUnitCost(
  ct: ClassifiedRoadTile,
  spec: RoadSpec,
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

/**
 * 这一格的普通路和地面高速在本批之前就已经交叉，跨线桥的钱当时付过。
 *
 * 只凭移除的旧路不能证明这一点：先移除旧路、再新修横穿的高速、最后把旧路加回来，
 * 跨线桥的钱就没有人付。
 */
function wasCrossingBeforeBatch(
  road: SyncRoadSegment,
  tile: number,
  occupancy: MutableRoadOccupancy | undefined,
  removedCredits: RemovedRoadTileCreditMap | undefined,
): boolean {
  const crossingGrade = road.grade === 'highway' ? 'two_lane' : 'highway';
  const crossingKey = roadLayerTileKey(crossingGrade, false, tile);
  const removedKeys = removedCredits && REMOVED_TILE_KEYS.get(removedCredits);
  return (
    (occupancy?.hadLayerAtStart(crossingKey) ?? false) || (removedKeys?.has(crossingKey) ?? false)
  );
}

function chargeTerrainTiles(
  params: RoadDeltaCostParams & {
    readonly classifiedTiles: readonly ClassifiedRoadTile[];
    readonly terrain: SimTerrainView;
  },
): TileCharge[] {
  const { road, classifiedTiles, prev, occupancy, removedCredits, terrain, config } = params;
  const prevTiles = new Set(prev?.tiles);
  const isHeld = createHeldLookup(params);
  const tileIndexes = classifiedTiles.map(({ tileIndex }) => tileIndex);
  return chargeTiles(tileIndexes, (tile, tileIdx) => {
    const ct = classifiedTiles[tileIdx];
    const wasHeld = isHeld(tile);
    if (!ct) return { unitCost: 0, prior: 0, isPriorRemoved: false, wasHeld };
    const { unitCost } = ct;
    if (prev && prevTiles.has(tile)) {
      const prior = isSameRoadSpec(prev, road)
        ? unitCost
        : computeImmutableOldUnitCost(ct, prev, terrain, config);
      return { unitCost, prior, isPriorRemoved: false, wasHeld };
    }
    const prior = computeTilePriorCredit({
      ...params,
      tileIdx,
      nextUnitCost: unitCost,
      computeOldUnitCost: (spec) =>
        isSameRoadSpec(spec, road) && wasCrossingBeforeBatch(road, tile, occupancy, removedCredits)
          ? unitCost
          : computeImmutableOldUnitCost(ct, spec, terrain, config),
    });
    return { unitCost, ...prior, wasHeld };
  });
}

/** 一条路上原来就有同样规格旧路的格子：自己原来的格子、仍在的同层旧路，和本批移除的同层旧路。 */
function collectLaidTiles(params: RoadDeltaCostParams): ReadonlySet<number> {
  const { road, prev, occupancy, removedCredits, config } = params;
  const laid = new Set(prev && isSameRoadSpec(prev, road) ? prev.tiles : []);
  const removedKeys = removedCredits && REMOVED_TILE_KEYS.get(removedCredits);
  road.tiles.forEach((tile, i) => {
    const isLaid =
      removedKeys?.has(roadLayerTileKey(road.grade, road.elevated, tile)) === true ||
      occupancy?.getMaxExistingSameLayerSpec(road, i, config) !== undefined;
    if (isLaid) laid.add(tile);
  });
  return laid;
}

/** 改建一条路要付的钱：全造价用来折算工期，差价逐格记下来。 */
export interface RoadUpgradeCosts {
  readonly fullCost: number;
  readonly deltaCost: number;
  /** 上报长度比格数多出来的部分要补的差价。 */
  readonly extraCost: number;
  readonly charges: readonly TileCharge[];
  /** 别的路已经修到这个等级的格子。 */
  readonly laidTiles: ReadonlySet<number>;
}

/** 一条路经过的格子里，别的路已经修到同样等级的。 */
function listTilesLaidByOthers(
  road: SyncRoadSegment,
  occupancy: MutableRoadOccupancy,
  config: BalanceConfig,
): ReadonlySet<number> {
  const level = encodeRoadLevelCode(road.grade, road.elevated);
  const laidTiles = road.tiles.filter((_, i) => {
    const other = occupancy.getMaxExistingSameLayerSpec(road, i, config);
    return other !== undefined && encodeRoadLevelCode(other.grade, other.elevated) >= level;
  });
  return new Set(laidTiles);
}

/** 计算既有路段升级至目标规格的全造价与差价（历史旧单价严格按不可变地形核算）。 */
export function computeRoadUpgradeCosts(params: {
  road: SyncRoadSegment;
  targetGrade: RoadGrade;
  targetElevated: boolean;
  terrain: SimTerrainView | undefined;
  occupancy: MutableRoadOccupancy | undefined;
  /** 改成地面高速后要架桥跨过的铁轨。 */
  crossedRails: CrossedLines | undefined;
  config: BalanceConfig;
}): RoadUpgradeCosts {
  const { road, targetGrade, targetElevated, terrain, occupancy, config } = params;
  const target: RoadSpec = { grade: targetGrade, elevated: targetElevated };
  const flatCostOf = (spec: RoadSpec): number =>
    computeRoadTileUnitCost(spec.grade, spec.elevated, 'flat', config);
  const nextFlat = flatCostOf(target);
  const extraLen = Math.max(0, getEffectiveSegmentLength(road) - road.tiles.length);
  const extraCost = extraLen * Math.max(0, nextFlat - flatCostOf(road));
  const isUpgradeInLayer = isSameRoadLayer(road, target);
  const summarize = (
    fullTilesCost: number,
    charges: readonly TileCharge[],
    laidTiles: ReadonlySet<number>,
  ): RoadUpgradeCosts => ({
    fullCost: extraLen * nextFlat + fullTilesCost,
    deltaCost: extraCost + sumCharges(charges),
    extraCost,
    charges,
    laidTiles,
  });
  if (!terrain || !occupancy) {
    const price = { unitCost: nextFlat, prior: flatCostOf(road), isPriorRemoved: false };
    const charges = chargeTiles(road.tiles, () => ({ ...price, wasHeld: isUpgradeInLayer }));
    return summarize(new Set(road.tiles).size * nextFlat, charges, new Set());
  }
  const overpassTiles = findPaidOverpassTiles(road.tiles, params.crossedRails, () => false);
  occupancy.removeSegment(road);
  const { tiles } = classifyRoadPath(
    {
      tiles: road.tiles,
      ...target,
      terrain,
      existingRoads: withOverpassTiles(occupancy.lookup, overpassTiles),
    },
    config,
  );
  const tileIndexes = tiles.map(({ tileIndex }) => tileIndex);
  const charges = chargeTiles(tileIndexes, (tile, i) => {
    const ct = tiles[i];
    return {
      unitCost: ct?.unitCost ?? 0,
      prior: ct ? computeImmutableOldUnitCost(ct, road, terrain, config) : 0,
      isPriorRemoved: false,
      wasHeld:
        isUpgradeInLayer || occupancy.getTopSameLayerSpec(target, tile, config) !== undefined,
    };
  });
  const laidTiles = listTilesLaidByOthers({ ...road, ...target }, occupancy, config);
  occupancy.addSegment(road);
  return summarize(sumFullCost(tiles), charges, laidTiles);
}

/** 单条 `roadsUpsert` 核验结果。 */
export type VerifyRoadUpsertResult =
  | {
      readonly accepted: true;
      readonly road: SyncRoadSegment;
      readonly costFloor: number;
      /** 上报长度比格数多出来的部分付的钱，已经算在 `costFloor` 里。 */
      readonly extraCost: number;
      readonly charges: readonly TileCharge[];
    }
  | { readonly accepted: false };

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
  /** 这条地面高速要架桥跨过的铁轨。 */
  crossedRails?: CrossedLines | undefined;
  config: BalanceConfig;
}): VerifyRoadUpsertResult {
  const { road, prev, cityLevel, terrain, occupancy, removedCredits, config } = params;
  if (!isRoadUpsertLevelAllowed(road, prev, cityLevel)) {
    return { accepted: false };
  }
  const nextLen = getEffectiveSegmentLength(road);
  const verifiedRoad: SyncRoadSegment = { ...road, length: nextLen };
  const extraCost = computeExtraLengthDeltaCost(road, prev, nextLen, config);
  const deltaParams = { road, prev, occupancy, removedCredits, config };
  const accept = (charges: readonly TileCharge[]): VerifyRoadUpsertResult => {
    occupancy?.addSegment(verifiedRoad);
    const costFloor = sumCharges(charges) + extraCost;
    return { accepted: true, road: verifiedRoad, costFloor, extraCost, charges };
  };
  if (prev) occupancy?.removeSegment(prev);
  if (!terrain || !occupancy) return accept(chargeFlatTiles(deltaParams));
  const laidTiles = params.crossedRails ? collectLaidTiles(deltaParams) : new Set<number>();
  const overpassTiles = findPaidOverpassTiles(road.tiles, params.crossedRails, (tile) =>
    laidTiles.has(tile),
  );
  const classified = classifyRoadPath(
    {
      tiles: road.tiles,
      grade: road.grade,
      elevated: road.elevated,
      terrain,
      existingRoads: withOverpassTiles(occupancy.lookup, overpassTiles),
    },
    config,
  );
  if (!classified.valid) {
    if (prev) occupancy.addSegment(prev);
    return { accepted: false };
  }
  return accept(chargeTerrainTiles({ ...deltaParams, classifiedTiles: classified.tiles, terrain }));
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
