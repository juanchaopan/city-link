/**
 * 离线收益卡片主控（B2 / B2a / B2b / B2c / B2d / B2e / B2f，无 Pixi 依赖）。
 *
 * 负责：
 * - 按 `ui-map.md` 第 2 节固定顺序排队出卡片（隐私 → 版本更新 → K1 → B2 → 必须改名 → B5 → 闪光）；
 * - 等没有浮层、没在画东西时再弹出卡片；只留最近一张离线记录，全零直接当作收下；
 * - 管理“收下”本地持久化防重、联网补报 `offline.collect`、资金解冻与 B2f 动效事件、以及飞完后触发 `claim_offline` 订阅授权；
 * - 接入 `RewardedAdController` 驱动翻倍与延长（含直接领取、等确认时收下变灰、并发 `AD_ALREADY_CONSUMED` 刷新状态）。
 */

import type { ErrorCode, OfflineClaimSummary } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, type BalanceConfig, computeOfflineExtendHours } from '@city-link/sim';
import { type GameClient, type GameClientError, toGameClientError } from '../net/game-client';
import type { NotifySubscribeController } from './notify-subscribe';
import {
  buildOfflineCardViewModel,
  computeOfflineClaimAmounts,
  type OfflineCardShakeFeedback,
  type OfflineCardTitleKind,
  type OfflineCardViewModel,
  type OfflineCollectFxEvent,
} from './offline-card-model';
import type { OfflineCatchUpUiState } from './offline-catch-up-runner';
import type { AdTriggerOutcome, RewardedAdController } from './rewarded-ad-controller';
import type { StartFlowStorage } from './start-flow-types';
import { createStore, type Store } from './store';
import { isAllZeroOfflineClaimSummary } from './sync-offline-settle';

export * from './offline-card-model';

const MAX_RECENT_COLLECTED_IDS = 32;
const IDLE_CATCH_UP: OfflineCatchUpUiState = { active: false, progress: 0, phase: 'idle' };

/** 服务端确认该离线记录编号已永久无效的错误码：直接移出待补报队列，避免死循环重试。 */
const PERMANENT_COLLECT_ERROR_CODES: ReadonlySet<ErrorCode> = new Set(['NOT_FOUND', 'BAD_REQUEST']);

/** 需转发给外层状态机处理的城市/会话/版本/维护错误码。 */
const FORWARDED_COLLECT_ERROR_CODES: ReadonlySet<ErrorCode> = new Set([
  'CITY_ENDED',
  'ACCOUNT_RESTRICTED',
  'CLIENT_OUTDATED',
  'CONFIG_OUTDATED',
  'SESSION_EXPIRED',
  'MAINTENANCE',
]);

/** 卡片出场排队与界面阻塞门控状态。 */
export interface OfflineCardGateState {
  readonly privacyActive: boolean;
  readonly updateOverlayActive: boolean;
  readonly cityEndedActive: boolean;
  readonly catchingUp: boolean;
  readonly hasBlockingUiOverlay: boolean;
  readonly isDrawingOnMap: boolean;
}

/** 面向主界面与单元 5 的离线流程只读快照。 */
export interface OfflineReturnSnapshot {
  /** B2a 进度条状态。 */
  readonly catchUp: OfflineCatchUpUiState;
  /** 补算中为 true：只能拖地图和缩放，建造/视图/地区/信封/我的城市置灰，点楼和工地无反应。 */
  readonly cityInteractionLocked: boolean;
  /** 卡片排队或展示期间禁止点地图。 */
  readonly mapInputBlocked: boolean;
  /** 当前可展示的离线收益卡片（B2/B2b/B2c/B2d/B2e）；被门控挡住或无卡片时为 null。 */
  readonly visibleCard: OfflineCardViewModel | null;
  /** 存在待出或正在展示的离线卡片。 */
  readonly hasQueuedCard: boolean;
  /** 最近一次点“收下”产生的 B2f 动效事件。 */
  readonly pendingCollectFx: OfflineCollectFxEvent | null;
}

export interface OfflineReturnControllerOptions {
  readonly cityId: string;
  readonly client: Pick<GameClient, 'collectOfflineClaim'>;
  readonly storage: StartFlowStorage;
  readonly adController: RewardedAdController;
  readonly notifySubscribe: NotifySubscribeController;
  readonly config?: BalanceConfig;
  readonly getIsOnline: () => boolean;
  readonly getCityLevel: () => number;
  readonly getLogicalMoney: () => number;
  readonly getFrozenDisplayMoney: () => number | null;
  readonly freezeDisplayMoney: (money: number) => void;
  readonly unfreezeDisplayMoney: () => void;
  readonly onFlashBuildings?: (buildingIds: readonly number[]) => void;
  readonly onCollected?: (claim: OfflineClaimSummary) => void;
  readonly onRefreshClaimState?: () => void;
  readonly onServerError?: (error: GameClientError) => void;
}

export type ReceiveOfflineClaimResult = 'shown_or_queued' | 'auto_collected' | 'ignored_duplicate';

export interface OfflineReturnController {
  readonly store: Store<OfflineReturnSnapshot>;
  getSnapshot(): OfflineReturnSnapshot;
  setCatchUpState(state: OfflineCatchUpUiState): void;
  setGateState(patch: Partial<OfflineCardGateState>): void;
  setHighlightBuildingIds(ids: readonly number[]): void;
  flushHighlightsIfNoCard(): void;
  receiveSyncClaim(
    claim: OfflineClaimSummary,
    titleKind: OfflineCardTitleKind,
  ): ReceiveOfflineClaimResult;
  receiveBootstrapClaim(claim: OfflineClaimSummary): ReceiveOfflineClaimResult;
  isClaimAlreadyCollected(claimId: string): boolean;
  triggerDouble(): Promise<AdTriggerOutcome | null>;
  triggerExtend(): Promise<AdTriggerOutcome | null>;
  applyExternalOfflineUpdate(event: {
    readonly targetId: string;
    readonly doubled?: boolean;
    readonly extended?: boolean;
  }): void;
  collect(): Promise<boolean>;
  notifyCollectFxFinished(): Promise<void>;
  acknowledgeCollectFx(eventId: number): void;
  flushPendingCollectReports(): Promise<void>;
  clearForSessionExit(): void;
  dispose(): void;
}

interface PersistedCollectState {
  readonly pendingReportIds: string[];
  readonly recentCollectedIds: string[];
}

interface ReturnRuntime {
  readonly options: OfflineReturnControllerOptions;
  readonly config: BalanceConfig;
  readonly storageKey: string;
  readonly store: Store<OfflineReturnSnapshot>;
  readonly unsubAd: () => void;
  catchUp: OfflineCatchUpUiState;
  gate: OfflineCardGateState;
  pendingClaim: OfflineClaimSummary | null;
  pendingTitleKind: OfflineCardTitleKind;
  confirmingAction: 'double' | 'extend' | null;
  readonly consumedActions: Set<'double' | 'extend'>;
  shakeFeedback: OfflineCardShakeFeedback | null;
  shakeNonce: number;
  highlightBuildingIds: number[];
  pendingCollectFx: OfflineCollectFxEvent | null;
  pendingSubscribeAfterFx: boolean;
  fxSeq: number;
  persisted: PersistedCollectState;
  flushingReports: boolean;
  disposed: boolean;
}

/** 构造按城市隔离的已收下离线记录存储键。 */
export function buildOfflineCollectedStorageKey(cityId: string): string {
  return `city-link:offline-collected:${cityId}`;
}

function loadPersistedCollectState(storage: StartFlowStorage, key: string): PersistedCollectState {
  const raw = storage.get(key);
  if (!raw) return { pendingReportIds: [], recentCollectedIds: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return { pendingReportIds: [], recentCollectedIds: [] };
    }
    const rec = parsed as Record<string, unknown>;
    const toStrings = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : [];
    return {
      pendingReportIds: toStrings(rec.pendingReportIds),
      recentCollectedIds: toStrings(rec.recentCollectedIds).slice(-MAX_RECENT_COLLECTED_IDS),
    };
  } catch {
    return { pendingReportIds: [], recentCollectedIds: [] };
  }
}

function savePersistedCollectState(rt: ReturnRuntime): void {
  const { pendingReportIds, recentCollectedIds } = rt.persisted;
  if (pendingReportIds.length === 0 && recentCollectedIds.length === 0) {
    rt.options.storage.remove(rt.storageKey);
    return;
  }
  rt.options.storage.set(rt.storageKey, JSON.stringify(rt.persisted));
}

function isLocallyCollected(rt: ReturnRuntime, claimId: string): boolean {
  return (
    rt.persisted.recentCollectedIds.includes(claimId) ||
    rt.persisted.pendingReportIds.includes(claimId)
  );
}

function markLocallyCollected(rt: ReturnRuntime, claimId: string): void {
  const nextPending = rt.persisted.pendingReportIds.includes(claimId)
    ? rt.persisted.pendingReportIds
    : [...rt.persisted.pendingReportIds, claimId];
  const nextRecent = [
    ...rt.persisted.recentCollectedIds.filter((id) => id !== claimId),
    claimId,
  ].slice(-MAX_RECENT_COLLECTED_IDS);
  rt.persisted = { pendingReportIds: nextPending, recentCollectedIds: nextRecent };
  savePersistedCollectState(rt);
}

function removePendingReportId(rt: ReturnRuntime, claimId: string): void {
  if (!rt.persisted.pendingReportIds.includes(claimId)) return;
  rt.persisted = {
    ...rt.persisted,
    pendingReportIds: rt.persisted.pendingReportIds.filter((id) => id !== claimId),
  };
  savePersistedCollectState(rt);
}

function isCardBlockedByGate(gate: OfflineCardGateState): boolean {
  return (
    gate.privacyActive ||
    gate.updateOverlayActive ||
    gate.cityEndedActive ||
    gate.catchingUp ||
    gate.hasBlockingUiOverlay ||
    gate.isDrawingOnMap
  );
}

function buildVisibleCard(rt: ReturnRuntime): OfflineCardViewModel | null {
  if (!rt.pendingClaim || isCardBlockedByGate(rt.gate)) return null;
  const opts = { isOnline: rt.options.getIsOnline(), cityLevel: rt.options.getCityLevel() };
  const runtime = rt.options.adController.getAdRuntime();
  return buildOfflineCardViewModel({
    claim: rt.pendingClaim,
    titleKind: rt.pendingTitleKind,
    doubleTouchpoint: rt.options.adController.getTouchpointState('double_offline', opts),
    extendTouchpoint: rt.options.adController.getTouchpointState('extend_offline', opts),
    doublePurposeEnabled: !runtime.disabledPurposes.includes('double_offline'),
    extendPurposeEnabled: !runtime.disabledPurposes.includes('extend_offline'),
    doubleDisabled: rt.consumedActions.has('double'),
    extendDisabled: rt.consumedActions.has('extend'),
    confirmingAction: rt.confirmingAction,
    shakeFeedback: rt.shakeFeedback,
    config: rt.config,
  });
}

function buildSnapshot(rt: ReturnRuntime): OfflineReturnSnapshot {
  const visibleCard = buildVisibleCard(rt);
  const hasQueuedCard = rt.pendingClaim !== null;
  const mapInputBlocked =
    visibleCard !== null ||
    rt.gate.privacyActive ||
    rt.gate.updateOverlayActive ||
    rt.gate.cityEndedActive;
  return {
    catchUp: rt.catchUp,
    cityInteractionLocked: rt.catchUp.active,
    mapInputBlocked,
    visibleCard,
    hasQueuedCard,
    pendingCollectFx: rt.pendingCollectFx,
  };
}

function publishSnapshot(rt: ReturnRuntime): void {
  if (rt.disposed) return;
  rt.store.set(buildSnapshot(rt));
}

function drainHighlightBuildings(rt: ReturnRuntime): number[] {
  const ids = rt.highlightBuildingIds.slice();
  rt.highlightBuildingIds = [];
  return ids;
}

function isReturnDisposed(rt: ReturnRuntime): boolean {
  return rt.disposed;
}

function handleCollectReportError(rt: ReturnRuntime, claimId: string, rawError: unknown): boolean {
  const err = toGameClientError(rawError);
  const code = err.code;
  if (code && PERMANENT_COLLECT_ERROR_CODES.has(code)) {
    removePendingReportId(rt, claimId);
    return true;
  }
  if (code === 'CITY_ENDED') {
    removePendingReportId(rt, claimId);
  }
  if (code && FORWARDED_COLLECT_ERROR_CODES.has(code)) {
    rt.options.onServerError?.(err);
  }
  // 断网、5xx 或致命/会话错误停止本轮补报，待下次联网或外层状态机接管。
  return false;
}

async function reportCollectToServer(rt: ReturnRuntime, claimId: string): Promise<boolean> {
  if (isReturnDisposed(rt) || !rt.options.getIsOnline()) return false;
  try {
    await rt.options.client.collectOfflineClaim({
      cityId: rt.options.cityId,
      offlineClaimId: claimId,
    });
    if (!isReturnDisposed(rt)) removePendingReportId(rt, claimId);
    return true;
  } catch (rawError) {
    if (isReturnDisposed(rt)) return false;
    return handleCollectReportError(rt, claimId, rawError);
  }
}

async function flushPendingReportsInRuntime(rt: ReturnRuntime): Promise<void> {
  if (isReturnDisposed(rt) || rt.flushingReports || !rt.options.getIsOnline()) return;
  const ids = rt.persisted.pendingReportIds.slice();
  if (ids.length === 0) return;
  rt.flushingReports = true;
  try {
    for (const id of ids) {
      if (isReturnDisposed(rt) || !rt.options.getIsOnline()) break;
      const shouldContinue = await reportCollectToServer(rt, id);
      if (!shouldContinue) break;
    }
  } finally {
    rt.flushingReports = false;
  }
}

function autoCollectZeroClaim(rt: ReturnRuntime, claimId: string): 'auto_collected' {
  rt.pendingClaim = null;
  rt.confirmingAction = null;
  rt.consumedActions.clear();
  rt.shakeFeedback = null;
  markLocallyCollected(rt, claimId);
  rt.options.unfreezeDisplayMoney();
  const flashIds = drainHighlightBuildings(rt);
  if (flashIds.length > 0) rt.options.onFlashBuildings?.(flashIds);
  publishSnapshot(rt);
  void flushPendingReportsInRuntime(rt);
  return 'auto_collected';
}

function mergeIncomingClaim(
  prev: OfflineClaimSummary | null,
  claim: OfflineClaimSummary,
): OfflineClaimSummary {
  const base = { ...claim, taxByClass: { ...claim.taxByClass } };
  if (prev?.id !== claim.id) return base;
  return {
    ...base,
    doubled: prev.doubled || claim.doubled,
    extended: prev.extended || claim.extended,
    extraHours: Math.max(prev.extraHours, claim.extraHours),
  };
}

function freezeDisplayForBootstrapIfNeeded(rt: ReturnRuntime, claim: OfflineClaimSummary): void {
  if (rt.options.getFrozenDisplayMoney() !== null) return;
  const net = computeOfflineClaimAmounts(claim, rt.config).netAmount;
  rt.options.freezeDisplayMoney(rt.options.getLogicalMoney() - net);
}

function applyReceivedClaimToRuntime(
  rt: ReturnRuntime,
  claim: OfflineClaimSummary,
  titleKind: OfflineCardTitleKind,
  isBootstrap: boolean,
): void {
  const sameClaim = rt.pendingClaim?.id === claim.id;
  if (!sameClaim) rt.consumedActions.clear();
  rt.pendingClaim = mergeIncomingClaim(rt.pendingClaim, claim);
  if (!sameClaim || !isBootstrap) rt.pendingTitleKind = titleKind;
  rt.shakeFeedback = null;
  if (isBootstrap) freezeDisplayForBootstrapIfNeeded(rt, claim);
  publishSnapshot(rt);
}

function receiveClaimInRuntime(
  rt: ReturnRuntime,
  claim: OfflineClaimSummary,
  titleKind: OfflineCardTitleKind,
  isBootstrap: boolean,
): ReceiveOfflineClaimResult {
  if (rt.disposed) return 'ignored_duplicate';
  if (isLocallyCollected(rt, claim.id)) {
    void flushPendingReportsInRuntime(rt);
    return 'ignored_duplicate';
  }
  if (isBootstrap && rt.pendingClaim && rt.pendingClaim.id !== claim.id) return 'ignored_duplicate';
  if (isAllZeroOfflineClaimSummary(claim)) return autoCollectZeroClaim(rt, claim.id);
  applyReceivedClaimToRuntime(rt, claim, titleKind, isBootstrap);
  return 'shown_or_queued';
}

function applyClaimBonusPatch(
  rt: ReturnRuntime,
  targetId: string,
  patch: { readonly doubled?: boolean; readonly extended?: boolean },
): void {
  const claim = rt.pendingClaim;
  if (claim?.id !== targetId) return;
  const nextExtraHours = patch.extended
    ? claim.extraHours > 0
      ? claim.extraHours
      : computeOfflineExtendHours(claim.toTime - claim.fromTime, claim.capHours, rt.config)
    : claim.extraHours;
  rt.pendingClaim = {
    ...claim,
    doubled: patch.doubled ? true : claim.doubled,
    extended: patch.extended ? true : claim.extended,
    extraHours: nextExtraHours,
  };
  publishSnapshot(rt);
}

function recordShakeFeedback(rt: ReturnRuntime, button: 'double' | 'extend'): void {
  rt.shakeNonce += 1;
  rt.shakeFeedback = { button, nonce: rt.shakeNonce };
  publishSnapshot(rt);
}

function canStartCardAdAction(
  rt: ReturnRuntime,
  action: 'double' | 'extend',
): OfflineClaimSummary | null {
  const claim = rt.pendingClaim;
  if (isReturnDisposed(rt) || !claim || rt.confirmingAction !== null) return null;
  if (rt.consumedActions.has(action)) return null;
  if (action === 'double' && claim.doubled) return null;
  if (action === 'extend' && claim.extended) return null;
  return claim;
}

function applyAdActionOutcome(
  rt: ReturnRuntime,
  action: 'double' | 'extend',
  claimId: string,
  outcome: AdTriggerOutcome,
): void {
  const patch = action === 'double' ? { doubled: true } : { extended: true };
  if (outcome.status === 'completed') {
    applyClaimBonusPatch(rt, claimId, patch);
  } else if (outcome.status === 'failed' && outcome.error.code === 'AD_ALREADY_CONSUMED') {
    // 另一设备可能已收下、已被新记录顶替、或已翻倍/延长；绝不伪造 ×2 印章与翻倍税额，
    // 先置灰当前按钮并请求权威状态刷新，由服务端返回的真实记录决定卡片状态。
    if (rt.pendingClaim?.id === claimId) {
      rt.consumedActions.add(action);
      publishSnapshot(rt);
    }
    rt.options.onRefreshClaimState?.();
  } else if (outcome.status !== 'city_ended') {
    recordShakeFeedback(rt, action);
  }
}

async function runCardAdAction(
  rt: ReturnRuntime,
  action: 'double' | 'extend',
): Promise<AdTriggerOutcome | null> {
  const claim = canStartCardAdAction(rt, action);
  if (!claim) return null;
  rt.confirmingAction = action;
  rt.shakeFeedback = null;
  publishSnapshot(rt);
  try {
    const outcome = await rt.options.adController.trigger({
      purpose: action === 'double' ? 'double_offline' : 'extend_offline',
      cityId: rt.options.cityId,
      targetId: claim.id,
      isOnline: rt.options.getIsOnline(),
      cityLevel: rt.options.getCityLevel(),
    });
    if (!isReturnDisposed(rt)) {
      applyAdActionOutcome(rt, action, claim.id, outcome);
    }
    return outcome;
  } finally {
    if (!isReturnDisposed(rt)) {
      rt.confirmingAction = null;
      publishSnapshot(rt);
    }
  }
}

async function collectCurrentClaim(rt: ReturnRuntime): Promise<boolean> {
  const claim = rt.pendingClaim;
  if (rt.disposed || !claim || rt.confirmingAction !== null) return false;
  const fromMoney = rt.options.getFrozenDisplayMoney() ?? rt.options.getLogicalMoney();
  const toMoney = rt.options.getLogicalMoney();
  const { netAmount } = computeOfflineClaimAmounts(claim, rt.config);
  const flashBuildingIds = drainHighlightBuildings(rt);

  rt.pendingClaim = null;
  rt.consumedActions.clear();
  rt.shakeFeedback = null;
  markLocallyCollected(rt, claim.id);
  rt.options.unfreezeDisplayMoney();
  rt.fxSeq += 1;
  rt.pendingCollectFx = {
    eventId: rt.fxSeq,
    claimId: claim.id,
    netAmount,
    shouldFlyCoins: netAmount > 0,
    fromMoney,
    toMoney,
    flashBuildingIds,
  };
  rt.pendingSubscribeAfterFx = true;
  if (flashBuildingIds.length > 0) {
    rt.options.onFlashBuildings?.(flashBuildingIds);
  }
  rt.options.onCollected?.(claim);
  publishSnapshot(rt);
  await reportCollectToServer(rt, claim.id);
  return true;
}

function createInitialRuntime(options: OfflineReturnControllerOptions): ReturnRuntime {
  const storageKey = buildOfflineCollectedStorageKey(options.cityId);
  const initialGate: OfflineCardGateState = {
    privacyActive: false,
    updateOverlayActive: false,
    cityEndedActive: false,
    catchingUp: false,
    hasBlockingUiOverlay: false,
    isDrawingOnMap: false,
  };
  const rt: ReturnRuntime = {
    options,
    config: options.config ?? BALANCE_CONFIG_V1,
    storageKey,
    store: createStore<OfflineReturnSnapshot>({
      catchUp: IDLE_CATCH_UP,
      cityInteractionLocked: false,
      mapInputBlocked: false,
      visibleCard: null,
      hasQueuedCard: false,
      pendingCollectFx: null,
    }),
    unsubAd: () => undefined,
    catchUp: IDLE_CATCH_UP,
    gate: initialGate,
    pendingClaim: null,
    pendingTitleKind: 'away',
    confirmingAction: null,
    consumedActions: new Set<'double' | 'extend'>(),
    shakeFeedback: null,
    shakeNonce: 0,
    highlightBuildingIds: [],
    pendingCollectFx: null,
    pendingSubscribeAfterFx: false,
    fxSeq: 0,
    persisted: loadPersistedCollectState(options.storage, storageKey),
    flushingReports: false,
    disposed: false,
  };
  (rt as { unsubAd: () => void }).unsubAd = options.adController.subscribe(() => {
    if (rt.pendingClaim) publishSnapshot(rt);
  });
  return rt;
}

function clearSessionExitInRuntime(rt: ReturnRuntime): void {
  rt.pendingClaim = null;
  rt.confirmingAction = null;
  rt.consumedActions.clear();
  rt.shakeFeedback = null;
  rt.highlightBuildingIds = [];
  rt.pendingCollectFx = null;
  rt.pendingSubscribeAfterFx = false;
  rt.options.unfreezeDisplayMoney();
  publishSnapshot(rt);
}

/** 创建离线收益卡片与排队控制器。 */
export function createOfflineReturnController(
  options: OfflineReturnControllerOptions,
): OfflineReturnController {
  const rt = createInitialRuntime(options);

  return {
    store: rt.store,
    getSnapshot: () => rt.store.get(),
    setCatchUpState(state) {
      rt.catchUp = state;
      rt.gate = { ...rt.gate, catchingUp: state.active };
      publishSnapshot(rt);
    },
    setGateState(patch) {
      rt.gate = { ...rt.gate, ...patch };
      publishSnapshot(rt);
    },
    setHighlightBuildingIds(ids) {
      rt.highlightBuildingIds = [...new Set([...rt.highlightBuildingIds, ...ids])].sort(
        (a, b) => a - b,
      );
    },
    flushHighlightsIfNoCard() {
      if (rt.pendingClaim !== null) return;
      const ids = drainHighlightBuildings(rt);
      if (ids.length > 0) rt.options.onFlashBuildings?.(ids);
    },
    receiveSyncClaim: (claim, titleKind) => receiveClaimInRuntime(rt, claim, titleKind, false),
    receiveBootstrapClaim: (claim) => receiveClaimInRuntime(rt, claim, 'away', true),
    isClaimAlreadyCollected: (claimId) => isLocallyCollected(rt, claimId),
    triggerDouble: () => runCardAdAction(rt, 'double'),
    triggerExtend: () => runCardAdAction(rt, 'extend'),
    applyExternalOfflineUpdate: (event) => {
      applyClaimBonusPatch(rt, event.targetId, event);
    },
    collect: () => collectCurrentClaim(rt),
    async notifyCollectFxFinished() {
      if (isReturnDisposed(rt) || !rt.pendingSubscribeAfterFx) return;
      rt.pendingSubscribeAfterFx = false;
      await rt.options.notifySubscribe.triggerSubscribe('claim_offline');
    },
    acknowledgeCollectFx(eventId) {
      if (rt.pendingCollectFx?.eventId !== eventId) return;
      rt.pendingCollectFx = null;
      publishSnapshot(rt);
    },
    flushPendingCollectReports: () => flushPendingReportsInRuntime(rt),
    clearForSessionExit: () => {
      clearSessionExitInRuntime(rt);
    },
    dispose() {
      rt.disposed = true;
      rt.unsubAd();
    },
  };
}
