import type {
  BudgetByService,
  RegionResultSummary,
  SyncBuilding,
  SyncFacilityObject,
} from '@city-link/protocol';
import {
  applyDeliveredRegionResult,
  areTaxRatesUniform,
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type BankruptcyTransitionEvent,
  capDisplayXp,
  type CitySaveData,
  type CitySimState,
  computeCitySatisfactionBreakdown,
  computeDemandBars,
  computeHourlyXpGain,
  computeLocalMarket,
  computeWasteStatus,
  createCitySimState,
  DEFAULT_FRAME_BUDGET_MS,
  diagnoseEmptyZoneTile as diagnoseEmptyZoneTileSim,
  ensureServiceCoverageFresh,
  evaluateBankruptcyTransition,
  getDisconnectedFacilityIds,
  hasActiveCityHall,
  type HourlySimPipelineDeps,
  OfflineCatchUp,
  type OfflineCatchUpTarget,
  type PolicyTier,
  type PublicServiceBudgetGroup,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeServiceCoverage,
  recomputeUtilities,
  registerHourlySimPipeline,
  restoreCitySimState,
  setPublicServiceBudget as setPublicServiceBudgetSim,
  type SetPublicServiceBudgetResult,
  SIM_MAP_SIZE,
  SimScheduler,
  type SimSchedulerEvent,
  type SimSchedulerOptions,
  type SimStepHandler,
  type SimTerrainView,
  type SimTickResult,
  snapshotCitySimState,
  syncServiceGraceForCityLevel,
  type TaxRateByClass,
  type ThroughRouteBorderPort,
  tileXOf,
  tileYOf,
  updateXpLevelMilestones,
} from '@city-link/sim';
import type { Climate, TerrainData } from '@city-link/terrain/codec';
import type { ActiveDataViewState, DataViewMode, ServiceViewSubMode } from './build-catalog';
import {
  applyHourlyBuildingChanges,
  reportVacatingTransitions,
  startStarUpgradeFlash,
  syncKnownBuildings,
} from './city-building-changes';
import { buildRenderSnapshot, type SnapshotSource } from './city-render-snapshot';
import {
  buildFacilityInspectDetail,
  buildSyncSummaryReportFromState,
  countCityTotalPopulation,
  projectBuildingsForSync,
} from './city-sim-helpers';
import {
  BUDGET_EMOJI_DURATION_MS,
  type CityNoticeItem,
  type CitySimMetaPatch,
  type CitySimSession,
  type CitySimSessionOptions,
  type DirtyChunkCoord,
  type ReadonlyRoadRenderSnapshot,
  type SimFrameStepResult,
} from './city-sim-types';
import {
  applyTickEvents,
  refreshFacilityDerivedFields,
  snapshotExpiringTargets,
  type TickChanges,
  type TickChangeTarget,
} from './city-tick-changes';
import { computeGameClock } from './game-clock';
import {
  addHourlyMaintenance,
  addHourlyTax,
  createHourlyMoneyLedger,
  type HourlyMoneyLedger,
} from './hourly-money';
import {
  appendUniqueLocalMail,
  createBankruptcyProtectionLocalMail,
  createMoneyNegativeLocalMail,
  pruneStateLocalMails,
} from './local-mail-helper';
import { diffCatchUpSyncChanges } from './offline-catch-up-diff';
import { listConversionCancelInputs } from './step-sync-input';
import { createStore } from './store';
import { createTickSyncBuffers, finalizeTickSyncChanges } from './tick-sync-buffers';
import { buildBorderPortTileLookup } from './trade-controller';

export type { ActiveDataViewState, DataViewMode, ServiceViewSubMode } from './build-catalog';
export { collectTilesForRect } from './city-building-changes';
export type {
  FacilityInspectDetail,
  GenericFacilityInspectDetail,
  ParkInspectDetail,
  PublicServiceInspectDetail,
  ReadonlyBuildingRenderItem,
  RewardBuildingInspectDetail,
  RewardEffectCircle,
  UtilityPlantInspectDetail,
  WasteSiteInspectDetail,
} from './city-sim-helpers';
export { resolveFacilityDisplayName, resolveRewardEffectCircle } from './city-sim-helpers';
export * from './city-sim-types';

const CHUNK_SHIFT = 4;
const CHUNKS_PER_AXIS = SIM_MAP_SIZE >> CHUNK_SHIFT;

interface SessionRuntime extends SnapshotSource, Omit<TickChangeTarget, 'cachedStatic'> {
  readonly climate: Climate;
  readonly coastal: boolean;
  readonly citySeed: number;
  readonly clockOriginMs: number | null;
  readonly creditHourlyTax: boolean;
  readonly debitHourlyMaintenance: boolean;
  readonly getMatchedBorderPorts?: () => readonly ThroughRouteBorderPort[];
  matchedBorderPortsOverride: readonly ThroughRouteBorderPort[] | null;
  scheduler: SimScheduler;
  readonly listeners: Set<(snapshot: ReadonlyRoadRenderSnapshot) => void>;
  readonly pendingDirtyChunkIndices: Set<number>;
  state: CitySimState;
  zoneVersion: number;
  lastSimNowMs: number | null;
  subSecondRemainderMs: number;
  perfNowOverride: number | null;
  frameMoney: HourlyMoneyLedger;
  wasMoneyNegative: boolean;
  localNegMailSeq: number;
  bankruptcyCheckSuspended: boolean;
  offlinePopXpHoursLeft: number | null;
  readonly pendingHourTaxQueue: number[];
}

class SessionSimScheduler extends SimScheduler {
  private readonly wrapHourlyStep?: (name: string, run: SimStepHandler) => SimStepHandler;

  constructor(
    options: SimSchedulerOptions,
    wrapHourlyStep?: (name: string, run: SimStepHandler) => SimStepHandler,
  ) {
    super(options);
    this.wrapHourlyStep = wrapHourlyStep;
  }

  override registerHourlyStep(name: string, run: SimStepHandler): void {
    super.registerHourlyStep(name, this.wrapHourlyStep ? this.wrapHourlyStep(name, run) : run);
  }
}

function isTerrainData(terrain: TerrainData | SimTerrainView): terrain is TerrainData {
  return 'header' in terrain;
}

/** 将 `@city-link/terrain/codec` 的 `TerrainData` 转为 `libs/sim` 所需的轻量地形视图。 */
export function toSimTerrainView(terrain: TerrainData | SimTerrainView): SimTerrainView {
  if (!isTerrainData(terrain)) return terrain;
  return {
    size: terrain.header.mapSize,
    heights: terrain.heights,
    surface: terrain.surface,
    navigableBits: terrain.navigableBits,
    coastal: terrain.header.flags.coastal,
  };
}

function resolveMatchedBorderPorts(rt: SessionRuntime): readonly ThroughRouteBorderPort[] {
  if (rt.matchedBorderPortsOverride !== null) return rt.matchedBorderPortsOverride;
  return rt.getMatchedBorderPorts?.() ?? [];
}

function toChunkCoord(index: number): DirtyChunkCoord {
  return { cx: index % CHUNKS_PER_AXIS, cy: Math.floor(index / CHUNKS_PER_AXIS), index };
}

/** 收集一组格索引涉及的去重 16×16 渲染分块坐标。 */
export function collectChunksForTiles(tiles: Iterable<number>): DirtyChunkCoord[] {
  const indices = new Set<number>();
  for (const tile of tiles) {
    if (tile < 0 || tile >= SIM_MAP_SIZE * SIM_MAP_SIZE) continue;
    const cx = tileXOf(tile, SIM_MAP_SIZE) >> CHUNK_SHIFT;
    const cy = tileYOf(tile, SIM_MAP_SIZE) >> CHUNK_SHIFT;
    indices.add(cy * CHUNKS_PER_AXIS + cx);
  }
  return [...indices].sort((a, b) => a - b).map(toChunkCoord);
}

function recordDirtyTiles(rt: SessionRuntime, tiles: Iterable<number>): DirtyChunkCoord[] {
  const chunks = collectChunksForTiles(tiles);
  for (const chunk of chunks) {
    rt.pendingDirtyChunkIndices.add(chunk.index);
  }
  return chunks;
}

function applyBankruptcyPatch(state: CitySimState, patch: CitySimMetaPatch): void {
  if (patch.bankruptSince !== undefined) state.bankruptSince = patch.bankruptSince;
  if (patch.bankruptDeadline !== undefined) state.bankruptDeadline = patch.bankruptDeadline;
  if (patch.bankruptOnlineLeftSec !== undefined) {
    state.bankruptOnlineLeftSec = patch.bankruptOnlineLeftSec;
  }
}

function applyTaxPatch(state: CitySimState, taxByClass: TaxRateByClass | undefined): void {
  if (!taxByClass) return;
  state.taxByClass.residential = taxByClass.residential;
  state.taxByClass.commercial = taxByClass.commercial;
  state.taxByClass.industrial = taxByClass.industrial;
  state.taxByClass.agricultural = taxByClass.agricultural;
}

function applyMetaPatch(
  state: CitySimState,
  patch: CitySimMetaPatch | undefined,
  config: BalanceConfig,
): void {
  if (!patch) return;
  if (patch.money !== undefined) state.money = patch.money;
  if (patch.level !== undefined) {
    state.level = patch.level;
    syncServiceGraceForCityLevel(state, config);
  }
  if (patch.xp !== undefined) state.xp = patch.xp;
  if (patch.xpTotal !== undefined) state.xpTotal = patch.xpTotal;
  else if (patch.xp !== undefined && state.xpTotal < patch.xp) state.xpTotal = patch.xp;
  applyTaxPatch(state, patch.taxByClass);
  applyBankruptcyPatch(state, patch);
  if (patch.saveSeq !== undefined) state.saveSeq = patch.saveSeq;
  if (patch.creditsApplied !== undefined) state.creditsApplied = patch.creditsApplied;
}

function enforceTaxSplitLockIfNeeded(state: CitySimState, config: BalanceConfig): boolean {
  if (hasActiveCityHall(state, config) || areTaxRatesUniform(state.taxByClass)) {
    return false;
  }
  const tier = state.taxByClass.residential;
  state.taxByClass.commercial = tier;
  state.taxByClass.industrial = tier;
  state.taxByClass.agricultural = tier;
  return true;
}

function trackMoneyNegativeTransition(rt: SessionRuntime, nowMs: number): void {
  if (rt.state.money < 0) {
    if (!rt.wasMoneyNegative) {
      rt.wasMoneyNegative = true;
      rt.localNegMailSeq += 1;
      if (
        appendUniqueLocalMail(rt.state, createMoneyNegativeLocalMail(nowMs, rt.localNegMailSeq))
      ) {
        rt.onLocalMailsChanged?.();
      }
    }
    return;
  }
  rt.wasMoneyNegative = false;
}

function evaluateSessionBankruptcy(
  rt: SessionRuntime,
  simNowMs: number,
  deltaSimSec: number,
): BankruptcyTransitionEvent {
  const { state, config } = rt;
  const isOfflineGap = deltaSimSec > config.time.offlineThresholdHumanSec;
  const res = evaluateBankruptcyTransition({
    level: state.level,
    money: state.money,
    nowMs: simNowMs,
    elapsedOnlineSec: isOfflineGap ? 0 : deltaSimSec,
    isOfflineGap,
    bankruptSince: state.bankruptSince,
    bankruptDeadline: state.bankruptDeadline,
    bankruptOnlineLeftSec: state.bankruptOnlineLeftSec,
    config,
  });
  state.bankruptSince = res.bankruptSince;
  state.bankruptDeadline = res.bankruptDeadline;
  state.bankruptOnlineLeftSec = res.bankruptOnlineLeftSec;
  if (res.event === 'entered' && res.bankruptSince !== null) {
    if (
      appendUniqueLocalMail(state, createBankruptcyProtectionLocalMail(res.bankruptSince, simNowMs))
    ) {
      rt.onLocalMailsChanged?.();
    }
  }
  return res.event;
}

function computeDeltaSimSec(rt: SessionRuntime, simNowMs: number): number {
  if (rt.clockOriginMs !== null) {
    const targetSec = Math.max(0, Math.floor((simNowMs - rt.clockOriginMs) / 1_000));
    return Math.max(0, targetSec - rt.state.simTime);
  }
  if (rt.lastSimNowMs === null) return 0;
  const elapsedMs = Math.max(0, simNowMs - rt.lastSimNowMs) + rt.subSecondRemainderMs;
  const wholeSec = Math.floor(elapsedMs / 1_000);
  rt.subSecondRemainderMs = elapsedMs - wholeSec * 1_000;
  return wholeSec;
}

function emitSnapshot(rt: SessionRuntime, simNowMs: number): void {
  if (rt.listeners.size === 0) return;
  const snap = buildRenderSnapshot(rt, simNowMs);
  for (const listener of rt.listeners) {
    listener(snap);
  }
}

/** 只有数值变化，列表照旧。 */
function publishValueChange(rt: SessionRuntime, simNowMs?: number): void {
  rt.version += 1;
  emitSnapshot(rt, simNowMs ?? rt.lastSimNowMs ?? 0);
}

/** 内容有变化：让列表重建，并把新快照发给监听者。 */
function publishListChange(rt: SessionRuntime, simNowMs?: number): void {
  rt.listVersion += 1;
  publishValueChange(rt, simNowMs);
}

function pruneExpired(list: { readonly expiresAtMs: number }[], simNowMs: number): boolean {
  let removed = false;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i];
    if (!item || item.expiresAtMs <= simNowMs) {
      list.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

function updatePopulationDeltaIfHourAdvanced(rt: SessionRuntime, prevSimHourCount: number): void {
  if (rt.state.simHourCount === prevSimHourCount) return;
  const curPop = countCityTotalPopulation(rt.state);
  rt.populationDelta1h = curPop - rt.lastHourlyPopulation;
  rt.lastHourlyPopulation = curPop;
}

function executeSchedulerTick(
  rt: SessionRuntime,
  simNowMs: number,
  deltaSimSec: number,
  perfNowMs?: number,
): SimTickResult {
  rt.frameMoney = createHourlyMoneyLedger();
  rt.perfNowOverride = perfNowMs ?? null;
  try {
    return rt.scheduler.tick(rt.state, simNowMs, deltaSimSec);
  } finally {
    rt.perfNowOverride = null;
  }
}

function runPostTickStepEffects(
  rt: SessionRuntime,
  tick: SimTickResult,
  simNowMs: number,
  changes: TickChanges,
): { readonly taxLockedAfterTick: boolean; readonly vacatingStarted: boolean } {
  const taxLockedAfterTick = enforceTaxSplitLockIfNeeded(rt.state, rt.config);
  if (tick.hourlyStepsRun > 0) {
    applyHourlyBuildingChanges(rt, simNowMs, changes);
    if (pruneStateLocalMails(rt.state, simNowMs) > 0) {
      rt.onLocalMailsChanged?.();
    }
  }
  const vacatingStarted = reportVacatingTransitions(rt, changes.buf);
  return { taxLockedAfterTick, vacatingStarted };
}

function resolveFallbackNowMs(rt: SessionRuntime): number {
  return rt.lastSimNowMs ?? rt.clockOriginMs ?? 0;
}

function evaluateStepBankruptcyIfNeeded(
  rt: SessionRuntime,
  params: {
    readonly hourlyStepsRun: number;
    readonly prevMoney: number;
    readonly simNowMs: number;
    readonly deltaSimSec: number;
  },
): BankruptcyTransitionEvent {
  if (rt.bankruptcyCheckSuspended) return 'none';
  const shouldEval =
    params.hourlyStepsRun > 0 ||
    rt.state.money !== params.prevMoney ||
    rt.state.money < 0 ||
    rt.state.bankruptSince !== null;
  return shouldEval ? evaluateSessionBankruptcy(rt, params.simNowMs, params.deltaSimSec) : 'none';
}

function reconcileOfflineHourlyXp(
  rt: SessionRuntime,
  params: {
    readonly prevXpTotal: number;
    readonly prevXpLevelAt: readonly number[];
    readonly hourTaxCents: number;
    readonly simNowMs: number;
  },
): void {
  if (rt.offlinePopXpHoursLeft === null) return;
  const allowPopXp = rt.offlinePopXpHoursLeft > 0;
  if (allowPopXp) {
    rt.offlinePopXpHoursLeft -= 1;
  }
  const rawDelta = Math.max(0, rt.state.xpTotal - params.prevXpTotal);
  if (rawDelta <= 0) return;

  // 离线段待结算窗口内，本地每小时暂存税会在联网时被服务端整批撤回，
  // 税经验改由 offline 入账独立核算，此处仅保留未超 480 小时上限的人口经验。
  const { moneyXp } = computeHourlyXpGain({
    population: 0,
    satisfactionTier: 'neutral',
    money: 0,
    eligibleIncomeCents: Math.max(0, params.hourTaxCents),
    config: rt.config,
  });
  const popXp = Math.max(0, rawDelta - moneyXp);
  const keptDelta = allowPopXp ? popXp : 0;
  if (keptDelta === rawDelta) return;

  rt.state.xpTotal = params.prevXpTotal + keptDelta;
  rt.state.xp = capDisplayXp(rt.state.xpTotal, rt.state.level, rt.config);
  rt.state.xpLevelAt = updateXpLevelMilestones(
    params.prevXpLevelAt,
    rt.state.xpTotal,
    params.simNowMs,
    rt.config,
  );
}

function wrapHourlyDailyEvalStep(rt: SessionRuntime, run: SimStepHandler): SimStepHandler {
  return (ctx) => {
    const prevXpTotal = ctx.state.xpTotal;
    const prevXpLevelAt = [...ctx.state.xpLevelAt];
    run(ctx);
    const hourTaxCents = rt.pendingHourTaxQueue.shift() ?? 0;
    reconcileOfflineHourlyXp(rt, {
      prevXpTotal,
      prevXpLevelAt,
      hourTaxCents,
      simNowMs: ctx.simNowMs,
    });
  };
}

function publishStepSnapshot(
  rt: SessionRuntime,
  params: {
    readonly tick: SimTickResult;
    readonly vacatingStarted: boolean;
    readonly taxLocked: boolean;
    readonly pruned: boolean;
    readonly deltaSimSec: number;
    readonly simNowMs: number;
  },
): void {
  const stepsRun =
    params.tick.events.length + params.tick.hourlyStepsRun + params.tick.dailyStepsRun;
  if (stepsRun > 0 || params.vacatingStarted || params.taxLocked) {
    publishListChange(rt, params.simNowMs);
  } else if (params.pruned || params.deltaSimSec > 0) {
    publishValueChange(rt, params.simNowMs);
  }
}

function createEmptyTickChanges(): TickChanges {
  return {
    dirtyTiles: [],
    newFlashes: [],
    newStarFlashes: [],
    notices: [],
    buf: createTickSyncBuffers(),
  };
}

function buildStepFrameResult(
  rt: SessionRuntime,
  params: {
    readonly tick: SimTickResult;
    readonly dirtyChunks: readonly DirtyChunkCoord[];
    readonly changes: TickChanges;
    readonly hasActiveFlashes: boolean;
    readonly hourlyXpDelta: number;
    readonly bankruptcyEvent: BankruptcyTransitionEvent;
  },
): SimFrameStepResult {
  const { tick, dirtyChunks, changes, hasActiveFlashes, hourlyXpDelta, bankruptcyEvent } = params;
  return {
    tick,
    events: tick.events,
    dirtyChunks,
    completedFlashes: changes.newFlashes,
    starUpgradeFlashes: changes.newStarFlashes,
    hasActiveFlashes,
    syncChanges: finalizeTickSyncChanges(changes.buf),
    hourlyTaxDelta: rt.frameMoney.tax,
    hourlyMaintenanceDelta: rt.frameMoney.maintenance,
    hourlyXpDelta,
    bankruptcyEvent,
    demolitionNotices: changes.notices,
  };
}

function runStepFrame(
  rt: SessionRuntime,
  simNowMs: number,
  perfNowMs?: number,
): SimFrameStepResult {
  const deltaSimSec = computeDeltaSimSec(rt, simNowMs);
  rt.lastSimNowMs = simNowMs;
  const preTick = snapshotExpiringTargets(rt.state, simNowMs, rt.config);
  const prevSimHourCount = rt.state.simHourCount;
  const prevMoney = rt.state.money;
  const prevXpTotal = rt.state.xpTotal;
  const taxLockedBeforeTick = enforceTaxSplitLockIfNeeded(rt.state, rt.config);

  const tick = executeSchedulerTick(rt, simNowMs, deltaSimSec, perfNowMs);
  const hourlyXpDelta = Math.max(0, rt.state.xpTotal - prevXpTotal);
  const effects = [rt.flashes, rt.starFlashes, rt.budgetEmojiEvents];
  const pruned = effects.filter((list) => pruneExpired(list, simNowMs)).length > 0;
  const changes = createEmptyTickChanges();
  applyTickEvents(rt, tick.events, preTick, simNowMs, changes);
  const { taxLockedAfterTick, vacatingStarted } = runPostTickStepEffects(
    rt,
    tick,
    simNowMs,
    changes,
  );
  updatePopulationDeltaIfHourAdvanced(rt, prevSimHourCount);
  trackMoneyNegativeTransition(rt, simNowMs);
  const bankruptcyEvent = evaluateStepBankruptcyIfNeeded(rt, {
    hourlyStepsRun: tick.hourlyStepsRun,
    prevMoney,
    simNowMs,
    deltaSimSec,
  });
  const dirtyChunks = recordDirtyTiles(rt, changes.dirtyTiles);
  publishStepSnapshot(rt, {
    tick,
    vacatingStarted,
    taxLocked: taxLockedBeforeTick || taxLockedAfterTick,
    pruned,
    deltaSimSec,
    simNowMs,
  });
  return buildStepFrameResult(rt, {
    tick,
    dirtyChunks,
    changes,
    hasActiveFlashes: effects.some((list) => list.length > 0),
    hourlyXpDelta,
    bankruptcyEvent,
  });
}

function refreshDerivedFieldsAfterRestore(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): void {
  if (state.roads.count === 0 && state.facilities.size === 0 && state.buildings.size === 0) {
    return;
  }
  recomputeServiceCoverage(state, config);
  recomputeUtilities(state, config);
  recomputeEnvironmentField(state, terrain, config);
  recomputeNearbyMallMask(state, config);
}

function restoreState(
  save: CitySaveData,
  level: number,
  patch: CitySimMetaPatch | undefined,
  env: { readonly terrain: SimTerrainView; readonly config: BalanceConfig },
): CitySimState {
  const { terrain, config } = env;
  const state = restoreCitySimState(save, config, Math.max(1, level));
  applyMetaPatch(state, patch, config);
  syncServiceGraceForCityLevel(state, config);
  refreshDerivedFieldsAfterRestore(state, terrain, config);
  return state;
}

function extractInitialMeta(options: CitySimSessionOptions): CitySimMetaPatch {
  return {
    ...(options.money !== undefined ? { money: options.money } : {}),
    ...(options.level !== undefined ? { level: options.level } : {}),
    ...(options.xp !== undefined ? { xp: options.xp } : {}),
    ...(options.xpTotal !== undefined ? { xpTotal: options.xpTotal } : {}),
    ...(options.taxByClass !== undefined ? { taxByClass: options.taxByClass } : {}),
    ...(options.bankruptSince !== undefined ? { bankruptSince: options.bankruptSince } : {}),
    ...(options.bankruptDeadline !== undefined
      ? { bankruptDeadline: options.bankruptDeadline }
      : {}),
    ...(options.bankruptOnlineLeftSec !== undefined
      ? { bankruptOnlineLeftSec: options.bankruptOnlineLeftSec }
      : {}),
  };
}

function createInitialState(
  options: CitySimSessionOptions,
  terrain: SimTerrainView,
  config: BalanceConfig,
): CitySimState {
  const meta = extractInitialMeta(options);
  if (options.initialSave) {
    return restoreState(options.initialSave, options.level ?? 1, meta, { terrain, config });
  }
  const state = createCitySimState({
    ...(meta.money !== undefined ? { money: meta.money } : {}),
    ...(meta.level !== undefined ? { level: meta.level } : {}),
    ...(meta.xp !== undefined ? { xp: meta.xp } : {}),
    ...(meta.xpTotal !== undefined ? { xpTotal: meta.xpTotal } : {}),
  });
  if (options.initialSimTime !== undefined) {
    state.simTime = Math.max(0, Math.trunc(options.initialSimTime));
  }
  applyMetaPatch(state, meta, config);
  rebuildRoadGridAndGraph(state, config);
  return state;
}

function drainDirtyChunks(rt: SessionRuntime): DirtyChunkCoord[] {
  const out = [...rt.pendingDirtyChunkIndices].sort((a, b) => a - b).map(toChunkCoord);
  rt.pendingDirtyChunkIndices.clear();
  return out;
}

function buildHourlyPipelineDeps(rt: SessionRuntime): HourlySimPipelineDeps {
  return {
    terrain: rt.terrain,
    climate: rt.climate,
    citySeed: rt.citySeed,
    config: rt.config,
    creditHourlyTax: rt.creditHourlyTax,
    debitHourlyMaintenance: rt.debitHourlyMaintenance,
    getBorderPortTiles: () => {
      const ports = resolveMatchedBorderPorts(rt);
      return ports.length > 0 ? buildBorderPortTileLookup(ports) : undefined;
    },
    onHourlyMarketComputed: (summary) => {
      rt.pendingHourTaxQueue.push(rt.creditHourlyTax ? summary.totalHourlyTax : 0);
      if (rt.creditHourlyTax) addHourlyTax(rt.frameMoney, summary);
    },
    onHourlyMaintenanceComputed: (summary) => {
      if (rt.debitHourlyMaintenance) addHourlyMaintenance(rt.frameMoney, summary);
    },
  };
}

function attachSessionScheduler(rt: SessionRuntime, options: CitySimSessionOptions): void {
  const nowMsFn = (): number => {
    if (options.perfNow) return options.perfNow();
    if (rt.perfNowOverride !== null) return rt.perfNowOverride;
    return typeof performance !== 'undefined' ? performance.now() : 0;
  };
  const scheduler = new SessionSimScheduler(
    {
      nowMs: nowMsFn,
      terrain: rt.terrain,
      frameBudgetMs: options.frameBudgetMs ?? DEFAULT_FRAME_BUDGET_MS,
      config: rt.config,
    },
    (name, run) => (name === 'hourly_daily_eval' ? wrapHourlyDailyEvalStep(rt, run) : run),
  );
  if (options.enableHourlyPipeline !== false) {
    registerHourlySimPipeline(scheduler, buildHourlyPipelineDeps(rt));
  }
  scheduler.initializeFromState(rt.state);
  rt.scheduler = scheduler;
}

function resolveSessionEnvDefaults(options: CitySimSessionOptions): {
  readonly climate: Climate;
  readonly coastal: boolean;
  readonly citySeed: number;
} {
  if (!isTerrainData(options.terrain)) {
    return {
      climate: options.climate ?? 'temperate',
      coastal: options.coastal ?? true,
      citySeed: options.citySeed ?? 1,
    };
  }
  const { header } = options.terrain;
  return {
    climate: options.climate ?? header.climate,
    coastal: options.coastal ?? header.flags.coastal,
    citySeed: options.citySeed ?? header.seed,
  };
}

function createSessionRuntime(
  options: CitySimSessionOptions,
  config: BalanceConfig,
): SessionRuntime {
  const rawTerrain = toSimTerrainView(options.terrain);
  const env = resolveSessionEnvDefaults(options);
  const terrain: SimTerrainView =
    options.coastal !== undefined ? { ...rawTerrain, coastal: options.coastal } : rawTerrain;
  const state = createInitialState(options, terrain, config);

  const rt: SessionRuntime = {
    terrain,
    climate: env.climate,
    coastal: env.coastal,
    citySeed: env.citySeed,
    config,
    clockOriginMs: options.clockOriginMs ?? null,
    creditHourlyTax: options.creditHourlyTax !== false,
    debitHourlyMaintenance: options.debitHourlyMaintenance !== false,
    getMatchedBorderPorts: options.getMatchedBorderPorts,
    matchedBorderPortsOverride: null,
    onLocalMailsChanged: options.onLocalMailsChanged,
    scheduler: null as unknown as SimScheduler,
    noticeStore: createStore<readonly CityNoticeItem[]>([]),
    nextNoticeId: 1,
    listeners: new Set(),
    pendingDirtyChunkIndices: new Set(),
    flashes: [],
    starFlashes: [],
    budgetEmojiEvents: [],
    knownBuildings: new Map(),
    dataView: { mode: 'none', serviceSubMode: 'police' },
    state,
    version: 1,
    listVersion: 1,
    zoneVersion: 1,
    lastHourlyPopulation: countCityTotalPopulation(state),
    populationDelta1h: 0,
    lastSimNowMs: null,
    subSecondRemainderMs: 0,
    perfNowOverride: null,
    frameMoney: createHourlyMoneyLedger(),
    wasMoneyNegative: state.money < 0,
    localNegMailSeq: 0,
    bankruptcyCheckSuspended: false,
    offlinePopXpHoursLeft: null,
    pendingHourTaxQueue: [],
    cachedStatic: null,
    cachedSnapshot: null,
    cachedSnapshotVersion: 0,
    cachedSnapshotSimNowMs: -1,
  };

  syncKnownBuildings(rt);
  attachSessionScheduler(rt, options);
  return rt;
}

function markAllRuntimeChunksDirty(rt: SessionRuntime): void {
  const total = CHUNKS_PER_AXIS * CHUNKS_PER_AXIS;
  for (let i = 0; i < total; i += 1) rt.pendingDirtyChunkIndices.add(i);
}

function applyLoadedSave(
  rt: SessionRuntime,
  save: CitySaveData,
  overrides?: CitySimMetaPatch,
): void {
  rt.state = restoreState(save, overrides?.level ?? rt.state.level, overrides, rt);
  rt.scheduler.initializeFromState(rt.state);
  rt.pendingHourTaxQueue.length = 0;
  rt.flashes.length = 0;
  rt.starFlashes.length = 0;
  rt.budgetEmojiEvents.length = 0;
  rt.subSecondRemainderMs = 0;
  rt.frameMoney = createHourlyMoneyLedger();
  rt.wasMoneyNegative = rt.state.money < 0;
  rt.lastHourlyPopulation = countCityTotalPopulation(rt.state);
  rt.populationDelta1h = 0;
  rt.zoneVersion += 1;
  syncKnownBuildings(rt);
  markAllRuntimeChunksDirty(rt);
  publishListChange(rt);
}

function triggerStarFlashesForIds(
  rt: SessionRuntime,
  buildingIds: Iterable<number>,
  simNowMs: number,
): void {
  const flashes = [...buildingIds]
    .flatMap((id) => rt.state.buildings.get(id) ?? [])
    .flatMap((b) => startStarUpgradeFlash(rt, b, simNowMs));
  if (flashes.length > 0) publishValueChange(rt, simNowMs);
}

function applyPublicServiceBudgetChange(
  rt: SessionRuntime,
  group: PublicServiceBudgetGroup,
  tier: PolicyTier,
  simNowMs?: number,
): SetPublicServiceBudgetResult {
  const result = setPublicServiceBudgetSim(rt.state, group, tier);
  const nowMs = simNowMs ?? rt.lastSimNowMs ?? 0;
  if (result.changed) {
    rt.budgetEmojiEvents.push({
      group,
      tier,
      triggeredAtMs: nowMs,
      expiresAtMs: nowMs + BUDGET_EMOJI_DURATION_MS,
    });
    publishListChange(rt, nowMs);
  }
  return result;
}

function createSessionQueryMethods(rt: SessionRuntime) {
  return {
    getBudgetByService: (): Readonly<BudgetByService> => ({ ...rt.state.budgetByService }),
    setPublicServiceBudget: (
      group: PublicServiceBudgetGroup,
      tier: PolicyTier,
      simNowMs?: number,
    ) => applyPublicServiceBudgetChange(rt, group, tier, simNowMs),
    getDataViewState: (): ActiveDataViewState => ({ ...rt.dataView }),
    setDataViewState(mode: DataViewMode, serviceSubMode?: ServiceViewSubMode) {
      const nextSub = serviceSubMode ?? rt.dataView.serviceSubMode;
      if (rt.dataView.mode === mode && rt.dataView.serviceSubMode === nextSub) return;
      rt.dataView = { mode, serviceSubMode: nextSub };
      publishValueChange(rt);
    },
    getSatisfactionSummary: () => computeCitySatisfactionBreakdown(rt.state, rt.config),
    getServiceCoverageSummary: () => ensureServiceCoverageFresh(rt.state, rt.config),
    getWasteStatus: () => computeWasteStatus(rt.state, rt.config),
    getDisconnectedFacilityIds: () => getDisconnectedFacilityIds(rt.state, rt.config),
    getFacilityDetail: (facilityId: number) =>
      buildFacilityInspectDetail(rt.state, rt.terrain, facilityId, rt.config),
    hitTestFacilityAtTile(tileIndex: number): SyncFacilityObject | null {
      if (tileIndex < 0 || tileIndex >= SIM_MAP_SIZE * SIM_MAP_SIZE) return null;
      const facId = rt.state.facilityGrid[tileIndex] ?? 0;
      const fac = facId > 0 ? rt.state.facilities.get(facId) : undefined;
      return fac ? { ...fac } : null;
    },
    getNotices: () => rt.noticeStore.get(),
    dismissNotice(noticeId: number) {
      const cur = rt.noticeStore.get();
      const next = cur.filter((item) => item.id !== noticeId);
      if (next.length !== cur.length) rt.noticeStore.set(next);
    },
  };
}

function applySessionRegionResult(
  rt: SessionRuntime,
  regionResult: RegionResultSummary,
  simNowMs?: number,
): boolean {
  if (regionResult.gameDate <= rt.state.tradeDelivered.latestDeliveredGameDate) {
    return false;
  }
  rt.state.tradeDelivered = applyDeliveredRegionResult(
    rt.state.tradeDelivered,
    regionResult,
    rt.config.demand.saleRateSmoothWindow,
  );
  const effectiveNowMs = simNowMs ?? resolveFallbackNowMs(rt);
  computeLocalMarket(rt.state, rt.config, { simNowMs: effectiveNowMs });
  computeDemandBars(rt.state, rt.terrain, rt.state.level, rt.config);
  publishListChange(rt, effectiveNowMs);
  return true;
}

function createSessionExtraMethods(rt: SessionRuntime) {
  return {
    diagnoseEmptyZoneTile: (tileIndex: number) =>
      diagnoseEmptyZoneTileSim(rt.state, rt.terrain, tileIndex, rt.config),
    triggerStarUpgradeFlashes(buildingIds: Iterable<number>, simNowMs?: number) {
      triggerStarFlashesForIds(rt, buildingIds, simNowMs ?? rt.lastSimNowMs ?? 0);
    },
    getTaxRates: () => ({ ...rt.state.taxByClass }),
    setTaxRate(cls: keyof TaxRateByClass, tier: PolicyTier) {
      if (rt.state.taxByClass[cls] === tier) return;
      rt.state.taxByClass[cls] = tier;
      publishListChange(rt);
    },
    ...createSessionQueryMethods(rt),
    setMatchedBorderPorts(ports: readonly ThroughRouteBorderPort[]) {
      rt.matchedBorderPortsOverride = ports.map((p) => ({ ...p }));
    },
    applyRegionResult: (regionResult: RegionResultSummary, simNowMs?: number) =>
      applySessionRegionResult(rt, regionResult, simNowMs),
    buildSyncSummaryReport: (matchedBorderPorts?: readonly ThroughRouteBorderPort[]) =>
      buildSyncSummaryReportFromState(
        rt.state,
        matchedBorderPorts ?? resolveMatchedBorderPorts(rt),
        rt.config,
      ),
    projectBuildingsForSync: (buildings: readonly SyncBuilding[]) =>
      projectBuildingsForSync(rt.state, buildings, rt.config),
    registerRealtimeStep: (name: string, run: SimStepHandler) => {
      rt.scheduler.registerRealtimeStep(name, run);
    },
    registerHourlyStep: (name: string, run: SimStepHandler) => {
      rt.scheduler.registerHourlyStep(name, run);
    },
    registerDailyStep: (hourSlot: number, name: string, run: SimStepHandler) => {
      rt.scheduler.registerDailyStep(hourSlot, name, run);
    },
  };
}

function applySyncMetaToRuntime(rt: SessionRuntime, patch: CitySimMetaPatch): void {
  const prevLevel = rt.state.level;
  const prevBankruptSince = rt.state.bankruptSince;
  applyMetaPatch(rt.state, patch, rt.config);
  const nowMs = patch.nowMs ?? resolveFallbackNowMs(rt);
  if (patch.money !== undefined) {
    trackMoneyNegativeTransition(rt, nowMs);
  }
  if (prevBankruptSince === null && rt.state.bankruptSince !== null) {
    if (
      appendUniqueLocalMail(
        rt.state,
        createBankruptcyProtectionLocalMail(rt.state.bankruptSince, nowMs),
      )
    ) {
      rt.onLocalMailsChanged?.();
    }
  }
  if (rt.state.level !== prevLevel) rt.listVersion += 1;
  publishValueChange(rt);
}

function commitOfflineCatchUpToRuntime(
  rt: SessionRuntime,
  departureSave: CitySaveData,
  events: readonly SimSchedulerEvent[],
  simNowMs: number,
) {
  const syncChanges = diffCatchUpSyncChanges(departureSave, rt.state, events, rt.config);
  const conversionCancels = listConversionCancelInputs(events);
  enforceTaxSplitLockIfNeeded(rt.state, rt.config);
  if (pruneStateLocalMails(rt.state, simNowMs) > 0) {
    rt.onLocalMailsChanged?.();
  }
  rt.scheduler.initializeFromState(rt.state);
  rt.pendingHourTaxQueue.length = 0;
  rt.lastSimNowMs = simNowMs;
  rt.subSecondRemainderMs = 0;
  rt.frameMoney = createHourlyMoneyLedger();
  rt.lastHourlyPopulation = countCityTotalPopulation(rt.state);
  rt.populationDelta1h = 0;
  rt.zoneVersion += 1;
  syncKnownBuildings(rt);
  markAllRuntimeChunksDirty(rt);
  publishListChange(rt, simNowMs);
  return { syncChanges, conversionCancels };
}

function skipOfflineCatchUpInRuntime(
  rt: SessionRuntime,
  departureSave: CitySaveData,
  targetSimTime: number,
  simNowMs: number,
): void {
  applyLoadedSave(rt, departureSave);
  rt.state.simTime = Math.max(rt.state.simTime, Math.trunc(targetSimTime));
  rt.scheduler.initializeFromState(rt.state);
  rt.pendingHourTaxQueue.length = 0;
  rt.lastSimNowMs = simNowMs;
  publishListChange(rt, simNowMs);
}

function createOfflineSessionMethods(rt: SessionRuntime) {
  return {
    setBankruptcyCheckSuspended(suspended: boolean) {
      rt.bankruptcyCheckSuspended = suspended;
    },
    evaluateBankruptcyNow(simNowMs: number): BankruptcyTransitionEvent {
      if (rt.bankruptcyCheckSuspended) return 'none';
      const ev = evaluateSessionBankruptcy(rt, simNowMs, 0);
      publishValueChange(rt, simNowMs);
      return ev;
    },
    setOfflinePopXpHourCap(hoursRemaining: number | null) {
      rt.offlinePopXpHoursLeft =
        hoursRemaining === null ? null : Math.max(0, Math.trunc(hoursRemaining));
    },
    createOfflineCatchUp: (target: OfflineCatchUpTarget) =>
      new OfflineCatchUp(rt.state, buildHourlyPipelineDeps(rt), target),
    commitOfflineCatchUp: (
      departureSave: CitySaveData,
      events: readonly SimSchedulerEvent[],
      simNowMs: number,
    ) => commitOfflineCatchUpToRuntime(rt, departureSave, events, simNowMs),
    skipOfflineCatchUpTo: (
      departureSave: CitySaveData,
      targetSimTime: number,
      simNowMs: number,
    ) => {
      skipOfflineCatchUpInRuntime(rt, departureSave, targetSimTime, simNowMs);
    },
  };
}

/** 创建驱动客户端模拟与渲染快照的城市模拟会话（4 ms 帧预算调度 + 整点模拟管道 + CTSV 存档）。 */
export function createCitySimSession(options: CitySimSessionOptions): CitySimSession {
  const config = options.config ?? BALANCE_CONFIG_V1;
  const rt = createSessionRuntime(options, config);

  return {
    noticeStore: rt.noticeStore,
    getState: () => rt.state,
    getTerrainView: () => rt.terrain,
    getClimate: () => rt.climate,
    isCoastal: () => rt.coastal,
    getConfig: () => rt.config,
    getVersion: () => rt.version,
    getGameClock: (simNowMs) => computeGameClock(simNowMs, rt.clockOriginMs ?? 0),
    loadSave: (save, overrides) => {
      applyLoadedSave(rt, save, overrides);
    },
    exportSave(saveSeq) {
      if (saveSeq !== undefined) rt.state.saveSeq = saveSeq;
      return snapshotCitySimState(rt.state);
    },
    syncMeta: (patch) => {
      applySyncMetaToRuntime(rt, patch);
    },
    setMoney(money) {
      if (rt.state.money === money) return;
      rt.state.money = money;
      trackMoneyNegativeTransition(rt, resolveFallbackNowMs(rt));
      publishValueChange(rt);
    },
    ...createOfflineSessionMethods(rt),
    stepFrame: (simNowMs, perfNowMs) => runStepFrame(rt, simNowMs, perfNowMs),
    markTilesDirty: (tiles) => recordDirtyTiles(rt, tiles),
    markAllChunksDirty: () => {
      markAllRuntimeChunksDirty(rt);
    },
    consumeDirtyChunks: () => drainDirtyChunks(rt),
    notifyStateMutated(dirtyTiles, simNowMs, mutateOptions) {
      if (dirtyTiles) recordDirtyTiles(rt, dirtyTiles);
      if (mutateOptions?.zoneChanged) rt.zoneVersion += 1;
      if (mutateOptions?.refreshDerived) {
        refreshFacilityDerivedFields(rt.state, rt.terrain, rt.config);
        enforceTaxSplitLockIfNeeded(rt.state, rt.config);
      }
      syncKnownBuildings(rt);
      publishListChange(rt, simNowMs);
    },
    getRenderSnapshot: (simNowMs) => buildRenderSnapshot(rt, simNowMs ?? rt.lastSimNowMs ?? 0),
    subscribe(listener) {
      rt.listeners.add(listener);
      return () => {
        rt.listeners.delete(listener);
      };
    },
    ...createSessionExtraMethods(rt),
  };
}
