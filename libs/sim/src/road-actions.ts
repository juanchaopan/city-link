/**
 * 道路建造、换等级、清森林、10 秒全额撤销、工地按比例取消、拆除与路口切换执行器。
 *
 * 严格纯函数变更 `CitySimState`，不直接读取系统时钟，所有时间戳由调用方传入；
 * 同步产出可直接写入离线同步队列的 `SimSyncDelta`。
 */

import type {
  ObjectStatus,
  RoadGrade,
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRoadSegment,
} from '@city-link/protocol';
import type { IntersectionKind, JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv, mulDivCeil, mulDivFloor } from './fixed-math';
import {
  computeRoadBaseDurationSec,
  decodeRoadLevelCode,
  encodeRoadLevelCode,
  isRoadGradeUnlocked,
  isSegmentCollinearWithPlanAtTile,
  summarizeSegmentTileOverlap,
} from './road-geometry';
import { rebuildRoadGridAndGraph } from './road-graph';
import type {
  ClearForestPreview,
  DemolishPreview,
  PlannedRoadTile,
  RoadPlanErrorCode,
  RoadPlanPreview,
} from './road-planner';
import { collectBuildingJobAssignmentsSnapshot, restoreBuildingUndoSnapshots } from './sim-helpers';
import {
  addRoadSegment,
  allocateObjectId,
  clearIntersectionOverride,
  getIntersectionAtTile,
  getIntersectionOverride,
  getRoadSegment,
  getRoadSegmentTiles,
  markBuildingDerivedDirty,
  markFacilityDerivedDirty,
  markRoadDerivedDirty,
  removeConstruction,
  removeFacility,
  removeRoadSegment,
  ROAD_GRADE_CODE,
  setForestCleared,
  setIntersectionOverride,
  setRoadSegmentStatus,
  updateRoadSegment,
  upsertConstruction,
  upsertFacility,
} from './sim-state';
import type { CitySimState, RoadSegmentView } from './sim-state';
import { hasForestAt, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 单次操作产出的同步增量包（字段与 `SyncChanges` 对齐，可直接喂给离线同步队列）。 */
export interface SimSyncDelta {
  readonly moneyDelta: number;
  readonly expenseReported: number;
  readonly roadsUpsert: SyncRoadSegment[];
  readonly roadsRemove: number[];
  readonly objectsUpsert: SyncFacilityObject[];
  readonly objectsRemove: number[];
  readonly buildingsUpsert: SyncBuilding[];
  readonly buildingsRemove: number[];
  readonly constructionsUpsert: SyncConstruction[];
  readonly cancelledConstructionIds: number[];
  readonly clearedForestTiles: number;
  /** 本次撤销/取消实际回滚恢复的森林格数（仅本地未发队列合并使用，不发往服务端）。 */
  readonly rolledBackForestTiles?: number;
}

/** 道路段撤销快照。 */
export interface RoadUndoSnapshot {
  readonly id: number;
  readonly existed: boolean;
  readonly previous?: RoadSegmentView;
}

/** 建筑状态撤销快照。 */
export interface BuildingStatusSnapshot {
  readonly id: number;
  readonly previousStatus: ObjectStatus;
  readonly previousStatusSince: number;
  readonly previousResidentsByEdu?: [number, number, number, number];
  readonly previousJobsByStars?: [number, number, number, number];
  readonly previousJobAssignments?: JobAssignmentRow[];
}

/** 设施状态撤销快照。 */
export interface FacilityStatusSnapshot {
  readonly id: number;
  readonly existed: boolean;
  readonly previousStatus?: ObjectStatus;
}

/** 路口覆写撤销快照。 */
export interface IntersectionOverrideSnapshot {
  readonly tileIndex: number;
  readonly previousKind?: IntersectionKind;
}

/** 可在 10 秒窗口内 100% 恢复的完整撤销记录。 */
export interface UndoRecord {
  readonly batchId: number;
  readonly actionKind: 'road_plan' | 'clear_forest' | 'demolish';
  readonly startedAt: number;
  readonly undoUntil: number;
  readonly paid: number;
  readonly createdConstructionIds: readonly number[];
  readonly roadSnapshots: readonly RoadUndoSnapshot[];
  readonly facilitySnapshots: readonly FacilityStatusSnapshot[];
  readonly buildingSnapshots: readonly BuildingStatusSnapshot[];
  readonly clearedForestTiles: readonly number[];
  readonly intersectionSnapshots: readonly IntersectionOverrideSnapshot[];
}

/** 执行动作失败返回类型。 */
export interface ActionFailure {
  readonly ok: false;
  readonly errorCode:
    | 'INVALID_PLAN'
    | 'LEVEL_LOCKED'
    | 'INSUFFICIENT_FUNDS'
    | 'UNDO_EXPIRED'
    | 'UNDO_NOT_APPLICABLE'
    | 'CONSTRUCTION_NOT_FOUND'
    | 'CANNOT_CANCEL_DEMOLISH'
    | 'CONSTRUCTION_ALREADY_FINISHED'
    | 'INTERSECTION_NOT_FOUND';
  readonly requiredMoney?: number;
  readonly shortfall?: number;
  readonly planErrorCodes?: readonly RoadPlanErrorCode[];
}

/** 提交建造/清森林/拆除成功返回类型。 */
export interface CommitActionSuccess {
  readonly ok: true;
  readonly batchId: number;
  readonly createdConstructionIds: readonly number[];
  readonly createdRoadIds: readonly number[];
  readonly createdFacilityIds: readonly number[];
  readonly undoRecord: UndoRecord;
  readonly syncDelta: SimSyncDelta;
}

export type CommitActionResult = CommitActionSuccess | ActionFailure;

/** 10 秒撤销成功返回类型。 */
export interface UndoSuccess {
  readonly ok: true;
  readonly refunded: number;
  readonly syncDelta: SimSyncDelta;
}

export type UndoResult = UndoSuccess | ActionFailure;

/** 工地取消成功返回类型。 */
export interface CancelConstructionSuccess {
  readonly ok: true;
  readonly constructionId: number;
  readonly objectId: number;
  readonly refunded: number;
  readonly fullRefund: boolean;
  readonly syncDelta: SimSyncDelta;
}

export type CancelConstructionResult = CancelConstructionSuccess | ActionFailure;

/** E8 建成后路口切换成功返回类型。 */
export interface ToggleIntersectionSuccess {
  readonly ok: true;
  readonly tileIndex: number;
  readonly previousKind: IntersectionKind;
  readonly nextKind: IntersectionKind;
  readonly cost: number;
  readonly changedAt: number;
  readonly syncDelta: SimSyncDelta;
}

export type ToggleIntersectionResult = ToggleIntersectionSuccess | ActionFailure;

interface MutableSyncDelta {
  moneyDelta: number;
  expenseReported: number;
  roadsUpsert: SyncRoadSegment[];
  roadsRemove: number[];
  objectsUpsert: SyncFacilityObject[];
  objectsRemove: number[];
  buildingsUpsert: SyncBuilding[];
  buildingsRemove: number[];
  constructionsUpsert: SyncConstruction[];
  cancelledConstructionIds: number[];
  clearedForestTiles: number;
  rolledBackForestTiles?: number;
}

function createEmptySyncDelta(): MutableSyncDelta {
  return {
    moneyDelta: 0,
    expenseReported: 0,
    roadsUpsert: [],
    roadsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    constructionsUpsert: [],
    cancelledConstructionIds: [],
    clearedForestTiles: 0,
  };
}

function toSyncRoad(seg: RoadSegmentView): SyncRoadSegment {
  return {
    id: seg.id,
    grade: seg.grade,
    elevated: seg.elevated,
    tiles: [...seg.tiles],
    length: seg.length,
  };
}

function validateRoadPlanCommit(
  state: CitySimState,
  preview: RoadPlanPreview,
): ActionFailure | undefined {
  if (!isRoadGradeUnlocked(state.level, preview.grade)) {
    return { ok: false, errorCode: 'LEVEL_LOCKED' };
  }
  if (!preview.valid || preview.pathTiles.length === 0) {
    return { ok: false, errorCode: 'INVALID_PLAN', planErrorCodes: preview.errorCodes };
  }
  if (preview.totalCost > 0 && state.money < preview.totalCost) {
    return {
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: preview.totalCost,
      shortfall: preview.totalCost - state.money,
    };
  }
  return undefined;
}

interface RoadCommitContext {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly preview: RoadPlanPreview;
  readonly nowMs: number;
  readonly undoUntil: number;
  readonly vacateSec: number;
  readonly config: BalanceConfig;
  readonly attributedForestTiles: Set<number>;
  readonly roadSnapshots: RoadUndoSnapshot[];
  readonly createdConstructionIds: number[];
  readonly createdRoadIds: number[];
  readonly syncDelta: MutableSyncDelta;
}

interface MatchedUpgradeContext {
  readonly isHighway: boolean;
  readonly matchedGroundTiles: ReadonlySet<number>;
  readonly gradeChangedGroundTiles: ReadonlySet<number>;
  readonly matchedTilesBySegId: ReadonlyMap<number, ReadonlySet<number>>;
  readonly gradeChangedTilesBySegId: ReadonlyMap<number, ReadonlySet<number>>;
}

interface OverlappedTilesByElevation {
  readonly ground: ReadonlySet<number>;
  readonly elevated: ReadonlySet<number>;
}

function addTileToSegMap(map: Map<number, Set<number>>, segId: number, tileIndex: number): void {
  let set = map.get(segId);
  if (!set) {
    set = new Set<number>();
    map.set(segId, set);
  }
  set.add(tileIndex);
}

function recordHighwayMatchedTile(
  tile: PlannedRoadTile,
  isChanged: boolean,
  matchedTilesBySegId: Map<number, Set<number>>,
  gradeChangedTilesBySegId: Map<number, Set<number>>,
): void {
  if (tile.existingSegmentId === undefined) return;
  const segIds = tile.existingMatchedSegmentIds ?? [tile.existingSegmentId];
  for (const segId of segIds) {
    addTileToSegMap(matchedTilesBySegId, segId, tile.tileIndex);
    if (isChanged) addTileToSegMap(gradeChangedTilesBySegId, segId, tile.tileIndex);
  }
}

function collectMatchedUpgradeContext(preview: RoadPlanPreview): MatchedUpgradeContext {
  const isHighway = preview.grade === 'highway';
  const matchedGroundTiles = new Set<number>();
  const gradeChangedGroundTiles = new Set<number>();
  const matchedTilesBySegId = new Map<number, Set<number>>();
  const gradeChangedTilesBySegId = new Map<number, Set<number>>();
  for (const tile of preview.tiles) {
    if (tile.existingSegmentId === undefined) continue;
    const isChanged = tile.action === 'upgrade' || tile.action === 'downgrade';
    if (isHighway) {
      recordHighwayMatchedTile(tile, isChanged, matchedTilesBySegId, gradeChangedTilesBySegId);
      continue;
    }
    matchedGroundTiles.add(tile.tileIndex);
    if (isChanged) gradeChangedGroundTiles.add(tile.tileIndex);
  }
  return {
    isHighway,
    matchedGroundTiles,
    gradeChangedGroundTiles,
    matchedTilesBySegId,
    gradeChangedTilesBySegId,
  };
}

function findSingleMatchedSegmentId(tiles: readonly PlannedRoadTile[]): number | undefined {
  let onlyId: number | undefined;
  for (const t of tiles) {
    if (t.existingSegmentId === undefined) continue;
    if (onlyId !== undefined && onlyId !== t.existingSegmentId) return undefined;
    onlyId = t.existingSegmentId;
  }
  return onlyId;
}

function findFullMatchedExistingRoadId(
  state: CitySimState,
  preview: RoadPlanPreview,
): number | undefined {
  if (!preview.isUpgradeOnly && !preview.isDowngradeOnly) return undefined;
  const onlyId = findSingleMatchedSegmentId(preview.tiles);
  if (onlyId === undefined) return undefined;
  const seg = getRoadSegment(state, onlyId);
  if (!seg) return undefined;
  const planSet = new Set(preview.pathTiles);
  if (!seg.tiles.every((tile) => planSet.has(tile))) return undefined;
  const upgradeCtx = collectMatchedUpgradeContext(preview);
  const affected = collectSegmentsToSplit(state, preview, upgradeCtx);
  return affected.length === 1 && affected[0]?.id === onlyId ? onlyId : undefined;
}

function commitRoadSegmentForPlan(ctx: RoadCommitContext): void {
  const { state, preview, nowMs, undoUntil, vacateSec, syncDelta } = ctx;
  const toLevel = encodeRoadLevelCode(preview.grade, preview.elevated);
  const matchedId = findFullMatchedExistingRoadId(state, preview);

  if (matchedId !== undefined) {
    const prev = getRoadSegment(state, matchedId);
    if (!prev) return;
    const roadForestTiles = collectSubRunClearedForestTiles(
      preview.tiles,
      ctx.attributedForestTiles,
    );
    const roadForestCost = roadForestTiles.length * ctx.config.money.clearForestPerTile;
    const roadForestSec =
      roadForestTiles.length * ctx.config.time.constructionSec.clearForestPerTile;
    const roadPaid = preview.roadCost + roadForestCost;
    const rawRoadSec = preview.roadDurationSec + roadForestSec;
    const finalSec =
      preview.expropriatedBuildingIds.length > 0 ? Math.max(rawRoadSec, vacateSec) : rawRoadSec;
    ctx.roadSnapshots.push({ id: matchedId, existed: true, previous: prev });
    setRoadSegmentStatus(state, matchedId, 'upgrading');
    const cId = allocateObjectId(state);
    const construction: SyncConstruction = {
      id: cId,
      objectId: matchedId,
      kind: 'upgrade',
      fromLevel: encodeRoadLevelCode(prev.grade, prev.elevated),
      toLevel,
      paid: roadPaid,
      startedAt: nowMs,
      finishAt: nowMs + finalSec * 1_000,
      undoUntil,
    };
    upsertConstruction(state, construction);
    ctx.createdConstructionIds.push(cId);
    syncDelta.constructionsUpsert.push(construction);
    syncDelta.roadsUpsert.push(toSyncRoad(prev));
    return;
  }

  commitSplitRoadSubPlans(ctx, toLevel);
}

type PlannedSubRun =
  | {
      readonly kind: 'upgrade';
      readonly fromGrade: RoadGrade;
      readonly fromElevated: boolean;
      readonly tiles: PlannedRoadTile[];
    }
  | {
      readonly kind: 'build';
      readonly tiles: PlannedRoadTile[];
    };

function extractUncoveredTileRuns(
  tiles: readonly number[],
  coveredSet: ReadonlySet<number>,
): number[][] {
  const runs: number[][] = [];
  let current: number[] = [];
  for (const tile of tiles) {
    if (coveredSet.has(tile)) {
      if (current.length > 0) {
        runs.push(current);
        current = [];
      }
    } else {
      current.push(tile);
    }
  }
  if (current.length > 0) {
    runs.push(current);
  }
  return runs;
}

function shouldSplitOverlappedNormalSegment(
  segTiles: Uint16Array,
  preview: RoadPlanPreview,
  upgradeCtx: MatchedUpgradeContext,
): boolean {
  const { sharedCount, firstShared, hasChange } = summarizeSegmentTileOverlap(
    segTiles,
    (tile) => upgradeCtx.matchedGroundTiles.has(tile),
    upgradeCtx.gradeChangedGroundTiles,
  );
  if (sharedCount === 0) return false;
  if (sharedCount >= 2 || segTiles.length === 1) return true;
  if (!hasChange) return false;
  return (
    preview.pathTiles.length === 1 ||
    isSegmentCollinearWithPlanAtTile(segTiles, preview.pathTiles, firstShared, (idx) => {
      const planned = preview.tiles[idx];
      return (
        planned !== undefined && (planned.action === 'upgrade' || planned.action === 'downgrade')
      );
    })
  );
}

function resolveRoadSegmentsByIds(state: CitySimState, ids: readonly number[]): RoadSegmentView[] {
  const result: RoadSegmentView[] = [];
  for (const id of ids) {
    const seg = getRoadSegment(state, id);
    if (seg) result.push(seg);
  }
  return result;
}

function collectHighwaySegmentsToSplit(
  state: CitySimState,
  upgradeCtx: MatchedUpgradeContext,
): RoadSegmentView[] {
  const ids: number[] = [];
  for (const [segId, matchedTiles] of upgradeCtx.matchedTilesBySegId) {
    const seg = getRoadSegment(state, segId);
    if (!seg) continue;
    const changed = upgradeCtx.gradeChangedTilesBySegId.get(segId);
    if (
      (changed !== undefined && changed.size > 0) ||
      matchedTiles.size >= 2 ||
      seg.tiles.length === 1
    ) {
      ids.push(segId);
    }
  }
  ids.sort((a, b) => a - b);
  return resolveRoadSegmentsByIds(state, ids);
}

function collectSegmentsToSplit(
  state: CitySimState,
  preview: RoadPlanPreview,
  upgradeCtx: MatchedUpgradeContext,
): RoadSegmentView[] {
  if (upgradeCtx.isHighway) {
    return collectHighwaySegmentsToSplit(state, upgradeCtx);
  }
  if (upgradeCtx.matchedGroundTiles.size === 0) {
    return [];
  }
  const ids: number[] = [];
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    if ((roads.grade[slot] ?? 0) === ROAD_GRADE_CODE.HIGHWAY) continue;
    if (shouldSplitOverlappedNormalSegment(getRoadSegmentTiles(state, slot), preview, upgradeCtx)) {
      ids.push(roads.id[slot] ?? 0);
    }
  }
  ids.sort((a, b) => a - b);
  return resolveRoadSegmentsByIds(state, ids);
}

function collectSegmentOverlapTiles(
  seg: RoadSegmentView,
  upgradeCtx: MatchedUpgradeContext,
  overlappedOut: Set<number>,
): Set<number> {
  const matchedTiles = upgradeCtx.isHighway
    ? upgradeCtx.matchedTilesBySegId.get(seg.id)
    : upgradeCtx.matchedGroundTiles;
  const gradeChangedTiles = upgradeCtx.isHighway
    ? upgradeCtx.gradeChangedTilesBySegId.get(seg.id)
    : upgradeCtx.gradeChangedGroundTiles;
  const segChangedTiles = new Set<number>();
  if (!matchedTiles) return segChangedTiles;
  for (const tile of seg.tiles) {
    if (!matchedTiles.has(tile)) continue;
    overlappedOut.add(tile);
    if (gradeChangedTiles?.has(tile)) segChangedTiles.add(tile);
  }
  return segChangedTiles;
}

function splitAndTrimGradeChangedSegments(ctx: RoadCommitContext): OverlappedTilesByElevation {
  const { state, preview, syncDelta } = ctx;
  const upgradeCtx = collectMatchedUpgradeContext(preview);
  const affected = collectSegmentsToSplit(state, preview, upgradeCtx);
  const overlappedGroundTiles = new Set<number>();
  const overlappedElevatedTiles = new Set<number>();

  for (const seg of affected) {
    const overlappedOut = seg.elevated ? overlappedElevatedTiles : overlappedGroundTiles;
    const segChangedTiles = collectSegmentOverlapTiles(seg, upgradeCtx, overlappedOut);
    if (segChangedTiles.size === 0) continue;
    ctx.roadSnapshots.push({ id: seg.id, existed: true, previous: seg });
    removeRoadSegment(state, seg.id);
    syncDelta.roadsRemove.push(seg.id);
    for (const subTiles of extractUncoveredTileRuns(seg.tiles, segChangedTiles)) {
      const trimmedId = addRoadSegment(state, {
        grade: seg.grade,
        elevated: seg.elevated,
        tiles: subTiles,
        status: seg.status,
      });
      ctx.roadSnapshots.push({ id: trimmedId, existed: false });
      syncDelta.roadsUpsert.push({
        id: trimmedId,
        grade: seg.grade,
        elevated: seg.elevated,
        tiles: [...subTiles],
        length: subTiles.length,
      });
    }
  }
  return { ground: overlappedGroundTiles, elevated: overlappedElevatedTiles };
}

function appendUpgradeTileToSubRuns(
  runs: PlannedSubRun[],
  tile: PlannedRoadTile,
  preview: RoadPlanPreview,
): void {
  const fromGrade = tile.existingGrade ?? preview.grade;
  const fromElevated = tile.existingElevated ?? preview.elevated;
  const last = runs[runs.length - 1];
  if (
    last?.kind === 'upgrade' &&
    last.fromGrade === fromGrade &&
    last.fromElevated === fromElevated
  ) {
    last.tiles.push(tile);
    return;
  }
  runs.push({ kind: 'upgrade', fromGrade, fromElevated, tiles: [tile] });
}

function isPlannedTileOverlapped(
  tile: PlannedRoadTile,
  overlappedTiles: OverlappedTilesByElevation,
): boolean {
  if (tile.existingElevated === undefined) return false;
  return tile.existingElevated
    ? overlappedTiles.elevated.has(tile.tileIndex)
    : overlappedTiles.ground.has(tile.tileIndex);
}

function appendTileToSubRuns(
  runs: PlannedSubRun[],
  tile: PlannedRoadTile,
  overlappedTiles: OverlappedTilesByElevation,
  preview: RoadPlanPreview,
): void {
  const isOverlapped = isPlannedTileOverlapped(tile, overlappedTiles);
  if (isOverlapped && tile.action === 'unchanged') return;
  if (isOverlapped && (tile.action === 'upgrade' || tile.action === 'downgrade')) {
    appendUpgradeTileToSubRuns(runs, tile, preview);
    return;
  }
  const last = runs[runs.length - 1];
  if (last?.kind === 'build') {
    last.tiles.push(tile);
  } else {
    runs.push({ kind: 'build', tiles: [tile] });
  }
}

function partitionPlannedRoadSubRuns(
  preview: RoadPlanPreview,
  overlappedTiles: OverlappedTilesByElevation,
): PlannedSubRun[] {
  const runs: PlannedSubRun[] = [];
  for (const tile of preview.tiles) {
    appendTileToSubRuns(runs, tile, overlappedTiles, preview);
  }
  return runs.filter(
    (run) => run.kind === 'upgrade' || run.tiles.some((tile) => tile.action !== 'unchanged'),
  );
}

function hasExpropriatedBuildingOnTiles(
  state: CitySimState,
  tiles: readonly number[],
  expropriatedSet: ReadonlySet<number>,
): boolean {
  if (expropriatedSet.size === 0) return false;
  for (const tile of tiles) {
    const bId = state.buildingGrid[tile] ?? 0;
    if (bId > 0 && expropriatedSet.has(bId)) return true;
  }
  return false;
}

function collectSubRunClearedForestTiles(
  tiles: readonly PlannedRoadTile[],
  attributedForestTiles: Set<number>,
): number[] {
  const cleared: number[] = [];
  for (const tile of tiles) {
    if (!tile.needsForestClear || attributedForestTiles.has(tile.tileIndex)) continue;
    attributedForestTiles.add(tile.tileIndex);
    cleared.push(tile.tileIndex);
  }
  return cleared;
}

function commitUpgradeSubRun(
  ctx: RoadCommitContext,
  sub: Extract<PlannedSubRun, { kind: 'upgrade' }>,
  toLevel: number,
  expropriatedSet: ReadonlySet<number>,
): void {
  const { state, preview, nowMs, undoUntil, vacateSec, config, syncDelta } = ctx;
  const tileIndices = sub.tiles.map((t) => t.tileIndex);
  let deltaCost = 0;
  let fullCost = 0;
  for (const t of sub.tiles) {
    deltaCost += t.tileCost;
    fullCost += t.unitCost;
  }
  const baseSec = computeRoadBaseDurationSec(
    preview.grade,
    preview.elevated,
    tileIndices.length,
    config,
  );
  const rawSec =
    deltaCost > 0 && fullCost > 0 ? Math.max(1, mulDivCeil(baseSec, deltaCost, fullCost)) : baseSec;
  const finalSec = hasExpropriatedBuildingOnTiles(state, tileIndices, expropriatedSet)
    ? Math.max(rawSec, vacateSec)
    : rawSec;

  const roadId = addRoadSegment(state, {
    grade: sub.fromGrade,
    elevated: sub.fromElevated,
    tiles: tileIndices,
    status: 'upgrading',
  });
  ctx.roadSnapshots.push({ id: roadId, existed: false });
  ctx.createdRoadIds.push(roadId);

  const cId = allocateObjectId(state);
  const construction: SyncConstruction = {
    id: cId,
    objectId: roadId,
    kind: 'upgrade',
    fromLevel: encodeRoadLevelCode(sub.fromGrade, sub.fromElevated),
    toLevel,
    paid: deltaCost,
    startedAt: nowMs,
    finishAt: nowMs + finalSec * 1_000,
    undoUntil,
  };
  upsertConstruction(state, construction);
  ctx.createdConstructionIds.push(cId);
  syncDelta.constructionsUpsert.push(construction);
  syncDelta.roadsUpsert.push({
    id: roadId,
    grade: sub.fromGrade,
    elevated: sub.fromElevated,
    tiles: [...tileIndices],
    length: tileIndices.length,
  });
}

function computeBuildSubRunFinance(
  sub: Extract<PlannedSubRun, { kind: 'build' }>,
  preview: RoadPlanPreview,
  attributedForestTiles: Set<number>,
  config: BalanceConfig,
): {
  tileIndices: number[];
  clearedForestTiles: number[];
  roadOnlyCostFloor: number;
  paid: number;
  rawSec: number;
} {
  const tileIndices = sub.tiles.map((t) => t.tileIndex);
  const clearedForestTiles = collectSubRunClearedForestTiles(sub.tiles, attributedForestTiles);
  let subRoadPaid = 0;
  for (const t of sub.tiles) {
    subRoadPaid += t.tileCost;
  }
  const forestCost = clearedForestTiles.length * config.money.clearForestPerTile;
  const forestSec = clearedForestTiles.length * config.time.constructionSec.clearForestPerTile;
  const baseSec = computeRoadBaseDurationSec(
    preview.grade,
    preview.elevated,
    tileIndices.length,
    config,
  );
  return {
    tileIndices,
    clearedForestTiles,
    roadOnlyCostFloor: subRoadPaid,
    paid: subRoadPaid + forestCost,
    rawSec: baseSec + forestSec,
  };
}

function commitBuildSubRun(
  ctx: RoadCommitContext,
  sub: Extract<PlannedSubRun, { kind: 'build' }>,
  toLevel: number,
  expropriatedSet: ReadonlySet<number>,
): void {
  const { state, preview, nowMs, undoUntil, vacateSec, config, syncDelta } = ctx;
  const stats = computeBuildSubRunFinance(sub, preview, ctx.attributedForestTiles, config);
  const finalSec = hasExpropriatedBuildingOnTiles(state, stats.tileIndices, expropriatedSet)
    ? Math.max(stats.rawSec, vacateSec)
    : stats.rawSec;

  const roadId = addRoadSegment(state, {
    grade: preview.grade,
    elevated: preview.elevated,
    tiles: stats.tileIndices,
    status: 'constructing',
  });
  ctx.roadSnapshots.push({ id: roadId, existed: false });
  ctx.createdRoadIds.push(roadId);

  const cId = allocateObjectId(state);
  const construction: SyncConstruction = {
    id: cId,
    objectId: roadId,
    kind: 'build',
    fromLevel: 0,
    toLevel,
    paid: stats.paid,
    startedAt: nowMs,
    finishAt: nowMs + finalSec * 1_000,
    undoUntil,
  };
  upsertConstruction(state, construction);
  if (stats.clearedForestTiles.length > 0) {
    state.roadConstructionForestMeta.set(cId, {
      clearedTiles: stats.clearedForestTiles,
      roadOnlyCostFloor: stats.roadOnlyCostFloor,
    });
  }
  ctx.createdConstructionIds.push(cId);
  syncDelta.constructionsUpsert.push(construction);
  syncDelta.roadsUpsert.push({
    id: roadId,
    grade: preview.grade,
    elevated: preview.elevated,
    tiles: [...stats.tileIndices],
    length: stats.tileIndices.length,
  });
}

function commitSplitRoadSubPlans(ctx: RoadCommitContext, toLevel: number): void {
  const overlappedTiles = splitAndTrimGradeChangedSegments(ctx);
  const subRuns = partitionPlannedRoadSubRuns(ctx.preview, overlappedTiles);
  const expropriatedSet = new Set<number>(ctx.preview.expropriatedBuildingIds);
  for (const sub of subRuns) {
    if (sub.kind === 'upgrade') {
      commitUpgradeSubRun(ctx, sub, toLevel, expropriatedSet);
    } else {
      commitBuildSubRun(ctx, sub, toLevel, expropriatedSet);
    }
  }
}

interface PlannedFacilitySpec {
  readonly subtype: 'ramp' | 'interchange';
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly buildCost: number;
  readonly durationSec: number;
  readonly hasExpropriate: boolean;
}

function collectPlannedFacilitySpecs(preview: RoadPlanPreview): PlannedFacilitySpec[] {
  const items: PlannedFacilitySpec[] = [];
  for (const r of preview.ramps) {
    if (r.status === 'valid') {
      items.push({
        subtype: 'ramp',
        anchorX: r.anchorX,
        anchorY: r.anchorY,
        width: r.width,
        depth: r.depth,
        buildCost: r.buildCost,
        durationSec: r.durationSec,
        hasExpropriate: r.expropriatedBuildingIds.length > 0,
      });
    }
  }
  for (const ic of preview.interchanges) {
    if (ic.status === 'valid') {
      items.push({
        subtype: 'interchange',
        anchorX: ic.anchorX,
        anchorY: ic.anchorY,
        width: ic.width,
        depth: ic.depth,
        buildCost: ic.buildCost,
        durationSec: ic.durationSec,
        hasExpropriate: ic.expropriatedBuildingIds.length > 0,
      });
    }
  }
  return items;
}

function collectFacilityAttributedForestTiles(
  state: CitySimState,
  terrain: SimTerrainView,
  item: Pick<PlannedFacilitySpec, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
  attributedForestTiles: Set<number>,
): number[] {
  const cleared: number[] = [];
  for (let dy = 0; dy < item.depth; dy++) {
    const y = item.anchorY + dy;
    for (let dx = 0; dx < item.width; dx++) {
      const tile = tileIndexOf(item.anchorX + dx, y, terrain.size);
      if (attributedForestTiles.has(tile)) continue;
      if (!hasForestAt(terrain, state.clearedForestBits, tile)) continue;
      attributedForestTiles.add(tile);
      cleared.push(tile);
    }
  }
  return cleared;
}

interface FacilityCommitContext {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly nowMs: number;
  readonly undoUntil: number;
  readonly vacateSec: number;
  readonly config: BalanceConfig;
  readonly attributedForestTiles: Set<number>;
  readonly facilitySnapshots: FacilityStatusSnapshot[];
  readonly createdConstructionIds: number[];
  readonly createdFacilityIds: number[];
  readonly syncDelta: MutableSyncDelta;
}

function commitSinglePlannedFacility(ctx: FacilityCommitContext, item: PlannedFacilitySpec): void {
  const facForestTiles = collectFacilityAttributedForestTiles(
    ctx.state,
    ctx.terrain,
    item,
    ctx.attributedForestTiles,
  );
  const facId = allocateObjectId(ctx.state);
  const durSec = item.hasExpropriate ? Math.max(item.durationSec, ctx.vacateSec) : item.durationSec;
  const finishAt = ctx.nowMs + durSec * 1_000;
  const fac: SyncFacilityObject = {
    id: facId,
    kind: 'transport_facility',
    subtype: item.subtype,
    level: 1,
    anchorX: item.anchorX,
    anchorY: item.anchorY,
    width: item.width,
    depth: item.depth,
    status: 'constructing',
    startedAt: ctx.nowMs,
    finishAt,
  };
  upsertFacility(ctx.state, fac);
  ctx.facilitySnapshots.push({ id: facId, existed: false });
  ctx.createdFacilityIds.push(facId);
  ctx.syncDelta.objectsUpsert.push(fac);

  const cId = allocateObjectId(ctx.state);
  const construction: SyncConstruction = {
    id: cId,
    objectId: facId,
    kind: 'build',
    fromLevel: 0,
    toLevel: 1,
    paid: item.buildCost + facForestTiles.length * ctx.config.money.clearForestPerTile,
    startedAt: ctx.nowMs,
    finishAt,
    undoUntil: ctx.undoUntil,
  };
  upsertConstruction(ctx.state, construction);
  if (facForestTiles.length > 0) {
    ctx.state.roadConstructionForestMeta.set(cId, {
      clearedTiles: facForestTiles,
      roadOnlyCostFloor: item.buildCost,
    });
  }
  ctx.createdConstructionIds.push(cId);
  ctx.syncDelta.constructionsUpsert.push(construction);
}

function commitPlannedFacilities(
  ctx: FacilityCommitContext & { readonly preview: RoadPlanPreview },
): void {
  for (const item of collectPlannedFacilitySpecs(ctx.preview)) {
    commitSinglePlannedFacility(ctx, item);
  }
}

function clearMergedIntersectionOverrides(
  state: CitySimState,
  tiles: readonly number[],
  snapshots: IntersectionOverrideSnapshot[],
): void {
  for (const tile of tiles) {
    const prev = getIntersectionOverride(state, tile);
    if (prev !== undefined) {
      snapshots.push({ tileIndex: tile, previousKind: prev });
      clearIntersectionOverride(state, tile);
    }
  }
}

function applyPlannedIntersectionOverrides(
  state: CitySimState,
  intersections: RoadPlanPreview['intersections'],
): IntersectionOverrideSnapshot[] {
  const snapshots: IntersectionOverrideSnapshot[] = [];
  for (const inter of intersections) {
    if (inter.kind === inter.defaultKind) {
      clearMergedIntersectionOverrides(state, inter.mergedTiles, snapshots);
      continue;
    }
    const prev = getIntersectionOverride(state, inter.tileIndex);
    snapshots.push({
      tileIndex: inter.tileIndex,
      ...(prev !== undefined ? { previousKind: prev } : {}),
    });
    setIntersectionOverride(state, inter.tileIndex, inter.kind);
  }
  return snapshots;
}

function applyRoadPlanSideEffects(ctx: {
  state: CitySimState;
  terrain: SimTerrainView;
  preview: RoadPlanPreview;
  nowMs: number;
  syncDelta: MutableSyncDelta;
}): {
  clearedForestTiles: number[];
  buildingSnapshots: BuildingStatusSnapshot[];
  intersectionSnapshots: IntersectionOverrideSnapshot[];
} {
  const clearedForestTiles = clearForestListInState(
    ctx.state,
    ctx.terrain,
    ctx.preview.clearedForestTiles,
  );
  ctx.syncDelta.clearedForestTiles = clearedForestTiles.length;

  const buildingSnapshots: BuildingStatusSnapshot[] = [];
  for (const bId of ctx.preview.expropriatedBuildingIds) {
    const b = ctx.state.buildings.get(bId);
    if (!b) continue;
    buildingSnapshots.push({
      id: bId,
      previousStatus: b.status,
      previousStatusSince: b.statusSince,
      previousResidentsByEdu: [...b.residentsByEdu],
      previousJobsByStars: [...b.jobsByStars],
      previousJobAssignments: collectBuildingJobAssignmentsSnapshot(ctx.state, bId),
    });
    b.status = 'vacating';
    b.statusSince = ctx.nowMs;
    markBuildingDerivedDirty(ctx.state, b);
    ctx.syncDelta.buildingsUpsert.push({
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    });
  }

  const intersectionSnapshots = applyPlannedIntersectionOverrides(
    ctx.state,
    ctx.preview.intersections,
  );

  return { clearedForestTiles, buildingSnapshots, intersectionSnapshots };
}

function createEmptyUndoRecord(
  batchId: number,
  actionKind: UndoRecord['actionKind'],
  timing: { startedAt: number; undoUntil: number; paid: number },
  createdConstructionIds: readonly number[],
): UndoRecord {
  return {
    batchId,
    actionKind,
    startedAt: timing.startedAt,
    undoUntil: timing.undoUntil,
    paid: timing.paid,
    createdConstructionIds,
    roadSnapshots: [],
    facilitySnapshots: [],
    buildingSnapshots: [],
    clearedForestTiles: [],
    intersectionSnapshots: [],
  };
}

interface ExecuteRoadPlanInput {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly preview: RoadPlanPreview;
  readonly nowMs: number;
  readonly undoUntil: number;
  readonly vacateSec: number;
  readonly config: BalanceConfig;
  readonly syncDelta: MutableSyncDelta;
}

function executeRoadPlanEntities(ctx: ExecuteRoadPlanInput) {
  const roadSnapshots: RoadUndoSnapshot[] = [];
  const facilitySnapshots: FacilityStatusSnapshot[] = [];
  const createdConstructionIds: number[] = [];
  const createdRoadIds: number[] = [];
  const createdFacilityIds: number[] = [];
  const attributedForestTiles = new Set<number>();

  commitRoadSegmentForPlan({
    ...ctx,
    attributedForestTiles,
    roadSnapshots,
    createdConstructionIds,
    createdRoadIds,
  });
  commitPlannedFacilities({
    ...ctx,
    attributedForestTiles,
    facilitySnapshots,
    createdConstructionIds,
    createdFacilityIds,
  });
  const sideEffects = applyRoadPlanSideEffects(ctx);
  markRoadDerivedDirty(ctx.state);
  return {
    roadSnapshots,
    facilitySnapshots,
    createdConstructionIds,
    createdRoadIds,
    createdFacilityIds,
    sideEffects,
  };
}

/**
 * 执行道路规划预览：扣款、落盘路段/匝道/立交/清森林/征收楼/路口覆写并生成 10 秒撤销记录。
 */
export function commitRoadPlan(
  state: CitySimState,
  terrain: SimTerrainView,
  preview: RoadPlanPreview,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitActionResult {
  const err = validateRoadPlanCommit(state, preview);
  if (err) return err;

  state.money -= preview.totalCost;
  const batchId = allocateObjectId(state);
  const undoUntil = nowMs + config.time.operation.undoWindowSec * 1_000;
  const vacateSec = config.time.constructionSec.expropriateOrDisconnectVacate;
  const syncDelta = createEmptySyncDelta();
  syncDelta.moneyDelta = -preview.totalCost;
  syncDelta.expenseReported = preview.totalCost;

  const exec = executeRoadPlanEntities({
    state,
    terrain,
    preview,
    nowMs,
    undoUntil,
    vacateSec,
    config,
    syncDelta,
  });

  return {
    ok: true,
    batchId,
    createdConstructionIds: exec.createdConstructionIds,
    createdRoadIds: exec.createdRoadIds,
    createdFacilityIds: exec.createdFacilityIds,
    undoRecord: {
      ...createEmptyUndoRecord(
        batchId,
        'road_plan',
        { startedAt: nowMs, undoUntil, paid: preview.totalCost },
        exec.createdConstructionIds,
      ),
      roadSnapshots: exec.roadSnapshots,
      facilitySnapshots: exec.facilitySnapshots,
      buildingSnapshots: exec.sideEffects.buildingSnapshots,
      clearedForestTiles: exec.sideEffects.clearedForestTiles,
      intersectionSnapshots: exec.sideEffects.intersectionSnapshots,
    },
    syncDelta,
  };
}

function validateClearForestCommit(
  state: CitySimState,
  preview: ClearForestPreview,
): ActionFailure | undefined {
  if (!preview.valid || preview.forestTiles.length === 0) {
    return { ok: false, errorCode: 'INVALID_PLAN' };
  }
  if (preview.totalCost > 0 && state.money < preview.totalCost) {
    return {
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: preview.totalCost,
      shortfall: preview.totalCost - state.money,
    };
  }
  return undefined;
}

function clearForestListInState(
  state: CitySimState,
  terrain: SimTerrainView,
  tiles: readonly number[],
): number[] {
  const cleared: number[] = [];
  for (const tile of tiles) {
    if (
      hasForestAt(terrain, state.clearedForestBits, tile) &&
      setForestCleared(state, tile, true)
    ) {
      cleared.push(tile);
    }
  }
  return cleared;
}

/**
 * 执行独立清森林刷子预览：扣款、更新已清森林位图并生成 10 秒可撤销工程记录。
 */
export function commitClearForest(
  state: CitySimState,
  terrain: SimTerrainView,
  preview: ClearForestPreview,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitActionResult {
  const err = validateClearForestCommit(state, preview);
  if (err) return err;

  state.money -= preview.totalCost;
  const batchId = allocateObjectId(state);
  const undoUntil = nowMs + config.time.operation.undoWindowSec * 1_000;
  const cleared = clearForestListInState(state, terrain, preview.forestTiles);
  const cId = allocateObjectId(state);
  const construction: SyncConstruction = {
    id: cId,
    objectId: batchId,
    kind: 'build',
    fromLevel: 0,
    toLevel: 0,
    paid: preview.totalCost,
    startedAt: nowMs,
    finishAt: nowMs + preview.durationSec * 1_000,
    undoUntil,
  };
  upsertConstruction(state, construction);
  state.clearForestConstructionTiles.set(cId, cleared);

  const syncDelta = createEmptySyncDelta();
  syncDelta.moneyDelta = -preview.totalCost;
  syncDelta.expenseReported = preview.totalCost;
  syncDelta.clearedForestTiles = cleared.length;
  syncDelta.constructionsUpsert.push(construction);

  return {
    ok: true,
    batchId,
    createdConstructionIds: [cId],
    createdRoadIds: [],
    createdFacilityIds: [],
    undoRecord: {
      ...createEmptyUndoRecord(
        batchId,
        'clear_forest',
        { startedAt: nowMs, undoUntil, paid: preview.totalCost },
        [cId],
      ),
      clearedForestTiles: cleared,
    },
    syncDelta,
  };
}

function makeDemolishConstruction(
  state: CitySimState,
  objectId: number,
  nowMs: number,
  undoUntil: number,
): SyncConstruction {
  const cId = allocateObjectId(state);
  const c: SyncConstruction = {
    id: cId,
    objectId,
    kind: 'demolish',
    fromLevel: 1,
    toLevel: 0,
    paid: 0,
    startedAt: nowMs,
    finishAt: nowMs,
    undoUntil,
  };
  upsertConstruction(state, c);
  return c;
}

function markTargetsDemolishing(
  state: CitySimState,
  preview: DemolishPreview,
  timing: { nowMs: number; undoUntil: number },
  syncDelta: MutableSyncDelta,
): {
  createdConstructionIds: number[];
  roadSnapshots: RoadUndoSnapshot[];
  facilitySnapshots: FacilityStatusSnapshot[];
  buildingSnapshots: BuildingStatusSnapshot[];
} {
  const createdConstructionIds: number[] = [];
  const roadSnapshots: RoadUndoSnapshot[] = [];
  const facilitySnapshots: FacilityStatusSnapshot[] = [];
  const buildingSnapshots: BuildingStatusSnapshot[] = [];

  for (const roadId of preview.roadSegmentIds) {
    const prev = getRoadSegment(state, roadId);
    if (!prev) continue;
    roadSnapshots.push({ id: roadId, existed: true, previous: prev });
    setRoadSegmentStatus(state, roadId, 'demolishing');
    const c = makeDemolishConstruction(state, roadId, timing.nowMs, timing.undoUntil);
    createdConstructionIds.push(c.id);
    syncDelta.constructionsUpsert.push(c);
  }
  for (const facId of preview.facilityIds) {
    const fac = state.facilities.get(facId);
    if (!fac) continue;
    facilitySnapshots.push({ id: facId, existed: true, previousStatus: fac.status });
    fac.status = 'demolishing';
    markFacilityDerivedDirty(state);
    const c = makeDemolishConstruction(state, facId, timing.nowMs, timing.undoUntil);
    createdConstructionIds.push(c.id);
    syncDelta.constructionsUpsert.push(c);
    syncDelta.objectsUpsert.push({ ...fac });
  }
  for (const bId of preview.buildingIds) {
    const b = state.buildings.get(bId);
    if (!b) continue;
    buildingSnapshots.push({
      id: bId,
      previousStatus: b.status,
      previousStatusSince: b.statusSince,
      previousResidentsByEdu: [...b.residentsByEdu],
      previousJobsByStars: [...b.jobsByStars],
      previousJobAssignments: collectBuildingJobAssignmentsSnapshot(state, bId),
    });
    b.status = 'demolishing';
    b.statusSince = timing.nowMs;
    markBuildingDerivedDirty(state, b);
    const c = makeDemolishConstruction(state, bId, timing.nowMs, timing.undoUntil);
    createdConstructionIds.push(c.id);
    syncDelta.constructionsUpsert.push(c);
    syncDelta.buildingsUpsert.push({
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    });
  }
  return { createdConstructionIds, roadSnapshots, facilitySnapshots, buildingSnapshots };
}

/**
 * 执行拆除（免费且负资金可用）：选中对象进入 `demolishing` 态，10 秒内保持生效并支持一键撤销。
 */
export function commitDemolish(
  state: CitySimState,
  preview: DemolishPreview,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitActionResult {
  if (!preview.valid) {
    return { ok: false, errorCode: 'INVALID_PLAN' };
  }
  const batchId = allocateObjectId(state);
  const undoUntil = nowMs + config.time.operation.undoWindowSec * 1_000;
  const syncDelta = createEmptySyncDelta();
  const marked = markTargetsDemolishing(state, preview, { nowMs, undoUntil }, syncDelta);

  return {
    ok: true,
    batchId,
    createdConstructionIds: marked.createdConstructionIds,
    createdRoadIds: [],
    createdFacilityIds: [],
    undoRecord: {
      ...createEmptyUndoRecord(
        batchId,
        'demolish',
        { startedAt: nowMs, undoUntil, paid: 0 },
        marked.createdConstructionIds,
      ),
      roadSnapshots: marked.roadSnapshots,
      facilitySnapshots: marked.facilitySnapshots,
      buildingSnapshots: marked.buildingSnapshots,
    },
    syncDelta,
  };
}

function restoreRoadSnapshots(
  state: CitySimState,
  snapshots: readonly RoadUndoSnapshot[],
  syncDelta: MutableSyncDelta,
): void {
  for (const snap of snapshots) {
    if (!snap.existed) {
      if (removeRoadSegment(state, snap.id)) syncDelta.roadsRemove.push(snap.id);
      continue;
    }
    if (!snap.previous) continue;
    const updated = updateRoadSegment(state, snap.id, {
      grade: snap.previous.grade,
      elevated: snap.previous.elevated,
      status: snap.previous.status,
      tiles: snap.previous.tiles,
      length: snap.previous.length,
    });
    if (!updated) {
      addRoadSegment(state, {
        id: snap.previous.id,
        grade: snap.previous.grade,
        elevated: snap.previous.elevated,
        tiles: snap.previous.tiles,
        length: snap.previous.length,
        status: snap.previous.status,
      });
    }
    syncDelta.roadsUpsert.push(toSyncRoad(snap.previous));
  }
}

function restoreFacilityAndBuildingSnapshots(
  state: CitySimState,
  undoRecord: UndoRecord,
  syncDelta: MutableSyncDelta,
): void {
  for (const snap of undoRecord.facilitySnapshots) {
    if (!snap.existed) {
      if (removeFacility(state, snap.id)) syncDelta.objectsRemove.push(snap.id);
      continue;
    }
    const fac = state.facilities.get(snap.id);
    if (fac && snap.previousStatus) {
      fac.status = snap.previousStatus;
      markFacilityDerivedDirty(state);
      syncDelta.objectsUpsert.push({ ...fac });
    }
  }
  syncDelta.buildingsUpsert.push(
    ...restoreBuildingUndoSnapshots(state, undoRecord.buildingSnapshots),
  );
}

/**
 * 10 秒全额撤销：`nowMs <= undoRecord.undoUntil` 通过并原样恢复状态，`nowMs > undoUntil` 拒绝。
 */
export function undoLastAction(
  state: CitySimState,
  undoRecord: UndoRecord,
  nowMs: number,
): UndoResult {
  if (nowMs > undoRecord.undoUntil) {
    return { ok: false, errorCode: 'UNDO_EXPIRED' };
  }
  if (
    undoRecord.createdConstructionIds.length > 0 &&
    !undoRecord.createdConstructionIds.every((id) => state.constructions.has(id))
  ) {
    return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  }

  const syncDelta = createEmptySyncDelta();
  state.money += undoRecord.paid;
  syncDelta.moneyDelta = undoRecord.paid;

  for (const cId of undoRecord.createdConstructionIds) {
    if (removeConstruction(state, cId)) {
      syncDelta.cancelledConstructionIds.push(cId);
    }
  }
  restoreRoadSnapshots(state, undoRecord.roadSnapshots, syncDelta);
  restoreFacilityAndBuildingSnapshots(state, undoRecord, syncDelta);
  let rolledBackForestTiles = 0;
  for (const tile of undoRecord.clearedForestTiles) {
    if (setForestCleared(state, tile, false)) {
      rolledBackForestTiles += 1;
    }
  }
  syncDelta.rolledBackForestTiles = rolledBackForestTiles;
  for (const snap of undoRecord.intersectionSnapshots) {
    if (snap.previousKind !== undefined) {
      setIntersectionOverride(state, snap.tileIndex, snap.previousKind);
    } else {
      clearIntersectionOverride(state, snap.tileIndex);
    }
  }
  markRoadDerivedDirty(state);
  return { ok: true, refunded: undoRecord.paid, syncDelta };
}

function collectOccupiedRoadOrFacilityTiles(
  state: CitySimState,
  candidateSet: ReadonlySet<number>,
): Set<number> {
  const occupied = new Set<number>();
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    const segTiles = getRoadSegmentTiles(state, slot);
    for (const tile of segTiles) {
      if (candidateSet.has(tile)) occupied.add(tile);
    }
  }
  for (const tile of candidateSet) {
    if ((state.facilityGrid[tile] ?? 0) > 0) occupied.add(tile);
  }
  return occupied;
}

function restoreUnoccupiedForestTiles(
  state: CitySimState,
  candidateTiles: readonly number[],
  maxRollback: number,
): number {
  if (candidateTiles.length === 0 || maxRollback <= 0) return 0;
  const occupied = collectOccupiedRoadOrFacilityTiles(state, new Set(candidateTiles));
  let rolled = 0;
  for (const tile of candidateTiles) {
    if (occupied.has(tile)) continue;
    if (setForestCleared(state, tile, false)) {
      rolled += 1;
      if (rolled >= maxRollback) break;
    }
  }
  return rolled;
}

function rollbackIndependentClearForestTiles(
  state: CitySimState,
  constructionId: number,
  refunded: number,
  config: BalanceConfig,
): number {
  const tiles = state.clearForestConstructionTiles.get(constructionId);
  const perTile = config.money.clearForestPerTile;
  if (!tiles || tiles.length === 0 || perTile <= 0 || refunded <= 0) {
    return 0;
  }
  const maxRollback = Math.min(tiles.length, ceilDiv(refunded, perTile));
  return restoreUnoccupiedForestTiles(state, tiles, maxRollback);
}

function rollbackRoadClearedForestTiles(
  state: CitySimState,
  constructionId: number,
  refunded: number,
  config: BalanceConfig,
): number {
  const meta = state.roadConstructionForestMeta.get(constructionId);
  const perTile = config.money.clearForestPerTile;
  if (
    !meta ||
    meta.clearedTiles.length === 0 ||
    perTile <= 0 ||
    refunded <= meta.roadOnlyCostFloor
  ) {
    return 0;
  }
  const maxRollback = Math.min(
    meta.clearedTiles.length,
    ceilDiv(refunded - meta.roadOnlyCostFloor, perTile),
  );
  return restoreUnoccupiedForestTiles(state, meta.clearedTiles, maxRollback);
}

function applyBuildCancelCleanup(
  state: CitySimState,
  c: SyncConstruction,
  refunded: number,
  syncDelta: MutableSyncDelta,
  config: BalanceConfig,
): number {
  if (c.fromLevel === 0 && c.toLevel === 0) {
    return rollbackIndependentClearForestTiles(state, c.id, refunded, config);
  }
  if (removeRoadSegment(state, c.objectId)) {
    syncDelta.roadsRemove.push(c.objectId);
    return rollbackRoadClearedForestTiles(state, c.id, refunded, config);
  }
  if (removeFacility(state, c.objectId)) {
    syncDelta.objectsRemove.push(c.objectId);
    return rollbackRoadClearedForestTiles(state, c.id, refunded, config);
  }
  return 0;
}

function restoreCancelledUpgradeTarget(
  state: CitySimState,
  c: SyncConstruction,
  syncDelta: MutableSyncDelta,
): void {
  const fac = state.facilities.get(c.objectId);
  if (fac) {
    const pending = state.pendingFacilityUpgrades.get(c.id);
    const restoredFac: SyncFacilityObject = pending
      ? {
          ...fac,
          subtype: pending.fromSubtype,
          level: pending.fromLevel,
          anchorX: pending.fromAnchorX,
          anchorY: pending.fromAnchorY,
          width: pending.fromWidth,
          depth: pending.fromDepth,
          status: 'active',
        }
      : { ...fac, status: 'active' };
    upsertFacility(state, restoredFac);
    syncDelta.objectsUpsert.push(restoredFac);
    return;
  }
  const decoded = decodeRoadLevelCode(c.fromLevel);
  if (decoded) {
    updateRoadSegment(state, c.objectId, {
      grade: decoded.grade,
      elevated: decoded.elevated,
      status: 'active',
    });
  } else {
    setRoadSegmentStatus(state, c.objectId, 'active');
  }
  const restored = getRoadSegment(state, c.objectId);
  if (restored) syncDelta.roadsUpsert.push(toSyncRoad(restored));
}

/**
 * 取消在建或换等级中的工程：10 秒内全额退，超过 10 秒按剩余工期比例向下取整退还。
 */
export function cancelConstruction(
  state: CitySimState,
  constructionId: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CancelConstructionResult {
  const c = state.constructions.get(constructionId);
  if (!c) return { ok: false, errorCode: 'CONSTRUCTION_NOT_FOUND' };
  if (c.kind === 'demolish') return { ok: false, errorCode: 'CANNOT_CANCEL_DEMOLISH' };
  if (nowMs > c.undoUntil && nowMs >= c.finishAt) {
    return { ok: false, errorCode: 'CONSTRUCTION_ALREADY_FINISHED' };
  }

  const fullRefund = nowMs <= c.undoUntil;
  const totalMs = Math.max(1, c.finishAt - c.startedAt);
  const remainMs = Math.max(0, c.finishAt - nowMs);
  const refunded = fullRefund ? c.paid : mulDivFloor(c.paid, remainMs, totalMs);

  state.money += refunded;
  const syncDelta = createEmptySyncDelta();
  syncDelta.moneyDelta = refunded;
  syncDelta.cancelledConstructionIds.push(c.id);

  if (c.kind === 'build') {
    syncDelta.rolledBackForestTiles = applyBuildCancelCleanup(
      state,
      c,
      refunded,
      syncDelta,
      config,
    );
  } else {
    syncDelta.rolledBackForestTiles = 0;
    restoreCancelledUpgradeTarget(state, c, syncDelta);
  }
  removeConstruction(state, c.id);

  return {
    ok: true,
    constructionId: c.id,
    objectId: c.objectId,
    refunded,
    fullRefund,
    syncDelta,
  };
}

/**
 * E8 建成后路口红绿灯/环岛切换：收费四车道单格造价（¥100），即时生效并标脏路网图。
 */
export function toggleIntersectionKind(
  state: CitySimState,
  tileIndex: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ToggleIntersectionResult {
  if (state.roadGraphDirty) {
    rebuildRoadGridAndGraph(state, config);
  }
  const inter = getIntersectionAtTile(state, tileIndex);
  if (!inter) return { ok: false, errorCode: 'INTERSECTION_NOT_FOUND' };

  const cost = config.money.transportInfra.fourLaneRoad.buildCost;
  if (state.money < cost) {
    return {
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: cost,
      shortfall: cost - state.money,
    };
  }

  state.money -= cost;
  const nextKind: IntersectionKind = inter.kind === 'signal' ? 'roundabout' : 'signal';
  setIntersectionOverride(state, inter.tileIndex, nextKind);

  const syncDelta = createEmptySyncDelta();
  syncDelta.moneyDelta = -cost;
  syncDelta.expenseReported = cost;

  return {
    ok: true,
    tileIndex: inter.tileIndex,
    previousKind: inter.kind,
    nextKind,
    cost,
    changedAt: nowMs,
    syncDelta,
  };
}
