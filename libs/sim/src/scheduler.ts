/**
 * 固定 4 ms 帧预算的分片模拟调度器（SimScheduler）。
 *
 * 按优先级调度三类任务：
 * 1. realtime（每帧优先）：整理首尾相接的路和铁轨、工程完工、拆除撤销期满生效、搬空楼到期移除、
 *    脏路网重建、消失的路口了结、线路改道和暂停；
 * 2. hourly（跨游戏整点入队）：按步分片，超帧预算留待下一帧续跑；一个小时的步骤后面还可以跟
 *    分片任务，一个任务可以跨很多帧，没做完就挡在下一个小时的步骤前面；
 * 3. daily（按 24 个游戏小时槽位分摊）：在当帧整点队列清空后按剩余预算分片执行。
 *
 * 严禁内部直接读取 Date，帧耗时完全由调用方注入的纯数字时钟回调 `nowMs` 度量。
 */

import type {
  ConstructionKind,
  FacilityKind,
  SyncBuilding,
  SyncConstruction,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { estimateFacilityDemolishImpact } from './facility-actions';
import {
  completeIntersectionWork,
  dropVanishedIntersectionWorks,
  hasPendingIntersectionWork,
} from './intersection-work-state';
import type { CancelledConversion } from './intersection-work-state';
import { tidyLines } from './line-tidy';
import type { LineTidyChange } from './line-tidy';
import {
  collectOperationalNormalRoadTiles,
  decodeRoadLevelCode,
  hasNormalRoadAdjacentToRect,
} from './road-geometry';
import { rebuildRoadGridAndGraph } from './road-graph';
import { refreshWaitingRoundabouts } from './roundabout-footprint';
import { clearConvertedForest } from './roundabout-forest';
import {
  applyVacatingProgress,
  clearVacatingBaseline,
  getNonActiveBuildingsCache,
  getSortedBuildings,
} from './sim-helpers';
import {
  completeRailSegment,
  getRoadSegment,
  markBuildingDerivedDirty,
  markFacilityDerivedDirty,
  markRoadDerivedDirty,
  removeBuilding,
  removeConstruction,
  removeFacility,
  removeRailSegment,
  removeRoadSegment,
  removeTransitLine,
  setRoadSegmentStatus,
  setZoneForestPaid,
  syncZonePatchesFromGrids,
  updateRoadSegment,
  upsertFacility,
} from './sim-state';
import type { CitySimState, PendingZoneDemolition } from './sim-state';
import { isClearForestConstruction } from './sync-construction-cancel';
import { isSameRoadLayer } from './sync-road-verify';
import type { SimTerrainView } from './terrain-view';
import { movePaymentsOffLayer, takeSharedPayments } from './track-work-state';
import { completeTransitLine } from './transit-lifecycle';
import type { TransitLineChange } from './transit-lifecycle';
import { refreshTransitLines } from './transit-refresh';

/** 默认每帧模拟时间预算（毫秒）。 */
export const DEFAULT_FRAME_BUDGET_MS = 4;

/**
 * 分片任务每帧最多用的时间（毫秒）。
 *
 * 一个游戏小时有几千帧，慢慢做也来得及；后面还排着步骤时（例如离线补算）不受这个限制。
 */
const TASK_SLICE_MS = 1;

/** 给分片任务的最后一步留出的时间（毫秒）：剩下的不够做一步时就停，这一帧才不会超过预算。 */
const TASK_STEP_RESERVE_MS = 0.4;

/** 用掉帧预算的几分之一以后，就不在同一帧里从整点步骤换到分片任务，或者反过来。 */
const SWITCH_BUDGET_DIVISOR = 4;

/** 工程完工结构化事件（供 UI 提示及后续 #34 站内信消费）。 */
export interface ConstructionCompletedEvent {
  readonly type: 'construction_completed';
  readonly constructionId: number;
  readonly objectId: number;
  readonly kind: Extract<ConstructionKind, 'build' | 'upgrade'>;
  readonly startedAt: number;
  readonly finishAt: number;
  readonly durationSec: number;
  /** 工期是否严格超过 10 分钟阈值（`config.time.operation.completionMailThresholdSec`）。 */
  readonly exceedsMailThreshold: boolean;
}

/** 拆除过 10 秒撤销窗口后正式移除事件。 */
export interface DemolitionFinalizedEvent {
  readonly type: 'demolition_finalized';
  readonly constructionId: number;
  readonly objectId: number;
  readonly finalizedAt: number;
  readonly facilityKind?: FacilityKind;
  readonly facilitySubtype?: string;
  readonly affectedBuildingCount?: number;
  readonly affectedZoneTileCount?: number;
  readonly affectedPopulation?: number;
}

/** 被征收或断路建筑搬空到期移除事件。 */
export interface VacatingRemovedEvent {
  readonly type: 'vacating_removed';
  readonly objectId: number;
  readonly removedAt: number;
}

/** 自生长新楼或升降星/密度重建楼完工事件。 */
export interface BuildingCompletedEvent {
  readonly type: 'building_completed';
  readonly objectId: number;
  readonly previousStatus: 'constructing' | 'rebuilding';
  readonly completedAt: number;
}

/** 推土机“分区 + 楼”过 10 秒撤销期后清空分区与移除建筑事件。 */
export interface ZoneDemolitionFinalizedEvent {
  readonly type: 'zone_demolition_finalized';
  readonly batchId: number;
  readonly removedBuildingIds: readonly number[];
  readonly clearedZoneTiles: readonly number[];
  readonly finalizedAt: number;
}

/** 路网图重建完成事件。 */
export interface RoadGraphRebuiltEvent {
  readonly type: 'road_graph_rebuilt';
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly componentCount: number;
}

/** 线路完工、改道、暂停或恢复，以及随之开通和拆掉的地铁站。 */
export interface TransitLinesChangedEvent extends TransitLineChange {
  readonly type: 'transit_lines_changed';
}

/** 首尾相接的路和铁轨合成了一条；玩家看到的路面和铁轨不变，只有编号和分段变了。 */
export interface LinesTidiedEvent extends LineTidyChange {
  readonly type: 'lines_tidied';
}

/** 路拆到不足 3 条、路口消失，没完工的换路口工程跟着取消；退的钱已经加进资金。 */
export interface ConversionCancelledEvent extends CancelledConversion {
  readonly type: 'conversion_cancelled';
}

/** 调度器产出的结构化事件联合类型。 */
export type SimSchedulerEvent =
  | ConstructionCompletedEvent
  | DemolitionFinalizedEvent
  | VacatingRemovedEvent
  | BuildingCompletedEvent
  | ZoneDemolitionFinalizedEvent
  | RoadGraphRebuiltEvent
  | TransitLinesChangedEvent
  | LinesTidiedEvent
  | ConversionCancelledEvent;

/** 会让楼从地图上消失的事件；等搬空的环岛只在出现这些事件的那一帧检查。 */
const BUILDING_REMOVAL_EVENTS: ReadonlySet<SimSchedulerEvent['type']> = new Set([
  'demolition_finalized',
  'vacating_removed',
  'zone_demolition_finalized',
]);

/** 分片任务执行上下文。 */
export interface SimTaskContext {
  readonly state: CitySimState;
  readonly simNowMs: number;
  readonly gameHour: number;
  readonly config: BalanceConfig;
  readonly events: SimSchedulerEvent[];
}

/** 实时/整点/全天步骤处理器签名。 */
export type SimStepHandler = (ctx: SimTaskContext) => void;

/**
 * 跨帧分片任务：做到 `hasTime` 返回 false 就停下，返回是否已全部做完；没做完时下一帧接着调用。
 *
 * 每次调用至少要推进一点，进度要能随存档保存或从头重算。
 */
export type SimSlicedTask = (ctx: SimTaskContext, hasTime: () => boolean) => boolean;

/** 构造 SimScheduler 的配置项。 */
export interface SimSchedulerOptions {
  /** 单调毫秒时钟回调（不直接读取 Date）。 */
  readonly nowMs: () => number;
  /** 城市的地形，换成环岛时按它清掉占地里的森林；没有地形的城市当作没有森林。 */
  readonly terrain?: SimTerrainView;
  /** 单帧模拟预算（毫秒，默认 4 ms）。 */
  readonly frameBudgetMs?: number;
  /** 数值配置（默认 BALANCE_CONFIG_V1）。 */
  readonly config?: BalanceConfig;
}

/** 单次 `tick()` 的执行摘要。 */
export interface SimTickResult {
  readonly events: SimSchedulerEvent[];
  readonly realtimeCompleted: boolean;
  /** 本帧做完的整点步骤数，不含分片任务。 */
  readonly hourlyStepsRun: number;
  readonly dailyStepsRun: number;
  /** 整点队列里还没做完的步骤和分片任务数。 */
  readonly pendingHourlySteps: number;
  readonly pendingDailySteps: number;
  readonly budgetExhausted: boolean;
  readonly elapsedMs: number;
}

interface RegisteredStep {
  readonly name: string;
  readonly run: SimStepHandler;
}

interface RegisteredTask {
  readonly name: string;
  readonly runSlice: SimSlicedTask;
}

interface QueuedStep {
  readonly gameHour: number;
  readonly step: RegisteredStep | RegisteredTask;
}

/** 处理到期工程时共用的时刻、配置、地形和累计结果。 */
interface ConstructionPassContext {
  readonly simNowMs: number;
  readonly config: BalanceConfig;
  readonly terrain: SimTerrainView | undefined;
  readonly events: SimSchedulerEvent[];
  readonly completedConstructionIds: Set<number>;
}

function gameHourOf(simTimeSec: number, secPerGameHour: number): number {
  if (simTimeSec <= 0) return 0;
  return Math.trunc(simTimeSec / secPerGameHour);
}

/** 工程对象还在建或在换等级。 */
function isTargetUnderWork(state: CitySimState, objectId: number): boolean {
  if (state.pendingRails.has(objectId)) return true;
  const target =
    getRoadSegment(state, objectId) ??
    state.facilities.get(objectId) ??
    state.buildings.get(objectId) ??
    state.transitLines.get(objectId);
  return target?.status === 'constructing' || target?.status === 'upgrading';
}

function needsCompletionActivation(
  state: CitySimState,
  c: SyncConstruction,
  completedConstructionIds: ReadonlySet<number>,
): boolean {
  if (completedConstructionIds.has(c.id)) return false;
  return (
    isClearForestConstruction(c) ||
    isTargetUnderWork(state, c.objectId) ||
    hasPendingIntersectionWork(state, c.id)
  );
}

function activateCompletedRoadTarget(state: CitySimState, c: SyncConstruction): boolean {
  const road = getRoadSegment(state, c.objectId);
  const nextSpec = c.kind === 'upgrade' ? decodeRoadLevelCode(c.toLevel) : undefined;
  if (!road || !nextSpec) return setRoadSegmentStatus(state, c.objectId, 'active');
  if (!isSameRoadLayer(road, nextSpec)) movePaymentsOffLayer(state, road, road.tiles);
  takeSharedPayments(state, c.id);
  return updateRoadSegment(state, road.id, {
    grade: nextSpec.grade,
    elevated: nextSpec.elevated,
    status: 'active',
  });
}

function activateCompletedTransitLine(
  state: CitySimState,
  c: SyncConstruction,
  { config, events }: ConstructionPassContext,
): boolean {
  const change = completeTransitLine(state, c, config);
  if (!change) return false;
  events.push({ type: 'transit_lines_changed', ...change });
  return true;
}

function activateCompletedFacilityOrBuilding(
  state: CitySimState,
  c: SyncConstruction,
  simNowMs: number,
): boolean {
  const { finishAt } = c;
  const facility = state.facilities.get(c.objectId);
  if (facility) {
    const pending = state.pendingFacilityUpgrades.get(c.id);
    if (pending?.facilityId === facility.id) {
      upsertFacility(state, {
        ...facility,
        subtype: pending.toSubtype,
        level: pending.toLevel,
        anchorX: pending.toAnchorX,
        anchorY: pending.toAnchorY,
        width: pending.toWidth,
        depth: pending.toDepth,
        status: 'active',
        finishAt,
      });
      if (simNowMs > c.undoUntil) {
        state.pendingFacilityUpgrades.delete(c.id);
      }
    } else {
      facility.status = 'active';
      markFacilityDerivedDirty(state);
    }
    if (
      facility.kind === 'transport_facility' &&
      (facility.subtype === 'ramp' || facility.subtype === 'interchange')
    ) {
      markRoadDerivedDirty(state);
    }
    return true;
  }
  const building = state.buildings.get(c.objectId);
  if (building) {
    building.status = 'active';
    building.statusSince = finishAt;
    markBuildingDerivedDirty(state, building);
    return true;
  }
  return false;
}

/** 清林工程完工：森林在开工时就清掉了，修路时选的环岛等着它的，这时建成。 */
function activateCompletedClearing(state: CitySimState, c: SyncConstruction): boolean {
  if (!isClearForestConstruction(c)) return false;
  completeIntersectionWork(state, c.id);
  return true;
}

/** 换路口的工程完工：路口换成新类型，换成环岛的清掉占地里的森林。 */
function activateCompletedConversion(
  state: CitySimState,
  { id }: SyncConstruction,
  { terrain }: ConstructionPassContext,
): boolean {
  if (!completeIntersectionWork(state, id)) return false;
  if (terrain) clearConvertedForest(state, terrain, id);
  return true;
}

function activateCompletedTarget(
  state: CitySimState,
  c: SyncConstruction,
  ctx: ConstructionPassContext,
): boolean {
  if (!needsCompletionActivation(state, c, ctx.completedConstructionIds)) {
    return false;
  }
  ctx.completedConstructionIds.add(c.id);
  return (
    activateCompletedClearing(state, c) ||
    completeRailSegment(state, c.objectId) ||
    activateCompletedTransitLine(state, c, ctx) ||
    activateCompletedRoadTarget(state, c) ||
    activateCompletedFacilityOrBuilding(state, c, ctx.simNowMs) ||
    activateCompletedConversion(state, c, ctx)
  );
}

function removeDemolishedTarget(state: CitySimState, objectId: number): boolean {
  if (removeRoadSegment(state, objectId)) return true;
  if (removeFacility(state, objectId)) return false;
  if (removeBuilding(state, objectId)) return false;
  if (removeTransitLine(state, objectId)) return false;
  removeRailSegment(state, objectId);
  return false;
}

function markDisconnectedBuildingsVacating(state: CitySimState, simNowMs: number): void {
  if (state.buildings.size === 0) return;
  const normalRoadMask = collectOperationalNormalRoadTiles(state);
  for (const b of getSortedBuildings(state)) {
    if (b.status === 'vacating' || b.status === 'demolishing') continue;
    if (!hasNormalRoadAdjacentToRect(b, normalRoadMask)) {
      b.status = 'vacating';
      b.statusSince = simNowMs;
      markBuildingDerivedDirty(state, b);
    }
  }
}

function isConstructionDue(
  state: CitySimState,
  c: SyncConstruction,
  simNowMs: number,
  completedConstructionIds: ReadonlySet<number>,
): boolean {
  if (c.kind === 'demolish') {
    return c.undoUntil < simNowMs;
  }
  if (c.finishAt > simNowMs) return false;
  if (simNowMs > c.undoUntil) return true;
  return needsCompletionActivation(state, c, completedConstructionIds);
}

function processSingleConstruction(
  state: CitySimState,
  c: SyncConstruction,
  ctx: ConstructionPassContext,
): boolean {
  const { simNowMs, config, events, completedConstructionIds } = ctx;
  if (c.kind === 'demolish') {
    if (c.undoUntil < simNowMs) {
      const targetFac = state.facilities.get(c.objectId);
      const impact = targetFac
        ? estimateFacilityDemolishImpact(state, targetFac, config)
        : undefined;
      const removedRoad = removeDemolishedTarget(state, c.objectId);
      removeConstruction(state, c.id);
      events.push({
        type: 'demolition_finalized',
        constructionId: c.id,
        objectId: c.objectId,
        finalizedAt: simNowMs,
        ...(impact
          ? {
              facilityKind: impact.kind,
              facilitySubtype: impact.subtype,
              affectedBuildingCount: impact.affectedBuildingCount,
              affectedZoneTileCount: impact.affectedZoneTileCount,
              affectedPopulation: impact.affectedPopulation,
            }
          : {}),
      });
      return removedRoad;
    }
    return false;
  }
  if (c.finishAt > simNowMs) return false;

  if (activateCompletedTarget(state, c, ctx)) {
    const durationMs = Math.max(0, c.finishAt - c.startedAt);
    const thresholdMs = config.time.operation.completionMailThresholdSec * 1_000;
    events.push({
      type: 'construction_completed',
      constructionId: c.id,
      objectId: c.objectId,
      kind: c.kind,
      startedAt: c.startedAt,
      finishAt: c.finishAt,
      durationSec: Math.trunc(durationMs / 1_000),
      exceedsMailThreshold: durationMs > thresholdMs,
    });
  }
  if (simNowMs > c.undoUntil) {
    removeConstruction(state, c.id);
    // 改线前的走向留到撤销窗口过去，之后不会再回到它
    state.transitLineOriginals.delete(c.objectId);
    completedConstructionIds.delete(c.id);
  }
  return false;
}

function processDueConstructions(state: CitySimState, ctx: ConstructionPassContext): void {
  let due: SyncConstruction[] | undefined;
  for (const c of state.constructions.values()) {
    if (isConstructionDue(state, c, ctx.simNowMs, ctx.completedConstructionIds)) {
      due ??= [];
      due.push(c);
    }
  }
  if (!due) return;
  if (due.length > 1) {
    due.sort((a, b) => a.id - b.id);
  }
  let removedAnyRoad = false;
  for (const c of due) {
    if (processSingleConstruction(state, c, ctx)) {
      removedAnyRoad = true;
    }
  }
  if (removedAnyRoad) {
    markDisconnectedBuildingsVacating(state, ctx.simNowMs);
  }
}

function processDueVacatingObjects(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig,
  events: SimSchedulerEvent[],
): void {
  const { vacating } = getNonActiveBuildingsCache(state);
  if (vacating.length === 0) return;
  const vacateMs = config.time.constructionSec.expropriateOrDisconnectVacate * 1_000;
  let due: SyncBuilding[] | undefined;
  for (const b of vacating) {
    if (b.statusSince + vacateMs <= simNowMs) {
      due ??= [];
      due.push(b);
    }
  }
  if (!due) return;
  for (const b of due) {
    clearVacatingBaseline(state, b.id);
    removeBuilding(state, b.id);
    events.push({
      type: 'vacating_removed',
      objectId: b.id,
      removedAt: simNowMs,
    });
  }
}

function resolveBuildingAutoFinishAt(
  b: SyncBuilding,
  constructionManagedIds: ReadonlySet<number> | null,
  config: BalanceConfig,
): { previousStatus: 'constructing' | 'rebuilding'; finishAt: number } | undefined {
  if (b.status === 'constructing') {
    if (constructionManagedIds?.has(b.id)) return undefined;
    return {
      previousStatus: 'constructing',
      finishAt: b.statusSince + config.time.constructionSec.buildingNewGrowth * 1_000,
    };
  }
  if (b.status === 'rebuilding') {
    const sec = config.time.constructionSec.buildingRebuildByDensity[b.density];
    return {
      previousStatus: 'rebuilding',
      finishAt: b.statusSince + sec * 1_000,
    };
  }
  return undefined;
}

interface DueAutoBuilding {
  readonly b: SyncBuilding;
  readonly previousStatus: 'constructing' | 'rebuilding';
  readonly finishAt: number;
}

function collectDueAutoBuildings(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig,
): DueAutoBuilding[] {
  const { autoBuild } = getNonActiveBuildingsCache(state);
  if (autoBuild.length === 0) return [];
  let managedIds: Set<number> | null = null;
  if (state.constructions.size > 0) {
    managedIds = new Set<number>();
    for (const c of state.constructions.values()) {
      if (c.kind !== 'demolish') managedIds.add(c.objectId);
    }
  }
  const due: DueAutoBuilding[] = [];
  for (const b of autoBuild) {
    const info = resolveBuildingAutoFinishAt(b, managedIds, config);
    if (info && info.finishAt <= simNowMs) {
      due.push({ b, ...info });
    }
  }
  return due;
}

function processDueBuildingGrowthAndRebuild(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig,
  events: SimSchedulerEvent[],
): void {
  if (state.buildings.size === 0) return;
  const due = collectDueAutoBuildings(state, simNowMs, config);
  if (due.length === 0) return;
  for (const item of due) {
    item.b.status = 'active';
    item.b.statusSince = item.finishAt;
    markBuildingDerivedDirty(state, item.b);
    events.push({
      type: 'building_completed',
      objectId: item.b.id,
      previousStatus: item.previousStatus,
      completedAt: item.finishAt,
    });
  }
}

function finalizeSingleZoneDemolition(
  state: CitySimState,
  item: PendingZoneDemolition,
  simNowMs: number,
  events: SimSchedulerEvent[],
): boolean {
  state.pendingZoneDemolitions.delete(item.batchId);
  const removedBuildingIds: number[] = [];
  for (const bId of item.buildingIds) {
    if (removeBuilding(state, bId)) {
      removedBuildingIds.push(bId);
    }
  }
  const clearedZoneTiles: number[] = [];
  for (const tile of item.zoneTiles) {
    if ((state.zoneGrid[tile] ?? 0) !== 0) {
      state.zoneGrid[tile] = 0;
      state.densityGrid[tile] = 0;
      setZoneForestPaid(state, tile, false);
      clearedZoneTiles.push(tile);
    }
  }
  events.push({
    type: 'zone_demolition_finalized',
    batchId: item.batchId,
    removedBuildingIds,
    clearedZoneTiles,
    finalizedAt: simNowMs,
  });
  return clearedZoneTiles.length > 0;
}

function processDueZoneDemolitions(
  state: CitySimState,
  simNowMs: number,
  events: SimSchedulerEvent[],
): void {
  if (state.pendingZoneDemolitions.size === 0) return;
  let due: PendingZoneDemolition[] | undefined;
  for (const item of state.pendingZoneDemolitions.values()) {
    if (item.undoUntil < simNowMs) {
      due ??= [];
      due.push(item);
    }
  }
  if (!due) return;
  if (due.length > 1) {
    due.sort((a, b) => a.batchId - b.batchId);
  }
  let zoneChanged = false;
  for (const item of due) {
    if (finalizeSingleZoneDemolition(state, item, simNowMs, events)) {
      zoneChanged = true;
    }
  }
  if (zoneChanged) {
    syncZonePatchesFromGrids(state);
  }
}

/** 分片帧预算模拟调度器。 */
export class SimScheduler {
  private readonly nowMs: () => number;
  private readonly terrain: SimTerrainView | undefined;
  private readonly frameBudgetMs: number;
  private readonly config: BalanceConfig;
  private readonly realtimeHandlers: RegisteredStep[] = [];
  private readonly hourlyHandlers: RegisteredStep[] = [];
  private readonly hourlyTasks: RegisteredTask[] = [];
  private readonly dailySlots: RegisteredStep[][];
  private readonly hourlyQueue: QueuedStep[] = [];
  private readonly dailyQueue: QueuedStep[] = [];
  private readonly completedConstructionIds = new Set<number>();
  private lastGameHour: number | null = null;

  constructor(options: SimSchedulerOptions) {
    this.nowMs = options.nowMs;
    this.terrain = options.terrain;
    this.frameBudgetMs = options.frameBudgetMs ?? DEFAULT_FRAME_BUDGET_MS;
    this.config = options.config ?? BALANCE_CONFIG_V1;
    const hoursPerDay = this.config.time.calendar.gameHoursPerDay;
    this.dailySlots = Array.from({ length: hoursPerDay }, () => []);
  }

  /** 注册实时阶段自定义处理器（每帧优先执行）。 */
  registerRealtimeStep(name: string, run: SimStepHandler): void {
    this.realtimeHandlers.push({ name, run });
  }

  /** 注册整点分片步骤处理器（按注册顺序跨帧续跑）。 */
  registerHourlyStep(name: string, run: SimStepHandler): void {
    this.hourlyHandlers.push({ name, run });
  }

  /** 注册跨帧分片任务，每个小时排在全部整点步骤之后做一次。 */
  registerHourlyTask(name: string, runSlice: SimSlicedTask): void {
    this.hourlyTasks.push({ name, runSlice });
  }

  /** 注册全天 24 小时分摊槽位（`0 <= hourSlot < gameHoursPerDay`）的处理器。 */
  registerDailyStep(hourSlot: number, name: string, run: SimStepHandler): void {
    const hoursPerDay = this.dailySlots.length;
    if (!Number.isSafeInteger(hourSlot) || hourSlot < 0 || hourSlot >= hoursPerDay) {
      throw new RangeError(
        `Daily hourSlot out of range [0, ${String(hoursPerDay - 1)}]: ${String(hourSlot)}`,
      );
    }
    this.dailySlots[hourSlot]?.push({ name, run });
  }

  /** 读档后同步调度器已处理的游戏小时游标并清空待跑队列。 */
  initializeFromState(state: CitySimState): void {
    this.hourlyQueue.length = 0;
    this.dailyQueue.length = 0;
    this.completedConstructionIds.clear();
    this.startAtHour(gameHourOf(state.simTime, this.config.time.calendar.secPerGameHour));
  }

  /** 查询当前待续跑的整点/全天队列深度。 */
  getPendingCounts(): { readonly hourly: number; readonly daily: number } {
    return { hourly: this.hourlyQueue.length, daily: this.dailyQueue.length };
  }

  /** 从某个小时开始；这个小时的分片任务可能在存档时还没做完，要补排一次。 */
  private startAtHour(gameHour: number): void {
    this.lastGameHour = gameHour;
    this.enqueueHourly(gameHour, this.hourlyTasks);
  }

  private enqueueHourly(gameHour: number, steps: readonly QueuedStep['step'][]): void {
    for (const step of steps) this.hourlyQueue.push({ gameHour, step });
  }

  private enqueueCrossedHours(state: CitySimState, deltaSimSec: number): number {
    const secPerHour = this.config.time.calendar.secPerGameHour;
    const hoursPerDay = this.dailySlots.length;
    if (this.lastGameHour === null) this.startAtHour(gameHourOf(state.simTime, secPerHour));
    if (deltaSimSec > 0) {
      state.simTime += deltaSimSec;
    }
    const currentHour = gameHourOf(state.simTime, secPerHour);
    const lastGameHour = this.lastGameHour ?? currentHour;
    for (let h = lastGameHour + 1; h <= currentHour; h++) {
      this.enqueueHourly(h, this.hourlyHandlers);
      this.enqueueHourly(h, this.hourlyTasks);
      for (const step of this.dailySlots[h % hoursPerDay] ?? []) {
        this.dailyQueue.push({ gameHour: h, step });
      }
    }
    this.lastGameHour = Math.max(lastGameHour, currentHour);
    return currentHour;
  }

  /** 这一帧用掉的时间是否还不到 `limitMs`，默认是整个帧预算。 */
  private hasFrameTime(frameStartMs: number, limitMs = this.frameBudgetMs): boolean {
    return this.nowMs() - frameStartMs < limitMs;
  }

  /** 按拆楼和改路后的样子更新路网，再了结已经消失的路口。 */
  private refreshRoadNetwork({ state, simNowMs, config, events }: SimTaskContext): void {
    if (events.some((event) => BUILDING_REMOVAL_EVENTS.has(event.type))) {
      refreshWaitingRoundabouts(state);
    }
    if (state.roadGraphDirty) {
      const graph = rebuildRoadGridAndGraph(state, config);
      events.push({
        type: 'road_graph_rebuilt',
        nodeCount: graph.nodeCount,
        edgeCount: graph.edgeCount,
        componentCount: graph.componentCount,
      });
    }
    for (const cancelled of dropVanishedIntersectionWorks(state, simNowMs)) {
      events.push({ type: 'conversion_cancelled', ...cancelled });
    }
  }

  /**
   * 整理放在工程完工之前：一条路这一帧完工，下一帧才和邻居合成一条，
   * 所以完工事件里的编号在这一帧里都还查得到。
   */
  private runRealtimePhase(ctx: SimTaskContext, frameStartMs: number): void {
    const { state, simNowMs, config, events } = ctx;
    const tidied = tidyLines(state, simNowMs);
    if (tidied) events.push({ type: 'lines_tidied', ...tidied });
    processDueConstructions(state, {
      simNowMs,
      config,
      terrain: this.terrain,
      events,
      completedConstructionIds: this.completedConstructionIds,
    });
    processDueZoneDemolitions(state, simNowMs, events);
    processDueBuildingGrowthAndRebuild(state, simNowMs, config, events);
    applyVacatingProgress(state, simNowMs, config);
    processDueVacatingObjects(state, simNowMs, config, events);
    for (const handler of this.realtimeHandlers) {
      handler.run(ctx);
    }
    this.refreshRoadNetwork(ctx);
    const lineIds = refreshTransitLines(state, config, () => this.hasFrameTime(frameStartMs));
    if (lineIds.length > 0) {
      events.push({
        type: 'transit_lines_changed',
        lineIds,
        activatedStationIds: [],
        removedStationIds: [],
      });
    }
  }

  /** 做一片分片任务，返回是否已全部做完；后面还排着步骤时可以用完这一帧剩下的时间。 */
  private runTaskSlice(
    task: RegisteredTask,
    ctx: SimTaskContext,
    frameStartMs: number,
    hasStepsBehind: boolean,
  ): boolean {
    const sliceStartMs = this.nowMs();
    const lastStepMs = this.frameBudgetMs - TASK_STEP_RESERVE_MS;
    return task.runSlice(
      ctx,
      () =>
        this.hasFrameTime(frameStartMs, lastStepMs) &&
        (hasStepsBehind || this.nowMs() - sliceStartMs < TASK_SLICE_MS),
    );
  }

  /**
   * 依次做队列里的步骤和分片任务，没有时间就留到下一帧。
   *
   * 整点步骤不能中途停下，一步可能就要一两毫秒；它和分片任务要是都用掉不少时间，凑在同一帧里会超过预算。
   * 所以从一类换到另一类时，这一帧已经用掉一部分预算的，就等下一帧再换。
   */
  private drainQueueWithinBudget(
    queue: QueuedStep[],
    frameStartMs: number,
    ctx: SimTaskContext,
  ): { runCount: number; budgetExhausted: boolean } {
    const switchLimitMs = this.frameBudgetMs / SWITCH_BUDGET_DIVISOR;
    let runCount = 0;
    let wasTask: boolean | undefined;
    for (let next = queue[0]; next; next = queue[0]) {
      const { gameHour, step } = next;
      const isTask = 'runSlice' in step;
      const isSwitching = wasTask !== undefined && wasTask !== isTask;
      if (!this.hasFrameTime(frameStartMs, isSwitching ? switchLimitMs : this.frameBudgetMs)) {
        return { runCount, budgetExhausted: true };
      }
      wasTask = isTask;
      const stepCtx = { ...ctx, gameHour };
      if (isTask) {
        const hasStepsBehind = queue.some((queued) => queued.gameHour > gameHour);
        if (!this.runTaskSlice(step, stepCtx, frameStartMs, hasStepsBehind)) break;
        queue.shift();
      } else {
        queue.shift();
        step.run(stepCtx);
        runCount += 1;
      }
    }
    return { runCount, budgetExhausted: !this.hasFrameTime(frameStartMs) && queue.length > 0 };
  }

  /**
   * 推进一帧模拟调度。
   *
   * @param state 城市模拟状态
   * @param simNowMs 当前服务端对齐时钟（毫秒），用于工程完工与撤销窗口判定
   * @param deltaSimSec 本帧推进的模拟秒数（默认 0，调用方也可先自行更新 `state.simTime`）
   */
  tick(state: CitySimState, simNowMs: number, deltaSimSec = 0): SimTickResult {
    const frameStartMs = this.nowMs();
    const events: SimSchedulerEvent[] = [];
    const ctx: SimTaskContext = {
      state,
      simNowMs,
      gameHour: this.enqueueCrossedHours(state, deltaSimSec),
      config: this.config,
      events,
    };
    this.runRealtimePhase(ctx, frameStartMs);

    const hourlyRes = this.drainQueueWithinBudget(this.hourlyQueue, frameStartMs, ctx);
    const dailyRes = hourlyRes.budgetExhausted
      ? { runCount: 0, budgetExhausted: true }
      : this.drainQueueWithinBudget(this.dailyQueue, frameStartMs, ctx);

    const elapsedMs = Math.max(0, this.nowMs() - frameStartMs);
    return {
      events,
      realtimeCompleted: true,
      hourlyStepsRun: hourlyRes.runCount,
      dailyStepsRun: dailyRes.runCount,
      pendingHourlySteps: this.hourlyQueue.length,
      pendingDailySteps: this.dailyQueue.length,
      budgetExhausted: hourlyRes.budgetExhausted || dailyRes.budgetExhausted,
      elapsedMs,
    };
  }
}
