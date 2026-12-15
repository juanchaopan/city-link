/**
 * 固定 4 ms 帧预算的分片模拟调度器（SimScheduler）。
 *
 * 按优先级调度三类任务：
 * 1. realtime（每帧优先）：工程完工、拆除撤销期满生效、搬空楼到期移除、脏路网重建；
 * 2. hourly（跨游戏整点入队）：按步分片，超帧预算留待下一帧续跑；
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
  collectOperationalNormalRoadTiles,
  decodeRoadLevelCode,
  hasNormalRoadAdjacentToRect,
} from './road-geometry';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  applyVacatingProgress,
  clearVacatingBaseline,
  getNonActiveBuildingsCache,
  getSortedBuildings,
} from './sim-helpers';
import {
  getRoadSegment,
  markBuildingDerivedDirty,
  markFacilityDerivedDirty,
  markRoadDerivedDirty,
  removeBuilding,
  removeConstruction,
  removeFacility,
  removeRailSegment,
  removeRoadSegment,
  setRoadSegmentStatus,
  setZoneForestPaid,
  syncZonePatchesFromGrids,
  updateRoadSegment,
  upsertFacility,
} from './sim-state';
import type { CitySimState, PendingZoneDemolition } from './sim-state';

/** 默认每帧模拟时间预算（毫秒）。 */
export const DEFAULT_FRAME_BUDGET_MS = 4;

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

/** 调度器产出的结构化事件联合类型。 */
export type SimSchedulerEvent =
  | ConstructionCompletedEvent
  | DemolitionFinalizedEvent
  | VacatingRemovedEvent
  | BuildingCompletedEvent
  | ZoneDemolitionFinalizedEvent
  | RoadGraphRebuiltEvent;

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

/** 构造 SimScheduler 的配置项。 */
export interface SimSchedulerOptions {
  /** 单调毫秒时钟回调（不直接读取 Date）。 */
  readonly nowMs: () => number;
  /** 单帧模拟预算（毫秒，默认 4 ms）。 */
  readonly frameBudgetMs?: number;
  /** 数值配置（默认 BALANCE_CONFIG_V1）。 */
  readonly config?: BalanceConfig;
}

/** 单次 `tick()` 的执行摘要。 */
export interface SimTickResult {
  readonly events: SimSchedulerEvent[];
  readonly realtimeCompleted: boolean;
  readonly hourlyStepsRun: number;
  readonly dailyStepsRun: number;
  readonly pendingHourlySteps: number;
  readonly pendingDailySteps: number;
  readonly budgetExhausted: boolean;
  readonly elapsedMs: number;
}

interface RegisteredStep {
  readonly name: string;
  readonly run: SimStepHandler;
}

interface QueuedStep {
  readonly gameHour: number;
  readonly step: RegisteredStep;
}

function gameHourOf(simTimeSec: number, secPerGameHour: number): number {
  if (simTimeSec <= 0) return 0;
  return Math.trunc(simTimeSec / secPerGameHour);
}

function isClearForestConstruction(c: SyncConstruction): boolean {
  return c.kind === 'build' && c.fromLevel === 0 && c.toLevel === 0;
}

function needsCompletionActivation(
  state: CitySimState,
  c: SyncConstruction,
  completedConstructionIds: ReadonlySet<number>,
): boolean {
  if (completedConstructionIds.has(c.id)) {
    return false;
  }
  if (isClearForestConstruction(c)) {
    return true;
  }
  const road = getRoadSegment(state, c.objectId);
  if (road) {
    return road.status === 'constructing' || road.status === 'upgrading';
  }
  const facility = state.facilities.get(c.objectId);
  if (facility) {
    return facility.status === 'constructing' || facility.status === 'upgrading';
  }
  const building = state.buildings.get(c.objectId);
  if (building) {
    return building.status === 'constructing' || building.status === 'upgrading';
  }
  return false;
}

function activateCompletedRoadTarget(state: CitySimState, c: SyncConstruction): boolean {
  if (c.kind === 'upgrade') {
    const decoded = decodeRoadLevelCode(c.toLevel);
    if (
      decoded &&
      updateRoadSegment(state, c.objectId, {
        grade: decoded.grade,
        elevated: decoded.elevated,
        status: 'active',
      })
    ) {
      return true;
    }
  }
  return setRoadSegmentStatus(state, c.objectId, 'active');
}

function activateCompletedNonRoadTarget(
  state: CitySimState,
  c: SyncConstruction,
  finishAt: number,
  simNowMs: number,
): boolean {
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

function activateCompletedTarget(
  state: CitySimState,
  c: SyncConstruction,
  finishAt: number,
  simNowMs: number,
  completedConstructionIds: Set<number>,
): boolean {
  if (!needsCompletionActivation(state, c, completedConstructionIds)) {
    return false;
  }
  completedConstructionIds.add(c.id);
  if (isClearForestConstruction(c)) return true;
  if (activateCompletedRoadTarget(state, c)) return true;
  return activateCompletedNonRoadTarget(state, c, finishAt, simNowMs);
}

function removeDemolishedTarget(state: CitySimState, objectId: number): boolean {
  if (removeRoadSegment(state, objectId)) return true;
  if (removeFacility(state, objectId)) return false;
  if (removeBuilding(state, objectId)) return false;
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
  ctx: {
    simNowMs: number;
    config: BalanceConfig;
    events: SimSchedulerEvent[];
    completedConstructionIds: Set<number>;
  },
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

  if (activateCompletedTarget(state, c, c.finishAt, simNowMs, completedConstructionIds)) {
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
    completedConstructionIds.delete(c.id);
  }
  return false;
}

function processDueConstructions(
  state: CitySimState,
  ctx: {
    simNowMs: number;
    config: BalanceConfig;
    events: SimSchedulerEvent[];
    completedConstructionIds: Set<number>;
  },
): void {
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
  private readonly frameBudgetMs: number;
  private readonly config: BalanceConfig;
  private readonly realtimeHandlers: RegisteredStep[] = [];
  private readonly hourlyHandlers: RegisteredStep[] = [];
  private readonly dailySlots: RegisteredStep[][];
  private readonly hourlyQueue: QueuedStep[] = [];
  private readonly dailyQueue: QueuedStep[] = [];
  private readonly completedConstructionIds = new Set<number>();
  private lastGameHour: number | null = null;

  constructor(options: SimSchedulerOptions) {
    this.nowMs = options.nowMs;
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
    this.lastGameHour = gameHourOf(state.simTime, this.config.time.calendar.secPerGameHour);
  }

  /** 查询当前待续跑的整点/全天队列深度。 */
  getPendingCounts(): { readonly hourly: number; readonly daily: number } {
    return { hourly: this.hourlyQueue.length, daily: this.dailyQueue.length };
  }

  private enqueueCrossedHours(state: CitySimState, deltaSimSec: number): number {
    const secPerHour = this.config.time.calendar.secPerGameHour;
    const hoursPerDay = this.dailySlots.length;
    this.lastGameHour ??= gameHourOf(state.simTime, secPerHour);
    if (deltaSimSec > 0) {
      state.simTime += deltaSimSec;
    }
    const currentHour = gameHourOf(state.simTime, secPerHour);
    if (currentHour > this.lastGameHour) {
      for (let h = this.lastGameHour + 1; h <= currentHour; h++) {
        for (const step of this.hourlyHandlers) {
          this.hourlyQueue.push({ gameHour: h, step });
        }
        const slot = this.dailySlots[h % hoursPerDay] ?? [];
        for (const step of slot) {
          this.dailyQueue.push({ gameHour: h, step });
        }
      }
      this.lastGameHour = currentHour;
    }
    return currentHour;
  }

  private runRealtimePhase(
    state: CitySimState,
    simNowMs: number,
    currentHour: number,
    events: SimSchedulerEvent[],
  ): void {
    processDueConstructions(state, {
      simNowMs,
      config: this.config,
      events,
      completedConstructionIds: this.completedConstructionIds,
    });
    processDueZoneDemolitions(state, simNowMs, events);
    processDueBuildingGrowthAndRebuild(state, simNowMs, this.config, events);
    applyVacatingProgress(state, simNowMs, this.config);
    processDueVacatingObjects(state, simNowMs, this.config, events);
    const ctx: SimTaskContext = {
      state,
      simNowMs,
      gameHour: currentHour,
      config: this.config,
      events,
    };
    for (const handler of this.realtimeHandlers) {
      handler.run(ctx);
    }
    if (state.roadGraphDirty) {
      const graph = rebuildRoadGridAndGraph(state, this.config);
      events.push({
        type: 'road_graph_rebuilt',
        nodeCount: graph.nodeCount,
        edgeCount: graph.edgeCount,
        componentCount: graph.componentCount,
      });
    }
  }

  private drainQueueWithinBudget(
    queue: QueuedStep[],
    frameStartMs: number,
    state: CitySimState,
    simNowMs: number,
    events: SimSchedulerEvent[],
  ): { runCount: number; budgetExhausted: boolean } {
    let runCount = 0;
    while (queue.length > 0) {
      if (this.nowMs() - frameStartMs >= this.frameBudgetMs) {
        return { runCount, budgetExhausted: true };
      }
      const next = queue.shift();
      if (!next) break;
      next.step.run({
        state,
        simNowMs,
        gameHour: next.gameHour,
        config: this.config,
        events,
      });
      runCount += 1;
    }
    return { runCount, budgetExhausted: false };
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
    const currentHour = this.enqueueCrossedHours(state, deltaSimSec);
    this.runRealtimePhase(state, simNowMs, currentHour, events);

    const hourlyRes = this.drainQueueWithinBudget(
      this.hourlyQueue,
      frameStartMs,
      state,
      simNowMs,
      events,
    );
    const dailyRes = hourlyRes.budgetExhausted
      ? { runCount: 0, budgetExhausted: true }
      : this.drainQueueWithinBudget(this.dailyQueue, frameStartMs, state, simNowMs, events);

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
