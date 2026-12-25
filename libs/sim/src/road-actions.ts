/**
 * 道路建造、换等级、清森林与路口切换执行器；拆除、撤销和取消由同名入口一并导出。
 *
 * 严格纯函数变更 `CitySimState`，不直接读取系统时钟，所有时间戳由调用方传入；
 * 同步产出可直接写入离线同步队列的 `SimSyncDelta`。
 */

import type { SyncFacilityObject } from '@city-link/protocol';
import {
  applyClearance,
  beginPaidAction,
  checkActionFunds,
  clearForestListInState,
  recordBuildConstruction,
  recordConstruction,
  recordTrackConstruction,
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
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { mulDivCeil } from './fixed-math';
import { sumCharges, sumFullCost } from './line-billing';
import {
  computeRoadBaseDurationSec,
  encodeRoadLevelCode,
  isRoadGradeUnlocked,
  isSegmentCollinearWithPlanAtTile,
  summarizeSegmentTileOverlap,
} from './road-geometry';
import { rebuildRoadGridAndGraph } from './road-graph';
import { previewRoundaboutSite } from './road-intersections';
import type { ClearForestPreview, PlannedRoadTile, RoadPlanPreview } from './road-planner';
import { extractUncoveredTileRuns, partitionPlannedRoadSubRuns } from './road-sub-runs';
import type { OverlappedTilesByElevation, PlannedSubRun } from './road-sub-runs';
import { isRoundaboutCenter } from './roundabout-footprint';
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
import { recordWorkLedger } from './track-work-state';
import type { TrackCharges } from './track-work-state';

export type {
  ActionFailure,
  BuildingStatusSnapshot,
  CancelConstructionResult,
  CancelConstructionSuccess,
  CommitActionResult,
  CommitActionSuccess,
  FacilityStatusSnapshot,
  IntersectionOverrideSnapshot,
  KeptTileCharge,
  KeptTileLayer,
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
export {
  cancelConstruction,
  computeRefundableCost,
  prorateCancelRefund,
  undoLastAction,
} from './undo-cancel';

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

/** 这一格要给旧路换等级。 */
function isGradeChanged({ action }: PlannedRoadTile): boolean {
  return action === 'upgrade' || action === 'downgrade';
}

function collectMatchedUpgradeContext(preview: RoadPlanPreview): MatchedUpgradeContext {
  const isHighway = preview.grade === 'highway';
  const matchedGroundTiles = new Set<number>();
  const gradeChangedGroundTiles = new Set<number>();
  const matchedTilesBySegId = new Map<number, Set<number>>();
  const gradeChangedTilesBySegId = new Map<number, Set<number>>();
  for (const tile of preview.tiles) {
    if (tile.existingSegmentId === undefined) continue;
    const isChanged = isGradeChanged(tile);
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

/** 一截里每一格要付的造价。 */
function chargePlannedTiles(
  { grade, elevated }: RoadPlanPreview,
  tiles: readonly PlannedRoadTile[],
): TrackCharges {
  return {
    level: encodeRoadLevelCode(grade, elevated),
    charges: tiles.map(({ tileIndex, tileCost, isLayerHeld }) => ({
      tile: tileIndex,
      amount: tileCost,
      wasHeld: isLayerHeld,
    })),
  };
}

/** 登记一条路换等级的工程并记账；`forestCost` 是沿线还要付的清林费。 */
function recordUpgradeConstruction(
  ctx: RoadCommitContext,
  road: Pick<RoadSegmentView, 'id' | 'grade' | 'elevated'>,
  track: TrackCharges,
  { forestCost, durationSec }: { readonly forestCost: number; readonly durationSec: number },
): void {
  const constructionId = recordConstruction(ctx, {
    objectId: road.id,
    kind: 'upgrade',
    fromLevel: encodeRoadLevelCode(road.grade, road.elevated),
    toLevel: track.level,
    paid: sumCharges(track.charges) + forestCost,
    durationSec,
  });
  recordWorkLedger(ctx.state, constructionId, track);
}

function commitRoadSegmentForPlan(ctx: RoadCommitContext): void {
  const { state, preview, vacateSec, config } = ctx;
  const matchedId = findFullMatchedExistingRoadId(state, preview);
  const prev = matchedId === undefined ? undefined : getRoadSegment(state, matchedId);
  if (!prev) {
    commitSplitRoadSubPlans(ctx);
    return;
  }
  const forestCount = collectSubRunClearedForestTiles(
    preview.tiles,
    ctx.attributedForestTiles,
  ).length;
  const workSec =
    preview.roadDurationSec + forestCount * config.time.constructionSec.clearForestPerTile;
  ctx.roadSnapshots.push({ id: prev.id, existed: true, previous: prev });
  setRoadSegmentStatus(state, prev.id, 'upgrading');
  recordUpgradeConstruction(ctx, prev, chargePlannedTiles(preview, preview.tiles), {
    forestCost: forestCount * config.money.clearForestPerTile,
    durationSec:
      preview.expropriatedBuildingIds.length > 0 ? Math.max(workSec, vacateSec) : workSec,
  });
  ctx.syncDelta.roadsUpsert.push(toSyncRoad(prev));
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
      return planned !== undefined && isGradeChanged(planned);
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

type RoadPieceSpec = Pick<RoadSegmentView, 'grade' | 'elevated' | 'tiles' | 'status'>;

/** 写入一段新编号的路，登记撤销快照与同步增量。 */
function addRoadPiece(
  ctx: RoadCommitContext,
  { grade, elevated, tiles, status }: RoadPieceSpec,
): number {
  const id = addRoadSegment(ctx.state, { grade, elevated, tiles, status });
  ctx.roadSnapshots.push({ id, existed: false });
  ctx.syncDelta.roadsUpsert.push({
    id,
    grade,
    elevated,
    tiles: [...tiles],
    length: tiles.length,
  });
  return id;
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
    const keptRuns = extractUncoveredTileRuns(seg.tiles, segChangedTiles, preview.pathTiles);
    for (const tiles of keptRuns) addRoadPiece(ctx, { ...seg, tiles });
  }
  return { ground: overlappedGroundTiles, elevated: overlappedElevatedTiles };
}

/** 这一截压着要征收的楼时，工期不短于搬空时间。 */
function withVacateTime(
  { state, preview, vacateSec }: RoadCommitContext,
  tiles: readonly number[],
  workSec: number,
): number {
  const expropriatedIds = new Set(preview.expropriatedBuildingIds);
  const isVacating = tiles.some((tile) => expropriatedIds.has(state.buildingGrid[tile] ?? 0));
  return isVacating ? Math.max(workSec, vacateSec) : workSec;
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

/** 写入规划里要施工的一截路。 */
function createPlannedRoadSegment(ctx: RoadCommitContext, piece: RoadPieceSpec): number {
  const id = addRoadPiece(ctx, piece);
  ctx.createdRoadIds.push(id);
  return id;
}

/** 一截的基准工期；重复经过的格子只算一次。 */
function computeRunBaseSec(
  { preview, config }: RoadCommitContext,
  tiles: readonly number[],
): number {
  const { grade, elevated } = preview;
  return computeRoadBaseDurationSec(grade, elevated, new Set(tiles).size, config);
}

/** 每一格换等级的差价；经过几次的格子只有第一次经过时带着造价。 */
function mapRegradeCosts({ tiles }: RoadPlanPreview): ReadonlyMap<number, number> {
  const costByTile = new Map<number, number>();
  for (const tile of tiles) {
    if (!isGradeChanged(tile)) continue;
    const { tileIndex, tileCost } = tile;
    costByTile.set(tileIndex, Math.max(costByTile.get(tileIndex) ?? 0, tileCost));
  }
  return costByTile;
}

/** 一截改建的工期：按差价占全造价的比例折算；由别的截付钱的格子照样要施工，也算在差价里。 */
function computeUpgradeRunSec(
  ctx: RoadCommitContext,
  tiles: readonly PlannedRoadTile[],
  regradeCosts: ReadonlyMap<number, number>,
): number {
  const tileIndices = new Set(tiles.map(({ tileIndex }) => tileIndex));
  const baseSec = computeRunBaseSec(ctx, [...tileIndices]);
  const fullCost = sumFullCost(tiles);
  const deltaCost = [...tileIndices].reduce((sum, tile) => sum + (regradeCosts.get(tile) ?? 0), 0);
  if (deltaCost <= 0 || fullCost <= 0) return baseSec;
  return Math.max(1, mulDivCeil(baseSec, deltaCost, fullCost));
}

function commitUpgradeSubRun(
  ctx: RoadCommitContext,
  { fromGrade: grade, fromElevated: elevated, tiles }: Extract<PlannedSubRun, { kind: 'upgrade' }>,
  regradeCosts: ReadonlyMap<number, number>,
): void {
  const tileIndices = tiles.map((t) => t.tileIndex);
  const id = createPlannedRoadSegment(ctx, {
    grade,
    elevated,
    tiles: tileIndices,
    status: 'upgrading',
  });
  recordUpgradeConstruction(ctx, { id, grade, elevated }, chargePlannedTiles(ctx.preview, tiles), {
    forestCost: 0,
    durationSec: withVacateTime(ctx, tileIndices, computeUpgradeRunSec(ctx, tiles, regradeCosts)),
  });
}

function commitBuildSubRun(
  ctx: RoadCommitContext,
  { tiles }: Extract<PlannedSubRun, { kind: 'build' }>,
): void {
  const { preview, config } = ctx;
  const { grade, elevated } = preview;
  const tileIndices = tiles.map((t) => t.tileIndex);
  const track = chargePlannedTiles(preview, tiles);
  const clearedForestTiles = collectSubRunClearedForestTiles(tiles, ctx.attributedForestTiles);
  const workSec =
    computeRunBaseSec(ctx, tileIndices) +
    clearedForestTiles.length * config.time.constructionSec.clearForestPerTile;
  const objectId = createPlannedRoadSegment(ctx, {
    grade,
    elevated,
    tiles: tileIndices,
    status: 'constructing',
  });
  const durationSec = withVacateTime(ctx, tileIndices, workSec);
  recordTrackConstruction(
    ctx,
    { objectId, toLevel: track.level, clearedForestTiles, durationSec },
    track,
  );
}

function commitSplitRoadSubPlans(ctx: RoadCommitContext): void {
  const { state, preview } = ctx;
  const overlappedTiles = splitAndTrimGradeChangedSegments(ctx);
  const { runs, cornerTiles } = partitionPlannedRoadSubRuns(state, preview, overlappedTiles);
  for (const { tileIndex, existingGrade, existingElevated = false } of cornerTiles) {
    if (existingGrade === undefined) continue;
    addRoadPiece(ctx, {
      grade: existingGrade,
      elevated: existingElevated,
      tiles: [tileIndex],
      status: 'active',
    });
  }
  const regradeCosts = mapRegradeCosts(preview);
  for (const sub of runs) {
    if (sub.kind === 'upgrade') commitUpgradeSubRun(ctx, sub, regradeCosts);
    else commitBuildSubRun(ctx, sub);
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

/** 记下这一格原来的路口类型，撤销时恢复。 */
function snapshotOverride(state: CitySimState, tileIndex: number): IntersectionOverrideSnapshot {
  const previousKind = getIntersectionOverride(state, tileIndex);
  return { tileIndex, ...(previousKind !== undefined ? { previousKind } : {}) };
}

/** 按预览写入每个路口的类型：环岛记在中心格上，红绿灯不用记录。 */
function applyPlannedIntersectionKinds(
  state: CitySimState,
  intersections: RoadPlanPreview['intersections'],
): IntersectionOverrideSnapshot[] {
  const snapshots: IntersectionOverrideSnapshot[] = [];
  for (const { kind, tileIndex, mergedTiles } of intersections) {
    if (kind === 'roundabout') {
      if (isRoundaboutCenter(state, tileIndex)) continue;
      snapshots.push(snapshotOverride(state, tileIndex));
      setIntersectionOverride(state, tileIndex, kind);
      continue;
    }
    for (const tile of mergedTiles) {
      if (getIntersectionOverride(state, tile) === undefined) continue;
      snapshots.push(snapshotOverride(state, tile));
      clearIntersectionOverride(state, tile);
    }
  }
  return snapshots;
}

/**
 * 执行道路规划预览：扣款、落盘路段/匝道/立交/清森林/征收楼/路口类型并生成 10 秒撤销记录。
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
  const intersectionSnapshots = applyPlannedIntersectionKinds(state, preview.intersections);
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

/** 占地放得下环岛，也没有要先搬走的楼。 */
function canBecomeRoundabout(
  state: CitySimState,
  terrain: SimTerrainView,
  tileIndex: number,
): boolean {
  const site = previewRoundaboutSite(state, terrain, tileIndex);
  return site?.valid === true && site.buildingIds.length === 0;
}

/**
 * E8 建成后路口红绿灯/环岛切换：收费四车道单格造价（¥100），即时生效并标脏路网图；
 * 占地放不下或还有楼时不能换成环岛。
 */
export function toggleIntersectionKind(
  state: CitySimState,
  terrain: SimTerrainView,
  tileIndex: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ToggleIntersectionResult {
  if (state.roadGraphDirty) {
    rebuildRoadGridAndGraph(state, config);
  }
  const inter = getIntersectionAtTile(state, tileIndex);
  if (!inter) return { ok: false, errorCode: 'INTERSECTION_NOT_FOUND' };

  const isRoundabout = isRoundaboutCenter(state, inter.tileIndex);
  if (!isRoundabout && !canBecomeRoundabout(state, terrain, inter.tileIndex)) {
    return { ok: false, errorCode: 'INVALID_PLAN' };
  }
  const cost = config.money.transportInfra.fourLaneRoad.buildCost;
  const err = checkActionFunds(state, cost);
  if (err) return err;

  state.money -= cost;
  const nextKind = isRoundabout ? 'signal' : 'roundabout';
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
