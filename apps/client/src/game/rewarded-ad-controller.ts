/**
 * 统一激励视频与直接领取控制器（无 Pixi / DOM / wx 依赖）：
 * - 统一管理全部 7 种用途的触发、防连点锁、退路/SSV 确认与 B6b 直接领取降级；
 * - 维护 B6a “到账中”纯内存态：服务端确认入账前严禁写入余额/存档，严禁影响建造扣款与破产红线；
 * - 暴露 `onSyncAdResults` 供同步循环接入，在 SSV 模式下支持同步提前带回结果短路成功。
 */

import type {
  AdBeginResult,
  AdCompleteResult,
  AdFreeClaimResult,
  AdGrantPurpose,
  AdRuntime,
  AdStatusResult,
  ExecutedAdResult,
  MailItem,
  PendingCredit,
  SlotPreviewResult,
} from '@city-link/protocol';
import { getDefaultFreeGrantLimits, getVideoMoneyFloor } from '@city-link/sim';
import {
  formatUserFacingError,
  type GameClient,
  type GameClientError,
  toGameClientError,
} from '../net/game-client';

/** SSV 等待回调确认的默认轻查间隔（毫秒）。 */
export const DEFAULT_SSV_POLL_INTERVAL_MS = 2_500;

/** SSV 等待回调确认的默认最大轻查次数。 */
export const DEFAULT_SSV_MAX_POLLS = 3;

/** SSV 等待回调确认的总时间窗口上限（毫秒）。 */
export const DEFAULT_SSV_WINDOW_MS = 10_000;

/** 窄广告请求参数（与 `platform/types.ts` 结构兼容，避免 `game` 层依赖 `platform`）。 */
export interface RewardedVideoAdRequest {
  readonly adGrantId: string;
  readonly playerId: string;
  readonly purpose: AdGrantPurpose;
}

/** 广告不可用原因。 */
export type RewardedVideoAdUnavailableReason =
  'no_unit_id' | 'sdk_too_old' | 'load_failed' | 'show_failed';

/** 单次激励视频播放结果。 */
export type RewardedVideoAdPlayOutcome =
  | { readonly status: 'completed' }
  | { readonly status: 'dismissed' }
  | { readonly status: 'unavailable'; readonly reason: RewardedVideoAdUnavailableReason };

/** 与平台层解耦的窄广告端口接口（由 `app.ts` 直接注入 `platform`）。 */
export interface RewardedVideoAdPort {
  isRewardedVideoAdConfigured(): boolean;
  showRewardedVideoAd(options: RewardedVideoAdRequest): Promise<RewardedVideoAdPlayOutcome>;
}

/** 控制器所需的最小网络客户端接口。 */
export type AdClient = Pick<GameClient, 'adBegin' | 'adComplete' | 'adFreeClaim' | 'adStatus'>;

/** 触点按钮当前展示模式。 */
export type AdTouchpointMode = 'video' | 'free_claim' | 'disabled';

/** 触点按钮禁用原因。 */
export type AdTouchpointDisabledReason =
  'offline' | 'purpose_disabled' | 'limit_reached' | 'free_disabled' | 'busy';

/** 任意激励视频触点的只读按钮视图状态。 */
export interface AdTouchpointViewState {
  readonly purpose: AdGrantPurpose;
  readonly mode: AdTouchpointMode;
  readonly busy: boolean;
  readonly remaining?: number;
  readonly limit?: number;
  readonly videoMoneyAmount?: number;
  readonly disabledReason?: AdTouchpointDisabledReason;
}

/** B6a “到账中”资金动效阶段（纯内存，不计入可花余额与红线）。 */
export type PendingAdMoneyPhase = 'pending' | 'credited' | 'faded_out';

/** B6a “到账中”纯内存状态。 */
export interface PendingAdMoneyState {
  readonly adGrantId: string;
  readonly amount: number;
  readonly startedAtMs: number;
  readonly phase: PendingAdMoneyPhase;
}

/** 工地加速确认事件。 */
export interface AdSpeedupAppliedEvent {
  readonly adGrantId?: string;
  readonly freeGrantId?: string;
  readonly targetId: string;
  readonly speedupSec: number;
}

/** 离线收益翻倍或延长确认事件。 */
export interface AdOfflineUpdatedEvent {
  readonly targetId: string;
  readonly doubled?: boolean;
  readonly extended?: boolean;
}

/** 触发激励视频或直接领取的入参。 */
export interface AdTriggerInput {
  readonly purpose: AdGrantPurpose;
  readonly cityId?: string;
  readonly targetId?: string;
  readonly isOnline: boolean;
  readonly cityLevel?: number;
}

/** 统一触发结果。 */
export type AdTriggerOutcome =
  | {
      readonly status: 'completed';
      readonly mode: 'video' | 'free_claim';
      readonly purpose: AdGrantPurpose;
      readonly targetId: string;
      readonly adGrantId?: string;
      readonly freeGrantId?: string;
      readonly credit?: PendingCredit;
      readonly extraCredit?: PendingCredit;
      readonly speedupSec?: number;
      readonly slotPreview?: SlotPreviewResult;
      readonly mail?: MailItem;
      readonly mailVersion?: number;
      readonly offlineDoubled?: boolean;
      readonly offlineExtended?: boolean;
      readonly cityEndEnqueued?: boolean;
    }
  | { readonly status: 'dismissed'; readonly purpose: AdGrantPurpose }
  | {
      readonly status: 'unavailable';
      readonly purpose: AdGrantPurpose;
      readonly reason: RewardedVideoAdUnavailableReason;
    }
  | { readonly status: 'busy'; readonly purpose: AdGrantPurpose }
  | {
      readonly status: 'disabled';
      readonly purpose: AdGrantPurpose;
      readonly reason: Exclude<AdTouchpointDisabledReason, 'busy'>;
    }
  | {
      readonly status: 'pending_timeout';
      readonly purpose: AdGrantPurpose;
      readonly adGrantId: string;
    }
  | { readonly status: 'city_ended'; readonly purpose: AdGrantPurpose }
  | {
      readonly status: 'failed';
      readonly purpose: AdGrantPurpose;
      readonly error: GameClientError;
      readonly userMessage: string;
    };

export interface RewardedAdControllerOptions {
  readonly client: AdClient;
  readonly adPort: RewardedVideoAdPort;
  readonly getPlayerId: () => string | null;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout?: (handle: unknown) => void;
  readonly ssvPollIntervalMs?: number;
  readonly ssvMaxPolls?: number;
  readonly ssvWindowMs?: number;
  readonly initialAdRuntime?: AdRuntime;
  readonly onApplyCredits?: (credits: readonly PendingCredit[]) => void;
  readonly onSpeedupApplied?: (event: AdSpeedupAppliedEvent) => void;
  readonly onSlotPreviewUpdated?: (slotPreview: SlotPreviewResult) => void;
  readonly onMailUpdated?: (mail: MailItem, mailVersion?: number) => void;
  readonly onOfflineUpdated?: (event: AdOfflineUpdatedEvent) => void;
  readonly onCityEndEnqueued?: (cityId: string) => void;
  readonly onCityEnded?: (error?: GameClientError) => void;
  readonly onSessionExpired?: (error: GameClientError) => void;
  readonly onMaintenance?: (error: GameClientError) => void;
}

/** 统一激励视频控制器接口（供所有已有画面触点及后续 #38 / #39 复用）。 */
export interface RewardedAdController {
  updateAdRuntime(runtime: AdRuntime | undefined): void;
  setAdTemporarilyUnavailable(unavailable: boolean): void;
  isVideoAdAvailable(): boolean;
  getAdRuntime(): AdRuntime;
  getTouchpointState(
    purpose: AdGrantPurpose,
    opts: { readonly isOnline: boolean; readonly cityLevel?: number },
  ): AdTouchpointViewState;
  getPendingMoney(): PendingAdMoneyState | null;
  clearPendingMoney(): void;
  isBusy(): boolean;
  isPlayingVideo(): boolean;
  subscribe(listener: () => void): () => void;
  trigger(input: AdTriggerInput): Promise<AdTriggerOutcome>;
  notifyCityEnded(): void;
  abortInFlight(): void;
  dispose(): void;
  onSyncAdResults(
    adResults: readonly ExecutedAdResult[],
    newCredits?: readonly PendingCredit[],
    adRuntime?: AdRuntime,
  ): void;
}

type ExecutionPayload = AdCompleteResult | AdFreeClaimResult | AdStatusResult;

interface ActiveSsvWait {
  readonly adGrantId: string;
  readonly purpose: AdGrantPurpose;
  readonly targetId: string;
  syncMatch: {
    readonly adResult: ExecutedAdResult;
    readonly credit?: PendingCredit;
  } | null;
  wake?: () => void;
}

interface ControllerRuntime {
  readonly options: RewardedAdControllerOptions;
  readonly now: () => number;
  readonly customSleep?: (ms: number) => Promise<void>;
  readonly scheduleTimeout: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout: (handle: unknown) => void;
  readonly ssvPollIntervalMs: number;
  readonly ssvMaxPolls: number;
  readonly ssvWindowMs: number;
  adRuntime: AdRuntime;
  adTemporarilyUnavailable: boolean;
  pendingMoney: PendingAdMoneyState | null;
  inFlightPurpose: AdGrantPurpose | null;
  playingVideo: boolean;
  flightToken: number;
  disposed: boolean;
  cityEndedDuringFlight: boolean;
  activeSsvWait: ActiveSsvWait | null;
  readonly appliedAdGrantIds: Set<string>;
  readonly listeners: Set<() => void>;
}

const DEFAULT_FREE_GRANT_LIMITS: Readonly<Record<string, number>> = getDefaultFreeGrantLimits();

function defaultScheduleTimeout(fn: () => void, ms: number): unknown {
  return setTimeout(fn, ms);
}

function defaultCancelTimeout(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

function createDefaultAdRuntime(): AdRuntime {
  return {
    adMode: 'fallback',
    freeGrantEnabled: true,
    freeGrantRemaining: { ...DEFAULT_FREE_GRANT_LIMITS },
    freeGrantLimits: { ...DEFAULT_FREE_GRANT_LIMITS },
    disabledPurposes: [],
  };
}

function cloneAdRuntime(runtime: AdRuntime): AdRuntime {
  return {
    adMode: runtime.adMode,
    freeGrantEnabled: runtime.freeGrantEnabled,
    freeGrantRemaining: { ...runtime.freeGrantRemaining },
    freeGrantLimits: { ...runtime.freeGrantLimits },
    ...(runtime.videoMoneyAmount !== undefined
      ? { videoMoneyAmount: runtime.videoMoneyAmount }
      : {}),
    disabledPurposes: [...runtime.disabledPurposes],
  };
}

function emitChange(rt: ControllerRuntime): void {
  for (const listener of rt.listeners) {
    listener();
  }
}

function resolveVideoMoneyDisplayAmount(rt: ControllerRuntime, cityLevel?: number): number {
  return rt.adRuntime.videoMoneyAmount ?? getVideoMoneyFloor(cityLevel ?? 1);
}

function getDailyQuota(
  rt: ControllerRuntime,
  purpose: AdGrantPurpose,
): { readonly remaining?: number; readonly limit?: number } {
  if (purpose === 'end_city') return {};
  const limit = rt.adRuntime.freeGrantLimits[purpose] ?? DEFAULT_FREE_GRANT_LIMITS[purpose] ?? 0;
  const remaining = rt.adRuntime.freeGrantRemaining[purpose] ?? limit;
  return { remaining, limit };
}

function isVideoAdAvailableInRuntime(rt: ControllerRuntime): boolean {
  return rt.options.adPort.isRewardedVideoAdConfigured() && !rt.adTemporarilyUnavailable;
}

function canUseFreeClaim(rt: ControllerRuntime, purpose: AdGrantPurpose): boolean {
  if (purpose === 'end_city') return true;
  if (!rt.adRuntime.freeGrantEnabled) return false;
  const { remaining } = getDailyQuota(rt, purpose);
  return (remaining ?? 0) > 0;
}

function buildTouchpointView(
  purpose: AdGrantPurpose,
  mode: AdTouchpointMode,
  busy: boolean,
  extra: {
    readonly remaining?: number;
    readonly limit?: number;
    readonly videoMoneyAmount?: number;
    readonly disabledReason?: AdTouchpointDisabledReason;
  },
): AdTouchpointViewState {
  return {
    purpose,
    mode,
    busy,
    ...(extra.remaining !== undefined ? { remaining: extra.remaining } : {}),
    ...(extra.limit !== undefined ? { limit: extra.limit } : {}),
    ...(extra.videoMoneyAmount !== undefined ? { videoMoneyAmount: extra.videoMoneyAmount } : {}),
    ...(extra.disabledReason !== undefined ? { disabledReason: extra.disabledReason } : {}),
  };
}

function resolveAvailableTouchpointMode(
  rt: ControllerRuntime,
  purpose: AdGrantPurpose,
  remaining: number | undefined,
): { readonly mode: AdTouchpointMode; readonly disabledReason?: AdTouchpointDisabledReason } {
  if (isVideoAdAvailableInRuntime(rt)) {
    const blockedByFallbackLimit =
      rt.adRuntime.adMode === 'fallback' && purpose !== 'end_city' && (remaining ?? 0) <= 0;
    return blockedByFallbackLimit
      ? { mode: 'disabled', disabledReason: 'limit_reached' }
      : { mode: 'video' };
  }
  if (purpose === 'end_city') return { mode: 'free_claim' };
  if (!rt.adRuntime.freeGrantEnabled) {
    return { mode: 'disabled', disabledReason: 'free_disabled' };
  }
  if ((remaining ?? 0) <= 0) {
    return { mode: 'disabled', disabledReason: 'limit_reached' };
  }
  return { mode: 'free_claim' };
}

function computeTouchpointState(
  rt: ControllerRuntime,
  purpose: AdGrantPurpose,
  opts: { readonly isOnline: boolean; readonly cityLevel?: number },
): AdTouchpointViewState {
  const { remaining, limit } = getDailyQuota(rt, purpose);
  const videoMoneyAmount =
    purpose === 'video_money' ? resolveVideoMoneyDisplayAmount(rt, opts.cityLevel) : undefined;
  const base = { remaining, limit, videoMoneyAmount };

  if (!opts.isOnline) {
    return buildTouchpointView(purpose, 'disabled', false, { ...base, disabledReason: 'offline' });
  }
  if (rt.adRuntime.disabledPurposes.includes(purpose)) {
    return buildTouchpointView(purpose, 'disabled', false, {
      ...base,
      disabledReason: 'purpose_disabled',
    });
  }
  if (rt.inFlightPurpose !== null) {
    return buildTouchpointView(purpose, 'disabled', rt.inFlightPurpose === purpose, {
      ...base,
      disabledReason: 'busy',
    });
  }
  const resolved = resolveAvailableTouchpointMode(rt, purpose, remaining);
  return buildTouchpointView(purpose, resolved.mode, false, {
    ...base,
    disabledReason: resolved.disabledReason,
  });
}

function collectSortedCredits(
  credit?: PendingCredit,
  extraCredit?: PendingCredit,
): PendingCredit[] {
  const list: PendingCredit[] = [];
  if (credit) list.push(credit);
  if (extraCredit && extraCredit.id !== credit?.id) list.push(extraCredit);
  return list.sort((a, b) => a.seq - b.seq);
}

function setPendingMoney(rt: ControllerRuntime, next: PendingAdMoneyState | null): void {
  rt.pendingMoney = next;
  emitChange(rt);
}

function markPendingMoneyCredited(
  rt: ControllerRuntime,
  adGrantId: string,
  confirmedAmount?: number,
): void {
  if (rt.pendingMoney?.adGrantId !== adGrantId) return;
  setPendingMoney(rt, {
    ...rt.pendingMoney,
    amount: confirmedAmount ?? rt.pendingMoney.amount,
    phase: 'credited',
  });
}

function fadeOutPendingMoney(rt: ControllerRuntime, adGrantId: string): void {
  if (rt.pendingMoney?.adGrantId !== adGrantId) return;
  rt.pendingMoney = { ...rt.pendingMoney, phase: 'faded_out' };
  emitChange(rt);
  rt.pendingMoney = null;
  emitChange(rt);
}

function isCityEndedFlagSet(rt: ControllerRuntime): boolean {
  return rt.cityEndedDuringFlight;
}

function isAborted(rt: ControllerRuntime, token: number): boolean {
  return rt.disposed || rt.flightToken !== token;
}

function getSsvSyncMatch(wait: ActiveSsvWait): ActiveSsvWait['syncMatch'] {
  return wait.syncMatch;
}

function abortInFlightRuntime(rt: ControllerRuntime, notifyListeners: boolean): void {
  rt.flightToken += 1;
  rt.inFlightPurpose = null;
  rt.playingVideo = false;
  rt.cityEndedDuringFlight = false;
  rt.pendingMoney = null;
  const wait = rt.activeSsvWait;
  rt.activeSsvWait = null;
  wait?.wake?.();
  if (notifyListeners && !rt.disposed) {
    emitChange(rt);
  }
}

function applySpeedupFromPayload(
  rt: ControllerRuntime,
  payload: ExecutionPayload,
  ids: { readonly adGrantId?: string; readonly freeGrantId?: string },
  alreadyApplied: boolean,
): void {
  if (alreadyApplied || payload.speedupSec === undefined || payload.speedupSec <= 0) return;
  rt.options.onSpeedupApplied?.({
    ...(ids.adGrantId !== undefined ? { adGrantId: ids.adGrantId } : {}),
    ...(ids.freeGrantId !== undefined ? { freeGrantId: ids.freeGrantId } : {}),
    targetId: payload.targetId,
    speedupSec: payload.speedupSec,
  });
}

function notifyOfflineUpdateFromPayload(rt: ControllerRuntime, payload: ExecutionPayload): void {
  if (payload.offlineDoubled !== true && payload.offlineExtended !== true) return;
  rt.options.onOfflineUpdated?.({
    targetId: payload.targetId,
    ...(payload.offlineDoubled !== undefined ? { doubled: payload.offlineDoubled } : {}),
    ...(payload.offlineExtended !== undefined ? { extended: payload.offlineExtended } : {}),
  });
}

function applyDomainEffectsFromPayload(
  rt: ControllerRuntime,
  payload: ExecutionPayload,
  alreadyApplied: boolean,
): void {
  if (payload.slotPreview !== undefined) {
    rt.options.onSlotPreviewUpdated?.(payload.slotPreview);
  }
  if (payload.mail !== undefined) {
    rt.options.onMailUpdated?.(payload.mail, payload.mailVersion);
  }
  if (alreadyApplied) return;
  notifyOfflineUpdateFromPayload(rt, payload);
  if (payload.cityEndEnqueued === true) {
    rt.options.onCityEndEnqueued?.(payload.targetId);
  }
}

function applyExecutionPayload(
  rt: ControllerRuntime,
  payload: ExecutionPayload,
  ids: { readonly adGrantId?: string; readonly freeGrantId?: string },
): void {
  const credits = collectSortedCredits(payload.credit, payload.extraCredit);
  if (credits.length > 0) {
    rt.options.onApplyCredits?.(credits);
  }
  const grantKey = ids.adGrantId ?? ids.freeGrantId;
  const alreadyApplied = grantKey !== undefined && rt.appliedAdGrantIds.has(grantKey);
  if (grantKey !== undefined) {
    rt.appliedAdGrantIds.add(grantKey);
  }
  applySpeedupFromPayload(rt, payload, ids, alreadyApplied);
  applyDomainEffectsFromPayload(rt, payload, alreadyApplied);
  rt.adRuntime = cloneAdRuntime(payload.adRuntime);
  emitChange(rt);
}

function pickCompletedRewardFields(
  payload: ExecutionPayload,
): Partial<Extract<AdTriggerOutcome, { readonly status: 'completed' }>> {
  return {
    ...(payload.credit !== undefined ? { credit: payload.credit } : {}),
    ...(payload.extraCredit !== undefined ? { extraCredit: payload.extraCredit } : {}),
    ...(payload.speedupSec !== undefined ? { speedupSec: payload.speedupSec } : {}),
    ...(payload.slotPreview !== undefined ? { slotPreview: payload.slotPreview } : {}),
  };
}

function pickCompletedStateFields(
  payload: ExecutionPayload,
): Partial<Extract<AdTriggerOutcome, { readonly status: 'completed' }>> {
  return {
    ...(payload.mail !== undefined ? { mail: payload.mail } : {}),
    ...(payload.mailVersion !== undefined ? { mailVersion: payload.mailVersion } : {}),
    ...(payload.offlineDoubled !== undefined ? { offlineDoubled: payload.offlineDoubled } : {}),
    ...(payload.offlineExtended !== undefined ? { offlineExtended: payload.offlineExtended } : {}),
    ...(payload.cityEndEnqueued !== undefined ? { cityEndEnqueued: payload.cityEndEnqueued } : {}),
  };
}

function buildCompletedOutcome(
  mode: 'video' | 'free_claim',
  payload: ExecutionPayload,
  ids: { readonly adGrantId?: string; readonly freeGrantId?: string },
): AdTriggerOutcome {
  return {
    status: 'completed',
    mode,
    purpose: payload.purpose,
    targetId: payload.targetId,
    ...(ids.adGrantId !== undefined ? { adGrantId: ids.adGrantId } : {}),
    ...(ids.freeGrantId !== undefined ? { freeGrantId: ids.freeGrantId } : {}),
    ...pickCompletedRewardFields(payload),
    ...pickCompletedStateFields(payload),
  };
}

function handleCityEndedDuringFlow(
  rt: ControllerRuntime,
  purpose: AdGrantPurpose,
  error?: GameClientError,
): AdTriggerOutcome {
  if (rt.pendingMoney !== null) {
    setPendingMoney(rt, null);
  }
  rt.options.onCityEnded?.(error);
  return { status: 'city_ended', purpose };
}

function handleClientError(
  rt: ControllerRuntime,
  purpose: AdGrantPurpose,
  rawError: unknown,
): AdTriggerOutcome {
  const err = toGameClientError(rawError);
  if (err.code === 'CITY_ENDED') {
    return handleCityEndedDuringFlow(rt, purpose, err);
  }
  if (rt.pendingMoney !== null) {
    setPendingMoney(rt, null);
  }
  if (err.code === 'SESSION_EXPIRED') {
    rt.options.onSessionExpired?.(err);
  } else if (err.code === 'MAINTENANCE') {
    rt.options.onMaintenance?.(err);
  } else if (err.code === 'AD_LIMIT_REACHED' && purpose !== 'end_city') {
    rt.adRuntime = {
      ...cloneAdRuntime(rt.adRuntime),
      freeGrantRemaining: { ...rt.adRuntime.freeGrantRemaining, [purpose]: 0 },
    };
    emitChange(rt);
  }
  return {
    status: 'failed',
    purpose,
    error: err,
    userMessage: formatUserFacingError(err),
  };
}

async function executeFreeClaim(
  rt: ControllerRuntime,
  input: AdTriggerInput,
  token: number,
): Promise<AdTriggerOutcome> {
  const res = await rt.options.client.adFreeClaim({
    purpose: input.purpose,
    ...(input.cityId !== undefined ? { cityId: input.cityId } : {}),
    ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
  });
  if (isAborted(rt, token)) return { status: 'dismissed', purpose: input.purpose };
  if (isCityEndedFlagSet(rt)) {
    return handleCityEndedDuringFlow(rt, input.purpose);
  }
  applyExecutionPayload(rt, res, { freeGrantId: res.freeGrantId });
  return buildCompletedOutcome('free_claim', res, { freeGrantId: res.freeGrantId });
}

function sleepWithWake(rt: ControllerRuntime, wait: ActiveSsvWait, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let hasTimer = false;
    let timerHandle: unknown = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (wait.wake === finish) wait.wake = undefined;
      if (hasTimer) {
        hasTimer = false;
        rt.cancelTimeout(timerHandle);
      }
      resolve();
    };
    wait.wake = finish;
    if (rt.customSleep) {
      void rt.customSleep(ms).then(finish, finish);
      return;
    }
    const handle = rt.scheduleTimeout(() => {
      hasTimer = false;
      finish();
    }, ms);
    if (wait.wake === finish) {
      timerHandle = handle;
      hasTimer = true;
    }
  });
}

function pickSsvSyncPurposeFlags(
  purpose: AdGrantPurpose,
): Partial<Extract<AdTriggerOutcome, { readonly status: 'completed' }>> {
  if (purpose === 'double_offline') return { offlineDoubled: true };
  if (purpose === 'extend_offline') return { offlineExtended: true };
  if (purpose === 'end_city') return { cityEndEnqueued: true };
  return {};
}

function buildSsvSyncMatchOutcome(wait: ActiveSsvWait): AdTriggerOutcome {
  const match = wait.syncMatch;
  return {
    status: 'completed',
    mode: 'video',
    purpose: wait.purpose,
    targetId: match?.adResult.targetId ?? wait.targetId,
    adGrantId: wait.adGrantId,
    ...(match?.credit !== undefined ? { credit: match.credit } : {}),
    ...(match?.adResult.speedupSec !== undefined ? { speedupSec: match.adResult.speedupSec } : {}),
    ...pickSsvSyncPurposeFlags(wait.purpose),
  };
}

function finishExecutedVideoGrant(
  rt: ControllerRuntime,
  payload: AdCompleteResult | AdStatusResult,
): AdTriggerOutcome {
  applyExecutionPayload(rt, payload, { adGrantId: payload.adGrantId });
  markPendingMoneyCredited(rt, payload.adGrantId, payload.credit?.amount);
  return buildCompletedOutcome('video', payload, { adGrantId: payload.adGrantId });
}

function checkSsvInterrupt(
  rt: ControllerRuntime,
  wait: ActiveSsvWait,
  token: number,
): AdTriggerOutcome | null {
  if (isAborted(rt, token)) return { status: 'dismissed', purpose: wait.purpose };
  if (isCityEndedFlagSet(rt)) return handleCityEndedDuringFlow(rt, wait.purpose);
  if (getSsvSyncMatch(wait) !== null) return buildSsvSyncMatchOutcome(wait);
  return null;
}

async function runSingleSsvPoll(
  rt: ControllerRuntime,
  wait: ActiveSsvWait,
  delayMs: number,
  token: number,
): Promise<{ readonly outcome?: AdTriggerOutcome; readonly stop?: boolean }> {
  await sleepWithWake(rt, wait, delayMs);
  const interrupted = checkSsvInterrupt(rt, wait, token);
  if (interrupted) return { outcome: interrupted };

  const statusRes = await rt.options.client.adStatus(wait.adGrantId);
  if (isAborted(rt, token)) return { outcome: { status: 'dismissed', purpose: wait.purpose } };
  if (isCityEndedFlagSet(rt)) return { outcome: handleCityEndedDuringFlow(rt, wait.purpose) };
  if (statusRes.status === 'executed') {
    return { outcome: finishExecutedVideoGrant(rt, statusRes) };
  }
  rt.adRuntime = cloneAdRuntime(statusRes.adRuntime);
  emitChange(rt);
  if (getSsvSyncMatch(wait) !== null) return { outcome: buildSsvSyncMatchOutcome(wait) };
  return { stop: statusRes.status === 'expired' };
}

async function pollSsvUntilSettled(
  rt: ControllerRuntime,
  wait: ActiveSsvWait,
  startedAtMs: number,
  token: number,
): Promise<AdTriggerOutcome> {
  for (let attempt = 0; attempt < rt.ssvMaxPolls; attempt += 1) {
    const interrupted = checkSsvInterrupt(rt, wait, token);
    if (interrupted) return interrupted;

    const remainingWindowMs = Math.max(0, rt.ssvWindowMs - (rt.now() - startedAtMs));
    if (remainingWindowMs <= 0) break;

    const step = await runSingleSsvPoll(
      rt,
      wait,
      Math.min(rt.ssvPollIntervalMs, remainingWindowMs),
      token,
    );
    if (step.outcome) return step.outcome;
    if (step.stop) break;
  }

  const interrupted = checkSsvInterrupt(rt, wait, token);
  if (interrupted) return interrupted;
  fadeOutPendingMoney(rt, wait.adGrantId);
  return { status: 'pending_timeout', purpose: wait.purpose, adGrantId: wait.adGrantId };
}

async function completeAndAwaitConfirmation(
  rt: ControllerRuntime,
  wait: ActiveSsvWait,
  startedAtMs: number,
  token: number,
): Promise<AdTriggerOutcome> {
  try {
    const initialRes = await rt.options.client.adComplete(wait.adGrantId);
    if (isAborted(rt, token)) return { status: 'dismissed', purpose: wait.purpose };
    if (isCityEndedFlagSet(rt)) return handleCityEndedDuringFlow(rt, wait.purpose);
    if (initialRes.status === 'executed') {
      return finishExecutedVideoGrant(rt, initialRes);
    }
    rt.adRuntime = cloneAdRuntime(initialRes.adRuntime);
    emitChange(rt);
    if (getSsvSyncMatch(wait) !== null) return buildSsvSyncMatchOutcome(wait);
    return await pollSsvUntilSettled(rt, wait, startedAtMs, token);
  } catch (error) {
    const interrupted = checkSsvInterrupt(rt, wait, token);
    if (interrupted) return interrupted;
    throw error;
  }
}

function applyBeginMetadata(rt: ControllerRuntime, begin: AdBeginResult): void {
  rt.adRuntime = {
    ...cloneAdRuntime(rt.adRuntime),
    adMode: begin.adMode,
    freeGrantRemaining: { ...begin.freeGrantRemaining },
    ...(begin.videoMoneyAmount !== undefined ? { videoMoneyAmount: begin.videoMoneyAmount } : {}),
  };
  emitChange(rt);
}

async function handleVideoCompleted(
  rt: ControllerRuntime,
  begin: AdBeginResult,
  wait: ActiveSsvWait,
  input: AdTriggerInput,
  token: number,
): Promise<AdTriggerOutcome> {
  const startedAtMs = rt.now();
  const earlyMatch = getSsvSyncMatch(wait);
  if (earlyMatch !== null) {
    if (input.purpose === 'video_money') {
      setPendingMoney(rt, {
        adGrantId: begin.adGrantId,
        amount:
          earlyMatch.credit?.amount ??
          begin.videoMoneyAmount ??
          resolveVideoMoneyDisplayAmount(rt, input.cityLevel),
        startedAtMs,
        phase: 'credited',
      });
    }
    return buildSsvSyncMatchOutcome(wait);
  }
  if (input.purpose === 'video_money') {
    setPendingMoney(rt, {
      adGrantId: begin.adGrantId,
      amount: begin.videoMoneyAmount ?? resolveVideoMoneyDisplayAmount(rt, input.cityLevel),
      startedAtMs,
      phase: 'pending',
    });
  }
  return completeAndAwaitConfirmation(rt, wait, startedAtMs, token);
}

async function resolveVideoPlayOutcome(
  rt: ControllerRuntime,
  params: {
    readonly begin: AdBeginResult;
    readonly wait: ActiveSsvWait;
    readonly input: AdTriggerInput;
    readonly playOutcome: RewardedVideoAdPlayOutcome;
    readonly token: number;
  },
): Promise<AdTriggerOutcome> {
  const { begin, wait, input, playOutcome, token } = params;
  if (playOutcome.status === 'dismissed') {
    return { status: 'dismissed', purpose: input.purpose };
  }
  if (playOutcome.status === 'unavailable') {
    rt.adTemporarilyUnavailable = true;
    emitChange(rt);
    if (canUseFreeClaim(rt, input.purpose)) {
      return executeFreeClaim(rt, input, token);
    }
    return { status: 'unavailable', purpose: input.purpose, reason: playOutcome.reason };
  }
  return handleVideoCompleted(rt, begin, wait, input, token);
}

async function executeVideoFlow(
  rt: ControllerRuntime,
  input: AdTriggerInput,
  token: number,
): Promise<AdTriggerOutcome> {
  const begin = await rt.options.client.adBegin({
    purpose: input.purpose,
    ...(input.cityId !== undefined ? { cityId: input.cityId } : {}),
    ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
  });
  if (isAborted(rt, token)) return { status: 'dismissed', purpose: input.purpose };
  applyBeginMetadata(rt, begin);
  if (isCityEndedFlagSet(rt)) return handleCityEndedDuringFlow(rt, input.purpose);

  const wait: ActiveSsvWait = {
    adGrantId: begin.adGrantId,
    purpose: begin.purpose,
    targetId: begin.targetId,
    syncMatch: null,
  };
  rt.activeSsvWait = wait;
  try {
    rt.playingVideo = true;
    let playOutcome: RewardedVideoAdPlayOutcome;
    try {
      playOutcome = await rt.options.adPort.showRewardedVideoAd({
        adGrantId: begin.adGrantId,
        playerId: rt.options.getPlayerId() ?? '',
        purpose: input.purpose,
      });
    } finally {
      if (rt.flightToken === token) {
        rt.playingVideo = false;
      }
    }
    if (isAborted(rt, token)) return { status: 'dismissed', purpose: input.purpose };
    if (isCityEndedFlagSet(rt)) return handleCityEndedDuringFlow(rt, input.purpose);
    return await resolveVideoPlayOutcome(rt, { begin, wait, input, playOutcome, token });
  } finally {
    wait.wake = undefined;
    if (rt.activeSsvWait === wait) rt.activeSsvWait = null;
  }
}

function validateTriggerPreconditions(
  rt: ControllerRuntime,
  input: AdTriggerInput,
): AdTriggerOutcome | null {
  if (rt.disposed) {
    return { status: 'dismissed', purpose: input.purpose };
  }
  if (rt.inFlightPurpose !== null) {
    return { status: 'busy', purpose: input.purpose };
  }
  const state = computeTouchpointState(rt, input.purpose, {
    isOnline: input.isOnline,
    cityLevel: input.cityLevel,
  });
  if (state.mode === 'disabled' && state.disabledReason && state.disabledReason !== 'busy') {
    return { status: 'disabled', purpose: input.purpose, reason: state.disabledReason };
  }
  return null;
}

async function triggerAdFlow(
  rt: ControllerRuntime,
  input: AdTriggerInput,
): Promise<AdTriggerOutcome> {
  const precheckError = validateTriggerPreconditions(rt, input);
  if (precheckError) return precheckError;

  const token = ++rt.flightToken;
  rt.inFlightPurpose = input.purpose;
  rt.cityEndedDuringFlight = false;
  emitChange(rt);

  try {
    if (!isVideoAdAvailableInRuntime(rt)) {
      return await executeFreeClaim(rt, input, token);
    }
    return await executeVideoFlow(rt, input, token);
  } catch (error) {
    if (isAborted(rt, token)) {
      return { status: 'dismissed', purpose: input.purpose };
    }
    return handleClientError(rt, input.purpose, error);
  } finally {
    if (rt.flightToken === token) {
      rt.inFlightPurpose = null;
      rt.cityEndedDuringFlight = false;
      if (!rt.disposed) emitChange(rt);
    }
  }
}

function findMatchingCredit(
  item: ExecutedAdResult,
  credits: readonly PendingCredit[],
): PendingCredit | undefined {
  if (item.creditSeq !== undefined) {
    const bySeq = credits.find((c) => c.seq === item.creditSeq);
    if (bySeq) return bySeq;
  }
  return credits.find((c) => c.sourceId === item.adGrantId);
}

function applySyncDomainEffect(rt: ControllerRuntime, item: ExecutedAdResult): void {
  if (item.speedupSec !== undefined && item.speedupSec > 0) {
    rt.options.onSpeedupApplied?.({
      adGrantId: item.adGrantId,
      targetId: item.targetId,
      speedupSec: item.speedupSec,
    });
  }
  if (item.purpose === 'double_offline') {
    rt.options.onOfflineUpdated?.({ targetId: item.targetId, doubled: true });
  } else if (item.purpose === 'extend_offline') {
    rt.options.onOfflineUpdated?.({ targetId: item.targetId, extended: true });
  } else if (item.purpose === 'end_city') {
    rt.options.onCityEndEnqueued?.(item.targetId);
  }
}

function applySingleSyncAdResult(
  rt: ControllerRuntime,
  item: ExecutedAdResult,
  newCredits: readonly PendingCredit[],
): void {
  const matchedCredit = findMatchingCredit(item, newCredits);
  const notYetApplied = !rt.appliedAdGrantIds.has(item.adGrantId);
  if (notYetApplied) {
    rt.appliedAdGrantIds.add(item.adGrantId);
    applySyncDomainEffect(rt, item);
  }
  markPendingMoneyCredited(rt, item.adGrantId, matchedCredit?.amount);
  if (rt.activeSsvWait?.adGrantId === item.adGrantId) {
    rt.activeSsvWait.syncMatch = { adResult: item, credit: matchedCredit };
    rt.activeSsvWait.wake?.();
  }
}

function handleSyncAdResults(
  rt: ControllerRuntime,
  adResults: readonly ExecutedAdResult[],
  newCredits: readonly PendingCredit[],
  adRuntime: AdRuntime | undefined,
): void {
  if (rt.disposed) return;
  if (adRuntime !== undefined) {
    rt.adRuntime = cloneAdRuntime(adRuntime);
    emitChange(rt);
  }
  if (isCityEndedFlagSet(rt)) return;

  if (newCredits.length > 0) {
    const sorted = [...newCredits].sort((a, b) => a.seq - b.seq);
    rt.options.onApplyCredits?.(sorted);
  }

  for (const item of adResults) {
    applySingleSyncAdResult(rt, item, newCredits);
  }
}

function createControllerRuntime(options: RewardedAdControllerOptions): ControllerRuntime {
  return {
    options,
    now: options.now ?? (() => Date.now()),
    customSleep: options.sleep,
    scheduleTimeout: options.scheduleTimeout ?? defaultScheduleTimeout,
    cancelTimeout: options.cancelTimeout ?? defaultCancelTimeout,
    ssvPollIntervalMs: Math.max(
      1,
      Math.trunc(options.ssvPollIntervalMs ?? DEFAULT_SSV_POLL_INTERVAL_MS),
    ),
    ssvMaxPolls: Math.max(0, Math.trunc(options.ssvMaxPolls ?? DEFAULT_SSV_MAX_POLLS)),
    ssvWindowMs: Math.max(1, Math.trunc(options.ssvWindowMs ?? DEFAULT_SSV_WINDOW_MS)),
    adRuntime: options.initialAdRuntime
      ? cloneAdRuntime(options.initialAdRuntime)
      : createDefaultAdRuntime(),
    adTemporarilyUnavailable: false,
    pendingMoney: null,
    inFlightPurpose: null,
    playingVideo: false,
    flightToken: 0,
    disposed: false,
    cityEndedDuringFlight: false,
    activeSsvWait: null,
    appliedAdGrantIds: new Set<string>(),
    listeners: new Set<() => void>(),
  };
}

/** 创建统一激励视频控制器。 */
export function createRewardedAdController(
  options: RewardedAdControllerOptions,
): RewardedAdController {
  const rt = createControllerRuntime(options);

  return {
    updateAdRuntime(runtime) {
      if (rt.disposed || runtime === undefined) return;
      rt.adRuntime = cloneAdRuntime(runtime);
      emitChange(rt);
    },
    setAdTemporarilyUnavailable(unavailable) {
      if (rt.disposed || rt.adTemporarilyUnavailable === unavailable) return;
      rt.adTemporarilyUnavailable = unavailable;
      emitChange(rt);
    },
    isVideoAdAvailable: () => isVideoAdAvailableInRuntime(rt),
    getAdRuntime: () => cloneAdRuntime(rt.adRuntime),
    getTouchpointState: (purpose, opts) => computeTouchpointState(rt, purpose, opts),
    getPendingMoney: () => (rt.pendingMoney ? { ...rt.pendingMoney } : null),
    clearPendingMoney() {
      if (rt.disposed || rt.pendingMoney === null) return;
      setPendingMoney(rt, null);
    },
    isBusy: () => rt.inFlightPurpose !== null,
    isPlayingVideo: () => rt.playingVideo,
    subscribe(listener) {
      if (rt.disposed) return () => undefined;
      rt.listeners.add(listener);
      return () => {
        rt.listeners.delete(listener);
      };
    },
    trigger: (input) => triggerAdFlow(rt, input),
    notifyCityEnded() {
      if (rt.disposed) return;
      rt.cityEndedDuringFlight = true;
      if (rt.pendingMoney !== null) {
        setPendingMoney(rt, null);
      }
      rt.activeSsvWait?.wake?.();
    },
    abortInFlight() {
      abortInFlightRuntime(rt, true);
    },
    dispose() {
      if (rt.disposed) return;
      rt.disposed = true;
      abortInFlightRuntime(rt, false);
      rt.listeners.clear();
    },
    onSyncAdResults(adResults, newCredits = [], adRuntime) {
      handleSyncAdResults(rt, adResults, newCredits, adRuntime);
    },
  };
}
