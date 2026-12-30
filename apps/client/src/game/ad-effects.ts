/**
 * 激励视频已确认结果的本城落地逻辑（无 Pixi / DOM / wx 依赖）：
 * - 按 `seq` 正式入账资金、推进 `creditsApplied` 防重，并按 `libs/sim` 规则计算超保底经验；
 * - 扣减工地 `finishAt` 并将变更写入同步队列，若 `finishAt <= nowMs` 立即推进完工与闪光。
 */

import type { PendingCredit } from '@city-link/protocol';
import { capDisplayXp, computeCreditXp, updateXpLevelMilestones } from '@city-link/sim';
import type { CitySimSession } from './city-sim-types';
import type { SyncController } from './sync-controller';

export interface ApplyAdCreditsParams {
  readonly credits: readonly PendingCredit[];
  readonly cityId: string;
  readonly session: CitySimSession;
  readonly syncController: SyncController;
  readonly appliedXpSeqs: Set<number>;
  readonly nowMs: number;
}

export interface ApplyAdCreditsResult {
  readonly moneyAdded: number;
  readonly xpAdded: number;
}

function applySingleCreditXp(
  credit: PendingCredit,
  session: CitySimSession,
  syncController: SyncController,
  nowMs: number,
): number {
  const state = session.getState();
  const config = session.getConfig();
  const moneyXp = computeCreditXp(credit, state.level, config);
  if (moneyXp <= 0) return 0;
  state.xpTotal += moneyXp;
  state.xp = capDisplayXp(state.xpTotal, state.level, config);
  state.xpLevelAt = updateXpLevelMilestones(state.xpLevelAt, state.xpTotal, nowMs, config);
  syncController.recordLocalXpAccrual(moneyXp);
  return moneyXp;
}

/**
 * 为已计入资金的入账记录统一按 `computeCreditXp` 换算经验并在下次同步上报；
 * 每条 `seq` 最多计一次，避免同步响应与激励视频双路径重复累加。
 */
export function applyCreditsXpOnly(params: ApplyAdCreditsParams): number {
  const { credits, cityId, session, syncController, appliedXpSeqs, nowMs } = params;
  const sorted = [...credits].sort((a, b) => a.seq - b.seq);
  let xpAdded = 0;
  for (const credit of sorted) {
    if (credit.cityId !== undefined && credit.cityId !== cityId) continue;
    if (appliedXpSeqs.has(credit.seq)) continue;
    appliedXpSeqs.add(credit.seq);
    xpAdded += applySingleCreditXp(credit, session, syncController, nowMs);
  }
  if (xpAdded > 0) {
    session.notifyStateMutated(undefined, nowMs);
  }
  return xpAdded;
}

/**
 * 将已确认的入账记录按 `seq` 应用到在用城市：
 * - 资金经 `syncController.applyExternalCredit` 防重入账并更新 `creditsApplied` 水位线；
 * - 经验仅对单条 `seq` 计一次，避免 `city.sync` 与 `adController` 双路径重复累加。
 */
export function applyAdCreditsToSession(params: ApplyAdCreditsParams): ApplyAdCreditsResult {
  const { credits, cityId, session, syncController, appliedXpSeqs, nowMs } = params;
  const sorted = [...credits].sort((a, b) => a.seq - b.seq);
  const state = session.getState();
  const prevSessionSeq = state.creditsApplied;
  let moneyAdded = 0;
  let xpAdded = 0;

  for (const credit of sorted) {
    if (credit.cityId !== undefined && credit.cityId !== cityId) continue;
    const added = syncController.applyExternalCredit(credit, true);
    moneyAdded += added;
    const shouldGrantXp =
      !appliedXpSeqs.has(credit.seq) && (added > 0 || credit.seq > prevSessionSeq);
    if (shouldGrantXp) {
      appliedXpSeqs.add(credit.seq);
      xpAdded += applySingleCreditXp(credit, session, syncController, nowMs);
    }
  }

  const snap = syncController.getStatus();
  state.creditsApplied = Math.max(state.creditsApplied, snap.creditsApplied);
  if (state.money !== snap.money) {
    session.setMoney(snap.money);
  }
  if (xpAdded > 0) {
    session.notifyStateMutated(undefined, nowMs);
  }
  return { moneyAdded, xpAdded };
}

export interface ApplyConstructionSpeedupParams {
  readonly targetId: string;
  readonly speedupSec: number;
  readonly session: CitySimSession;
  readonly syncController?: Pick<SyncController, 'enqueueLocalChanges' | 'saveManager'> | null;
  readonly nowMs: number;
}

export interface ApplyConstructionSpeedupResult {
  readonly applied: boolean;
  readonly completed: boolean;
  readonly constructionId?: number;
  readonly nextFinishAt?: number;
}

function updateConstructingTargetFinishAt(
  session: CitySimSession,
  objectId: number,
  nextFinishAt: number,
): void {
  const state = session.getState();
  const facility = state.facilities.get(objectId);
  if (facility && (facility.status === 'constructing' || facility.status === 'upgrading')) {
    facility.finishAt = nextFinishAt;
  }
  const line = state.transitLines.get(objectId);
  if (line?.status === 'constructing') {
    line.finishAt = nextFinishAt;
  }
}

function findSpeedupTargetSite(session: CitySimSession, targetId: string, speedupSec: number) {
  const constructionId = Number(targetId);
  if (!Number.isInteger(constructionId) || constructionId <= 0 || speedupSec <= 0) {
    return null;
  }
  const site = session.getState().constructions.get(constructionId);
  if (!site || site.kind === 'demolish') return null;
  return { constructionId, site };
}

/**
 * 将已确认的工地加速扣减到本地 `construction.finishAt` 并入队同步：
 * - 扣减后 `finishAt <= nowMs` 时立刻调用 `stepFrame(nowMs)` 推进完工与金色完工闪光；
 * - 扣减后仍在建时立即发出快照更新，驱动 D8 工地气泡刷新剩余时间与进度条。
 */
export function applyConstructionSpeedupToSession(
  params: ApplyConstructionSpeedupParams,
): ApplyConstructionSpeedupResult {
  const { targetId, speedupSec, session, syncController, nowMs } = params;
  const target = findSpeedupTargetSite(session, targetId, speedupSec);
  if (!target) return { applied: false, completed: false };

  const { constructionId, site } = target;
  const nextFinishAt = Math.max(site.startedAt, site.finishAt - Math.trunc(speedupSec) * 1_000);
  site.finishAt = nextFinishAt;
  updateConstructingTargetFinishAt(session, site.objectId, nextFinishAt);

  syncController?.enqueueLocalChanges({ changes: { constructionsUpsert: [{ ...site }] } });
  syncController?.saveManager.markDirty();

  if (nextFinishAt <= nowMs) {
    const stepRes = session.stepFrame(nowMs);
    if (stepRes.syncChanges) syncController?.enqueueLocalChanges({ changes: stepRes.syncChanges });
    return { applied: true, completed: true, constructionId, nextFinishAt };
  }

  session.notifyStateMutated(undefined, nowMs);
  return { applied: true, completed: false, constructionId, nextFinishAt };
}
