/**
 * 道路建造、换等级、清森林与路口切换执行器；拆除、撤销和取消由同名入口一并导出。
 *
 * 严格纯函数变更 `CitySimState`，不直接读取系统时钟，所有时间戳由调用方传入；
 * 同步产出可直接写入离线同步队列的 `SimSyncDelta`。
 */

import type { RoadGrade, SyncFacilityObject } from '@city-link/protocol';
import {
  applyClearance,
  beginPaidAction,
  checkActionFunds,
  clearForestListInState,
  recordBuildConstruction,
  recordConstruction,
} from './action-helpers';
import type { ActionContext } from './action-helpers';
import { createEmptySyncDelta, createEmptyUndoRecord, toSyncRoad } from './action-types';
import type {
  ActionFailure,
  CommitActionResult,
  FacilityStatusSnapshot,
  IntersectionOverrideSnapshot,
  RoadUndoSnapshot,
  ToggleIntersectionResult,
} from './action-types';
import type { IntersectionKind } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { mulDivCeil } from './fixed-math';
import {
  computeRoadBaseDurationSec,
  encodeRoadLevelCode,
  isRoadGradeUnlocked,
  isSegmentCollinearWithPlanAtTile,
  summarizeSegmentTileOverlap,
} from './road-geometry';
import { rebuildRoadGridAndGraph } from './road-graph';
import type { ClearForestPreview, PlannedRoadTile, RoadPlanPreview } from './road-planner';
import {
  addRoadSegment,
  allocateObjectId,
  clearIntersectionOverride,
  getIntersectionAtTile,
  getIntersectionOverride,
  getRoadSegment,
  getRoadSegmentTiles,
  markRoadDerivedDirty,
  removeRoadSegment,
  ROAD_GRADE_CODE,
  setIntersectionOverride,
  setRoadSegmentStatus,
  upsertFacility,
} from './sim-state';
import type { CitySimState, RoadSegmentView } from './sim-state';
import { hasForestAt, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

export type {
  ActionFailure,
  BuildingStatusSnapshot,
  CancelConstructionResult,
  CancelConstructionSuccess,
  CommitActionResult,
  CommitActionSuccess,
  FacilityStatusSnapshot,
  IntersectionOverrideSnapshot,
  RailUndoSnapshot,
  RoadUndoSnapshot,
  SimSyncDelta,
  ToggleIntersectionResult,
  ToggleIntersectionSuccess,
  UndoRecord,
  UndoResult,
  UndoSuccess,
} from './action-types';
export { commitDemolish } from './demolish-actions';
export { cancelConstruction, undoLastAction } from './undo-cancel';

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
  return checkActionFunds(state, preview.totalCost);
}

interface RoadCommitContext extends ActionContext {
  readonly terrain: SimTerrainView;
  readonly preview: RoadPlanPreview;
  readonly vacateSec: number;
  readonly attributedForestTiles: Set<number>;
  readonly roadSnapshots: RoadUndoSnapshot[];
  readonly facilitySnapshots: FacilityStatusSnapshot[];
  readonly createdRoadIds: number[];
  readonly createdFacilityIds: number[];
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
  const { state, preview, vacateSec } = ctx;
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
    const rawRoadSec = preview.roadDurationSec + roadForestSec;
    ctx.roadSnapshots.push({ id: matchedId, existed: true, previous: prev });
    setRoadSegmentStatus(state, matchedId, 'upgrading');
    recordConstruction(ctx, {
      objectId: matchedId,
      kind: 'upgrade',
      fromLevel: encodeRoadLevelCode(prev.grade, prev.elevated),
      toLevel,
      paid: preview.roadCost + roadForestCost,
      durationSec:
        preview.expropriatedBuildingIds.length > 0 ? Math.max(rawRoadSec, vacateSec) : rawRoadSec,
    });
    ctx.syncDelta.roadsUpsert.push(toSyncRoad(prev));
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

/** 新建规划路段并登记撤销快照与同步增量。 */
function createPlannedRoadSegment(
  ctx: RoadCommitContext,
  segment: Pick<RoadSegmentView, 'grade' | 'elevated' | 'tiles' | 'status'>,
): number {
  const { grade, elevated, tiles } = segment;
  const id = addRoadSegment(ctx.state, segment);
  ctx.roadSnapshots.push({ id, existed: false });
  ctx.createdRoadIds.push(id);
  ctx.syncDelta.roadsUpsert.push({
    id,
    grade,
    elevated,
    tiles: [...tiles],
    length: tiles.length,
  });
  return id;
}

function commitUpgradeSubRun(
  ctx: RoadCommitContext,
  sub: Extract<PlannedSubRun, { kind: 'upgrade' }>,
  toLevel: number,
  expropriatedSet: ReadonlySet<number>,
): void {
  const { state, preview, vacateSec, config } = ctx;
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
  const roadId = createPlannedRoadSegment(ctx, {
    grade: sub.fromGrade,
    elevated: sub.fromElevated,
    tiles: tileIndices,
    status: 'upgrading',
  });
  recordConstruction(ctx, {
    objectId: roadId,
    kind: 'upgrade',
    fromLevel: encodeRoadLevelCode(sub.fromGrade, sub.fromElevated),
    toLevel,
    paid: deltaCost,
    durationSec: hasExpropriatedBuildingOnTiles(state, tileIndices, expropriatedSet)
      ? Math.max(rawSec, vacateSec)
      : rawSec,
  });
}

function commitBuildSubRun(
  ctx: RoadCommitContext,
  sub: Extract<PlannedSubRun, { kind: 'build' }>,
  toLevel: number,
  expropriatedSet: ReadonlySet<number>,
): void {
  const { state, preview, vacateSec, config } = ctx;
  const tileIndices = sub.tiles.map((t) => t.tileIndex);
  const clearedForestTiles = collectSubRunClearedForestTiles(sub.tiles, ctx.attributedForestTiles);
  const rawSec =
    computeRoadBaseDurationSec(preview.grade, preview.elevated, tileIndices.length, config) +
    clearedForestTiles.length * config.time.constructionSec.clearForestPerTile;
  const roadId = createPlannedRoadSegment(ctx, {
    grade: preview.grade,
    elevated: preview.elevated,
    tiles: tileIndices,
    status: 'constructing',
  });
  recordBuildConstruction(ctx, {
    objectId: roadId,
    toLevel,
    buildCost: sub.tiles.reduce((sum, tile) => sum + tile.tileCost, 0),
    clearedForestTiles,
    durationSec: hasExpropriatedBuildingOnTiles(state, tileIndices, expropriatedSet)
      ? Math.max(rawSec, vacateSec)
      : rawSec,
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
  readonly rect: Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>;
  readonly buildCost: number;
  readonly durationSec: number;
  readonly hasExpropriate: boolean;
}

function collectPlannedFacilitySpecs(preview: RoadPlanPreview): PlannedFacilitySpec[] {
  const items: PlannedFacilitySpec[] = [];
  const append = (
    subtype: PlannedFacilitySpec['subtype'],
    planned: RoadPlanPreview['ramps'][number] | RoadPlanPreview['interchanges'][number],
  ): void => {
    if (planned.status !== 'valid') return;
    const { anchorX, anchorY, width, depth, buildCost, durationSec } = planned;
    items.push({
      subtype,
      rect: { anchorX, anchorY, width, depth },
      buildCost,
      durationSec,
      hasExpropriate: planned.expropriatedBuildingIds.length > 0,
    });
  };
  for (const ramp of preview.ramps) append('ramp', ramp);
  for (const interchange of preview.interchanges) append('interchange', interchange);
  return items;
}

function collectFacilityAttributedForestTiles(
  ctx: RoadCommitContext,
  rect: PlannedFacilitySpec['rect'],
): number[] {
  const { state, terrain, attributedForestTiles } = ctx;
  const cleared: number[] = [];
  for (let dy = 0; dy < rect.depth; dy++) {
    const y = rect.anchorY + dy;
    for (let dx = 0; dx < rect.width; dx++) {
      const tile = tileIndexOf(rect.anchorX + dx, y, terrain.size);
      if (attributedForestTiles.has(tile)) continue;
      if (!hasForestAt(terrain, state.clearedForestBits, tile)) continue;
      attributedForestTiles.add(tile);
      cleared.push(tile);
    }
  }
  return cleared;
}

function commitSinglePlannedFacility(ctx: RoadCommitContext, item: PlannedFacilitySpec): void {
  const clearedForestTiles = collectFacilityAttributedForestTiles(ctx, item.rect);
  const facId = allocateObjectId(ctx.state);
  const durationSec = item.hasExpropriate
    ? Math.max(item.durationSec, ctx.vacateSec)
    : item.durationSec;
  const fac: SyncFacilityObject = {
    id: facId,
    kind: 'transport_facility',
    subtype: item.subtype,
    level: 1,
    ...item.rect,
    status: 'constructing',
    startedAt: ctx.nowMs,
    finishAt: ctx.nowMs + durationSec * 1_000,
  };
  upsertFacility(ctx.state, fac);
  ctx.facilitySnapshots.push({ id: facId, existed: false });
  ctx.createdFacilityIds.push(facId);
  ctx.syncDelta.objectsUpsert.push(fac);
  recordBuildConstruction(ctx, {
    objectId: facId,
    toLevel: 1,
    buildCost: item.buildCost,
    clearedForestTiles,
    durationSec,
  });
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

  const { batchId, ...action } = beginPaidAction(state, preview.totalCost, nowMs, config);
  const ctx: RoadCommitContext = {
    ...action,
    terrain,
    preview,
    vacateSec: config.time.constructionSec.expropriateOrDisconnectVacate,
    attributedForestTiles: new Set<number>(),
    roadSnapshots: [],
    facilitySnapshots: [],
    createdRoadIds: [],
    createdFacilityIds: [],
  };
  commitRoadSegmentForPlan(ctx);
  for (const item of collectPlannedFacilitySpecs(preview)) commitSinglePlannedFacility(ctx, item);
  const clearance = applyClearance(ctx, terrain, preview);
  const intersectionSnapshots = applyPlannedIntersectionOverrides(state, preview.intersections);
  markRoadDerivedDirty(state);

  return {
    ok: true,
    batchId,
    createdConstructionIds: ctx.createdConstructionIds,
    createdRoadIds: ctx.createdRoadIds,
    createdFacilityIds: ctx.createdFacilityIds,
    undoRecord: {
      ...createEmptyUndoRecord(
        batchId,
        'road_plan',
        { startedAt: nowMs, undoUntil: ctx.undoUntil, paid: preview.totalCost },
        ctx.createdConstructionIds,
      ),
      roadSnapshots: ctx.roadSnapshots,
      facilitySnapshots: ctx.facilitySnapshots,
      ...clearance,
      intersectionSnapshots,
    },
    syncDelta: ctx.syncDelta,
  };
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
  if (!preview.valid || preview.forestTiles.length === 0) {
    return { ok: false, errorCode: 'INVALID_PLAN' };
  }
  const err = checkActionFunds(state, preview.totalCost);
  if (err) return err;

  const { batchId, ...ctx } = beginPaidAction(state, preview.totalCost, nowMs, config);
  const cleared = clearForestListInState(state, terrain, preview.forestTiles);
  const constructionId = recordConstruction(ctx, {
    objectId: batchId,
    kind: 'build',
    fromLevel: 0,
    toLevel: 0,
    paid: preview.totalCost,
    durationSec: preview.durationSec,
  });
  state.clearForestConstructionTiles.set(constructionId, cleared);
  ctx.syncDelta.clearedForestTiles = cleared.length;

  return {
    ok: true,
    batchId,
    createdConstructionIds: ctx.createdConstructionIds,
    createdRoadIds: [],
    createdFacilityIds: [],
    undoRecord: {
      ...createEmptyUndoRecord(
        batchId,
        'clear_forest',
        { startedAt: nowMs, undoUntil: ctx.undoUntil, paid: preview.totalCost },
        ctx.createdConstructionIds,
      ),
      clearedForestTiles: cleared,
    },
    syncDelta: ctx.syncDelta,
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
  const err = checkActionFunds(state, cost);
  if (err) return err;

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
