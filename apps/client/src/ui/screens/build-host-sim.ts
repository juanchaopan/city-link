/** 每帧推进模拟，把结果送到地图、顶栏和同步队列。 */

import {
  canCityLevelUp,
  type CitySimState,
  getHourlyLedgerEntryNet,
  getNonActiveBuildingsCache,
} from '@city-link/sim';
import type { BuildSyncSink } from '../../game/build-controller';
import { estimateCancelRefund } from '../../game/cancel-refund-preview';
import type { CitySimSession, ReadonlyRoadRenderSnapshot } from '../../game/city-sim-bridge';
import type { SatisfactionTier } from '../../game/start-flow';
import { listConversionCancelInputs } from '../../game/step-sync-input';
import { type BuildHostRuntime, clearActiveBubble, showToastMessage } from './build-host-runtime';
import { simSatisfactionTierToUi } from './zone-icons';

const PROGRESS_RING_REFRESH_INTERVAL_MS = 500;

type SimStepResult = ReturnType<CitySimSession['stepFrame']>;

/** 顶栏要更新的部分；没变的不写。 */
interface HudDelta {
  readonly moneyFen?: number;
  readonly population?: number;
  readonly satisfactionTier?: SatisfactionTier;
  readonly xp?: number;
  readonly xpTotal?: number;
  readonly canLevelUp?: boolean;
  readonly netIncomeNegative?: boolean;
}

/** 根据最新小时账本推导净收入是否为负；无账本时保持回退值。 */
export function resolveSimNetIncomeNegative(state: CitySimState, fallback: boolean): boolean {
  const latest = state.recentHourlyLedger.at(-1);
  return latest ? getHourlyLedgerEntryNet(latest) < 0 : fallback;
}

function hasNonEmptySimSnapshot(snap: ReadonlyRoadRenderSnapshot): boolean {
  const { rails, transitLines } = snap.transport.lists;
  const objectLists = [
    snap.roads,
    snap.facilities,
    snap.buildings,
    snap.constructions,
    snap.completionFlashes,
    snap.starUpgradeFlashes,
    rails,
    transitLines,
  ];
  return (
    objectLists.some(({ length }) => length > 0) ||
    snap.clearedForestTiles > 0 ||
    snap.zoneVersion > 1
  );
}

/** 有变化时把模拟快照交给地图；空城第一次有东西以前不交，第一次交时整张图都画。 */
export function syncSimSnapshotToMap(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
): void {
  if (!rt.mapView) return;
  const dirtyChunks = rt.simSession.consumeDirtyChunks();
  if (!rt.syncedNonEmptySim) {
    if (!hasNonEmptySimSnapshot(simSnap)) return;
    rt.syncedNonEmptySim = true;
    rt.lastSyncedSimVersion = simSnap.version;
    rt.mapView.setSimSnapshot(simSnap);
    return;
  }
  if (dirtyChunks.length === 0 && simSnap.version === rt.lastSyncedSimVersion) return;
  rt.lastSyncedSimVersion = simSnap.version;
  if (dirtyChunks.length > 0) rt.mapView.setSimSnapshot(simSnap, dirtyChunks);
  else rt.mapView.refreshRoadOverlay(simSnap);
}

function hasInitialXpMismatch(
  cityState: BuildHostRuntime['cityState'],
  simSnap: ReadonlyRoadRenderSnapshot,
  canLevelUp: boolean,
): boolean {
  const stateXpTotal = cityState.city.xpTotal ?? cityState.city.xp;
  return (
    simSnap.xp !== cityState.city.xp ||
    stateXpTotal !== simSnap.xpTotal ||
    cityState.canLevelUp !== canLevelUp
  );
}

function collectXpHudDelta(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
  needsInitialSync: boolean,
): Pick<HudDelta, 'xp' | 'xpTotal' | 'canLevelUp'> {
  const canLevelUp = canCityLevelUp(simSnap.level, simSnap.xpTotal, rt.simSession.getConfig());
  const simChanged =
    simSnap.xp !== rt.lastKnownSimXp ||
    simSnap.xpTotal !== rt.lastKnownSimXpTotal ||
    canLevelUp !== rt.lastKnownSimCanLevelUp;
  if (
    !simChanged &&
    !(needsInitialSync && hasInitialXpMismatch(rt.cityState, simSnap, canLevelUp))
  ) {
    return {};
  }
  rt.lastKnownSimXp = simSnap.xp;
  rt.lastKnownSimXpTotal = simSnap.xpTotal;
  rt.lastKnownSimCanLevelUp = canLevelUp;
  return { xp: simSnap.xp, xpTotal: simSnap.xpTotal, canLevelUp };
}

function collectNetIncomeHudDelta(
  rt: BuildHostRuntime,
  needsInitialSync: boolean,
): Pick<HudDelta, 'netIncomeNegative'> {
  const simState = rt.simSession.getState();
  const netIncomeNegative = resolveSimNetIncomeNegative(simState, rt.lastKnownSimNetIncomeNegative);
  const initialDiff =
    needsInitialSync &&
    simState.recentHourlyLedger.length > 0 &&
    netIncomeNegative !== rt.cityState.netIncomeNegative;
  if (netIncomeNegative === rt.lastKnownSimNetIncomeNegative && !initialDiff) {
    return {};
  }
  rt.lastKnownSimNetIncomeNegative = netIncomeNegative;
  return { netIncomeNegative };
}

function collectEconomyHudDelta(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
): Pick<HudDelta, 'xp' | 'xpTotal' | 'canLevelUp' | 'netIncomeNegative'> {
  const needsInitialSync = !rt.frozenSim && !rt.initialLiveEconomySynced;
  const xpDelta = collectXpHudDelta(rt, simSnap, needsInitialSync);
  const netDelta = collectNetIncomeHudDelta(rt, needsInitialSync);
  if (needsInitialSync) rt.initialLiveEconomySynced = true;
  return { ...xpDelta, ...netDelta };
}

function collectHudDelta(rt: BuildHostRuntime, simSnap: ReadonlyRoadRenderSnapshot): HudDelta {
  const isMoneyChanged = simSnap.money !== rt.lastKnownSimMoney;
  rt.lastKnownSimMoney = simSnap.money;

  const population = simSnap.populationSummary.totalPopulation;
  const satisfactionTier = simSatisfactionTierToUi(simSnap.averageSatisfactionTier);
  const needsInitialLiveSync =
    !rt.frozenSim &&
    !rt.initialLivePopSynced &&
    simSnap.buildings.length > 0 &&
    rt.cityState.population === 0;
  const isPopulationChanged =
    population !== rt.lastKnownSimPopulation ||
    satisfactionTier !== rt.lastKnownSimSatisfaction ||
    needsInitialLiveSync;
  if (isPopulationChanged) {
    rt.lastKnownSimPopulation = population;
    rt.lastKnownSimSatisfaction = satisfactionTier;
    rt.initialLivePopSynced = true;
  }
  return {
    ...(isMoneyChanged ? { moneyFen: simSnap.money } : {}),
    ...(isPopulationChanged ? { population, satisfactionTier } : {}),
    ...collectEconomyHudDelta(rt, simSnap),
  };
}

function isCityDisplayMoneyFrozen(state: BuildHostRuntime['cityState']): boolean {
  if (state.displayMoneyFrozen) return true;
  return (
    state.displayMoney !== undefined &&
    state.logicalMoney !== undefined &&
    state.displayMoney !== state.logicalMoney
  );
}

/** 把资金、人口、满意度、经验与净收入方向的变化记进城市状态，返回变了哪些。 */
export function absorbHudDelta(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
): HudDelta {
  const delta = collectHudDelta(rt, simSnap);
  const { moneyFen, xp, xpTotal, ...rest } = delta;
  const frozen = isCityDisplayMoneyFrozen(rt.cityState);
  const money =
    moneyFen === undefined
      ? {}
      : frozen
        ? { logicalMoney: moneyFen }
        : { money: moneyFen, displayMoney: moneyFen, logicalMoney: moneyFen };
  const city =
    xp === undefined && xpTotal === undefined
      ? {}
      : {
          city: {
            ...rt.cityState.city,
            ...(xp === undefined ? {} : { xp }),
            ...(xpTotal === undefined ? {} : { xpTotal }),
          },
        };
  rt.cityState = { ...rt.cityState, ...money, ...city, ...rest };
  return delta;
}

function enqueueHourlyAccruals(syncSink: BuildSyncSink, stepRes: SimStepResult): boolean {
  const { hourlyTaxDelta, hourlyMaintenanceDelta, hourlyXpDelta } = stepRes;
  if (hourlyTaxDelta) {
    if (syncSink.recordLocalTaxAccrual) {
      syncSink.recordLocalTaxAccrual(hourlyTaxDelta);
    } else {
      syncSink.enqueueLocalChanges({
        moneyDelta: hourlyTaxDelta.moneyDelta,
        taxReportedByClass: hourlyTaxDelta.taxByClass,
      });
    }
  }
  if (hourlyMaintenanceDelta) {
    if (syncSink.recordLocalMaintenanceAccrual) {
      syncSink.recordLocalMaintenanceAccrual(hourlyMaintenanceDelta);
    } else {
      syncSink.enqueueLocalChanges({
        moneyDelta: hourlyMaintenanceDelta.moneyDelta,
        expenseReported: hourlyMaintenanceDelta.expenseReported,
      });
    }
  }
  if (hourlyXpDelta > 0) {
    if (syncSink.recordLocalXpAccrual) {
      syncSink.recordLocalXpAccrual(hourlyXpDelta);
    } else {
      syncSink.enqueueLocalChanges({ xpDelta: hourlyXpDelta });
    }
  }
  return Boolean(hourlyTaxDelta ?? hourlyMaintenanceDelta) || hourlyXpDelta > 0;
}

function enqueueStepSyncUpdates(rt: BuildHostRuntime, stepRes: SimStepResult): void {
  if (!rt.syncSink) return;
  const hadAccrual = enqueueHourlyAccruals(rt.syncSink, stepRes);
  const cancelInputs = listConversionCancelInputs(stepRes.events);
  for (const input of cancelInputs) rt.syncSink.enqueueLocalChanges(input);
  if (stepRes.syncChanges) {
    rt.syncSink.enqueueLocalChanges({ changes: stepRes.syncChanges });
  }
  if (hadAccrual || cancelInputs.length > 0 || stepRes.syncChanges) {
    rt.syncSink.saveManager?.markDirty();
  }
}

function refreshProgressRingsIfDue(rt: BuildHostRuntime, nowMs: number): void {
  const { autoBuild, vacating } = getNonActiveBuildingsCache(rt.simSession.getState());
  if (autoBuild.length === 0 && vacating.length === 0) return;
  if (nowMs - rt.lastProgressRingRefreshMs < PROGRESS_RING_REFRESH_INTERVAL_MS) return;
  rt.lastProgressRingRefreshMs = nowMs;
  rt.mapView?.refreshRoadOverlay(rt.simSession.getRenderSnapshot(nowMs));
}

/** 推进一帧后城里有变化；`hasStepped` 表示过了一个游戏小时或一天。 */
type SimChangedListener = (simSnap: ReadonlyRoadRenderSnapshot, hasStepped: boolean) => void;

function hasGameTimeStepped({ tick }: SimStepResult): boolean {
  return tick.hourlyStepsRun > 0 || tick.dailyStepsRun > 0;
}

/** 有事件，或者完工闪光还亮着、刚刚灭掉时，地图上的叠加层要重画。 */
function needsOverlayRefresh(rt: BuildHostRuntime, stepRes: SimStepResult): boolean {
  const flashJustEnded = rt.hadActiveFlashes && !stepRes.hasActiveFlashes;
  rt.hadActiveFlashes = stepRes.hasActiveFlashes;
  return (
    stepRes.events.length > 0 ||
    stepRes.hasActiveFlashes ||
    flashJustEnded ||
    hasGameTimeStepped(stepRes)
  );
}

function applyStepToMap(
  rt: BuildHostRuntime,
  nowMs: number,
  stepRes: SimStepResult,
  onSimChanged: SimChangedListener,
): void {
  const needsRefresh = needsOverlayRefresh(rt, stepRes);
  const pendingChunks = rt.simSession.consumeDirtyChunks();
  const dirtyChunks = pendingChunks.length > 0 ? pendingChunks : stepRes.dirtyChunks;
  if (dirtyChunks.length === 0 && !needsRefresh) {
    refreshProgressRingsIfDue(rt, nowMs);
    return;
  }
  const simSnap = rt.simSession.getRenderSnapshot(nowMs);
  rt.lastSyncedSimVersion = simSnap.version;
  rt.lastProgressRingRefreshMs = nowMs;
  if (dirtyChunks.length > 0) rt.mapView?.setSimSnapshot(simSnap, dirtyChunks);
  else rt.mapView?.refreshRoadOverlay(simSnap);
  onSimChanged(simSnap, hasGameTimeStepped(stepRes));
}

/** 推进一帧模拟；画面定格、城还是空的或离线补算中时不推进。 */
export function stepSimForFrame(
  rt: BuildHostRuntime,
  nowMs: number,
  onSimChanged: SimChangedListener,
): void {
  const locked = (rt as Partial<BuildHostRuntime>).cityState?.cityInteractionLocked ?? false;
  if (rt.frozenSim || !rt.syncedNonEmptySim || locked) return;
  rt.inStepFrame = true;
  let stepRes: SimStepResult;
  try {
    stepRes = rt.simSession.stepFrame(nowMs);
  } finally {
    rt.inStepFrame = false;
  }
  enqueueStepSyncUpdates(rt, stepRes);
  const latestNotice = stepRes.demolitionNotices.at(-1);
  if (latestNotice) {
    showToastMessage(rt, latestNotice.message);
    rt.simSession.dismissNotice(latestNotice.id);
  }
  applyStepToMap(rt, nowMs, stepRes, onSimChanged);
}

/** 工地气泡跟着时间走；完工后关掉。 */
export function updateConstructionBubble(rt: BuildHostRuntime, nowMs: number): void {
  const construction = rt.activeBubble?.construction;
  if (!construction) return;
  const c = rt.simSession.getState().constructions.get(construction.id);
  if (!c || nowMs >= c.finishAt) {
    clearActiveBubble(rt);
    return;
  }
  const totalMs = Math.max(1, c.finishAt - c.startedAt);
  construction.content.updateProgress({
    progress: Math.min(1, Math.max(0, nowMs - c.startedAt) / totalMs),
    remainingMs: Math.max(0, c.finishAt - nowMs),
    estimatedCancelRefund: estimateCancelRefund(rt.simSession, c, nowMs),
  });
}
