/** 每帧推进模拟，把结果送到地图、顶栏和同步队列。 */

import { getNonActiveBuildingsCache } from '@city-link/sim';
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
  };
}

/** 把资金、人口和满意度的变化记进城市状态，返回变了哪些。 */
export function absorbHudDelta(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
): HudDelta {
  const delta = collectHudDelta(rt, simSnap);
  const { moneyFen, ...population } = delta;
  const money =
    moneyFen === undefined
      ? {}
      : { money: moneyFen, displayMoney: moneyFen, logicalMoney: moneyFen };
  rt.cityState = { ...rt.cityState, ...money, ...population };
  return delta;
}

function enqueueHourlyAccruals(syncSink: BuildSyncSink, stepRes: SimStepResult): boolean {
  const { hourlyTaxDelta, hourlyMaintenanceDelta } = stepRes;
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
  return Boolean(hourlyTaxDelta ?? hourlyMaintenanceDelta);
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

/** 推进一帧模拟；画面定格或城还是空的时不推进。 */
export function stepSimForFrame(
  rt: BuildHostRuntime,
  nowMs: number,
  onSimChanged: SimChangedListener,
): void {
  if (rt.frozenSim || !rt.syncedNonEmptySim) return;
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
