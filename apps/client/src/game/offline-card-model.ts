/**
 * 离线收益卡片视图模型（B2 / B2b / B2c / B2d / B2e）与 B2f 收下动效事件定义。
 *
 * 纯计算、无 Pixi 与平台依赖，供离线主控与界面层共用。
 */

import type { OfflineClaimSummary } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  computeOfflineExtendHours,
  computeOfflineExtendTax,
} from '@city-link/sim';
import { sumTaxByClass } from '../net/sync-accrual';
import type {
  AdTouchpointDisabledReason,
  AdTouchpointMode,
  AdTouchpointViewState,
} from './rewarded-ad-controller';

/** 离线收益卡片标题来源：离开回来（B2/B2b）或游戏一直开着断网恢复（B2e）。 */
export type OfflineCardTitleKind = 'away' | 'network_recovered';

/** 离线收益卡片对应的画面变体编号。 */
export type OfflineCardVariant = 'B2' | 'B2b' | 'B2c' | 'B2d' | 'B2e';

/** 卡片上翻倍/延长按钮的只读展示状态。 */
export interface OfflineCardActionButtonState {
  readonly visible: boolean;
  readonly mode: AdTouchpointMode;
  readonly label: string;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly remaining?: number;
  readonly limit?: number;
  readonly remainingText?: string;
  readonly disabledReason?: AdTouchpointDisabledReason;
}

/** 翻倍/延长失败时的按钮抖动反馈。 */
export interface OfflineCardShakeFeedback {
  readonly button: 'double' | 'extend';
  readonly nonce: number;
}

/** 面向界面层的离线收益卡片只读视图模型。 */
export interface OfflineCardViewModel {
  readonly claimId: string;
  readonly variant: OfflineCardVariant;
  readonly titleKind: OfflineCardTitleKind;
  readonly titleText: string;
  readonly durationMs: number;
  readonly durationText: string;
  readonly subtitleText: string;
  readonly awayGameHours: number;
  readonly coveredGameHours: number;
  readonly showFreezeTag: boolean;
  readonly freezeTagText: string | null;
  readonly baseTax: number;
  readonly extendTax: number;
  readonly taxAmount: number;
  readonly doubled: boolean;
  readonly extended: boolean;
  readonly extendHoursAvailable: number;
  readonly appliedExtraHours: number;
  readonly maintenanceAmount: number;
  readonly showMaintenance: boolean;
  readonly tollsAmount: number;
  readonly showTolls: boolean;
  readonly netAmount: number;
  readonly doubleButton: OfflineCardActionButtonState;
  readonly extendButton: OfflineCardActionButtonState;
  readonly collectDisabled: boolean;
  readonly confirmingAction: 'double' | 'extend' | null;
  readonly shakeFeedback: OfflineCardShakeFeedback | null;
}

/** 点击“收下”后发出的 B2f 动效事件（飞金币、飘字、顶部资金解冻滚动与升星楼闪光）。 */
export interface OfflineCollectFxEvent {
  readonly eventId: number;
  readonly claimId: string;
  readonly netAmount: number;
  /** 净额为正时飞金币；为负或零时不飞金币。 */
  readonly shouldFlyCoins: boolean;
  /** 顶部资金在收下前冻结的起始数值（分）。 */
  readonly fromMoney: number;
  /** 顶部资金滚动结束的目标数值（分）。 */
  readonly toMoney: number;
  /** 补算中新长出或升了星的楼编号（0 ms 一起闪）。 */
  readonly flashBuildingIds: readonly number[];
}

export interface BuildOfflineCardParams {
  readonly claim: OfflineClaimSummary;
  readonly titleKind: OfflineCardTitleKind;
  readonly doubleTouchpoint: AdTouchpointViewState;
  readonly extendTouchpoint: AdTouchpointViewState;
  readonly doublePurposeEnabled: boolean;
  readonly extendPurposeEnabled: boolean;
  readonly doubleDisabled?: boolean;
  readonly extendDisabled?: boolean;
  readonly confirmingAction: 'double' | 'extend' | null;
  readonly shakeFeedback: OfflineCardShakeFeedback | null;
  readonly config?: BalanceConfig;
}

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;

/** 按设计第 1.2 节格式化离线或延长时长：1 小时以上写“9 时 30 分”/整点“9 小时”，不到 1 小时写“20 分”。 */
export function formatOfflineDuration(durationMs: number): string {
  const totalMinutes = Math.max(0, Math.floor(Math.trunc(durationMs) / MS_PER_MINUTE));
  if (totalMinutes < MINUTES_PER_HOUR) {
    return `${String(totalMinutes)} 分`;
  }
  const hours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const mins = totalMinutes % MINUTES_PER_HOUR;
  return mins === 0 ? `${String(hours)} 小时` : `${String(hours)} 时 ${String(mins)} 分`;
}

/** 计算离线记录经过的游戏小时数（向下取整）。 */
export function computeClaimAwayGameHours(
  claim: Pick<OfflineClaimSummary, 'fromTime' | 'toTime'>,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const msPerGameHour = config.time.calendar.secPerGameHour * 1_000;
  return Math.max(0, Math.floor(Math.max(0, claim.toTime - claim.fromTime) / msPerGameHour));
}

/** 计算一张离线记录当前的税额（含延长与翻倍）和净额（税 + 过路费 - 维护费）。 */
export function computeOfflineClaimAmounts(
  claim: OfflineClaimSummary,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): {
  readonly baseTax: number;
  readonly extendHoursAvailable: number;
  readonly appliedExtraHours: number;
  readonly extendTax: number;
  readonly taxAmount: number;
  readonly netAmount: number;
} {
  const baseTax = sumTaxByClass(claim.taxByClass);
  const extendHoursAvailable = computeOfflineExtendHours(
    claim.toTime - claim.fromTime,
    claim.capHours,
    config,
  );
  const appliedExtraHours = claim.extended
    ? claim.extraHours > 0
      ? claim.extraHours
      : extendHoursAvailable
    : 0;
  const extendTax =
    appliedExtraHours > 0
      ? computeOfflineExtendTax(claim.taxByClass, claim.capHours, appliedExtraHours).totalTax
      : 0;
  const taxAmount = (baseTax + extendTax) * (claim.doubled ? 2 : 1);
  const netAmount = taxAmount + claim.tollsShown - claim.maintenance;
  return { baseTax, extendHoursAvailable, appliedExtraHours, extendTax, taxAmount, netAmount };
}

function pickButtonOptionalFields(
  touchpoint: AdTouchpointViewState,
  useFreeLabel: boolean,
): Pick<OfflineCardActionButtonState, 'remaining' | 'limit' | 'remainingText' | 'disabledReason'> {
  const remainingText =
    useFreeLabel && touchpoint.remaining !== undefined
      ? `今天还剩 ${String(touchpoint.remaining)} 次`
      : undefined;
  return {
    ...(touchpoint.remaining !== undefined ? { remaining: touchpoint.remaining } : {}),
    ...(touchpoint.limit !== undefined ? { limit: touchpoint.limit } : {}),
    ...(remainingText !== undefined ? { remainingText } : {}),
    ...(touchpoint.disabledReason !== undefined
      ? { disabledReason: touchpoint.disabledReason }
      : {}),
  };
}

function buildActionButton(params: {
  readonly visible: boolean;
  readonly forceDisabled?: boolean;
  readonly touchpoint: AdTouchpointViewState;
  readonly videoLabel: string;
  readonly freeLabel: string;
}): OfflineCardActionButtonState {
  const { visible, forceDisabled, touchpoint, videoLabel, freeLabel } = params;
  const useFreeLabel =
    touchpoint.mode === 'free_claim' || touchpoint.disabledReason === 'limit_reached';
  return {
    visible,
    mode: touchpoint.mode,
    label: useFreeLabel ? freeLabel : videoLabel,
    busy: touchpoint.busy,
    disabled:
      !visible || Boolean(forceDisabled) || touchpoint.mode === 'disabled' || touchpoint.busy,
    ...pickButtonOptionalFields(touchpoint, useFreeLabel),
  };
}

function isFreeClaimButtonState(btn: OfflineCardActionButtonState): boolean {
  return btn.visible && (btn.mode === 'free_claim' || btn.disabledReason === 'limit_reached');
}

function resolveCardVariant(params: {
  readonly titleKind: OfflineCardTitleKind;
  readonly doubled: boolean;
  readonly showFreezeTag: boolean;
  readonly doubleButton: OfflineCardActionButtonState;
  readonly extendButton: OfflineCardActionButtonState;
}): OfflineCardVariant {
  if (params.titleKind === 'network_recovered') return 'B2e';
  if (params.doubled) return 'B2c';
  if (isFreeClaimButtonState(params.doubleButton) || isFreeClaimButtonState(params.extendButton)) {
    return 'B2d';
  }
  return params.showFreezeTag || params.extendButton.visible ? 'B2' : 'B2b';
}

function buildCardActionButtons(
  params: BuildOfflineCardParams,
  baseTax: number,
  extendHoursAvailable: number,
  config: BalanceConfig,
): {
  readonly doubleButton: OfflineCardActionButtonState;
  readonly extendButton: OfflineCardActionButtonState;
} {
  const extendDurationText = formatOfflineDuration(
    extendHoursAvailable * config.time.calendar.secPerGameHour * 1_000,
  );
  const doubleButton = buildActionButton({
    visible: baseTax > 0 && !params.claim.doubled && params.doublePurposeEnabled,
    forceDisabled: params.doubleDisabled,
    touchpoint: params.doubleTouchpoint,
    videoLabel: '翻倍',
    freeLabel: '直接翻倍',
  });
  const extendButton = buildActionButton({
    visible:
      baseTax > 0 &&
      !params.claim.extended &&
      extendHoursAvailable > 0 &&
      params.extendPurposeEnabled,
    forceDisabled: params.extendDisabled,
    touchpoint: params.extendTouchpoint,
    videoLabel: `延长 ${extendDurationText}`,
    freeLabel: `直接延长 ${extendDurationText}`,
  });
  return { doubleButton, extendButton };
}

/** 根据离线记录、广告触点状态与确认状态构建面向界面的离线收益卡片视图模型。 */
export function buildOfflineCardViewModel(params: BuildOfflineCardParams): OfflineCardViewModel {
  const config = params.config ?? BALANCE_CONFIG_V1;
  const { claim, titleKind } = params;
  const durationMs = Math.max(0, claim.toTime - claim.fromTime);
  const durationText = formatOfflineDuration(durationMs);
  const awayGameHours = computeClaimAwayGameHours(claim, config);
  const amounts = computeOfflineClaimAmounts(claim, config);
  const coveredGameHours = claim.capHours + amounts.appliedExtraHours;
  const showFreezeTag = awayGameHours > claim.capHours && coveredGameHours < awayGameHours;
  const freezeTagText = showFreezeTag
    ? `只补算 ${formatOfflineDuration(coveredGameHours * config.time.calendar.secPerGameHour * 1_000)}`
    : null;
  const { doubleButton, extendButton } = buildCardActionButtons(
    params,
    amounts.baseTax,
    amounts.extendHoursAvailable,
    config,
  );
  const isRecovered = titleKind === 'network_recovered';
  return {
    claimId: claim.id,
    variant: resolveCardVariant({
      titleKind,
      doubled: claim.doubled,
      showFreezeTag,
      doubleButton,
      extendButton,
    }),
    titleKind,
    titleText: isRecovered ? '网络恢复了' : '欢迎回来',
    durationMs,
    durationText,
    subtitleText: isRecovered ? `断网了 ${durationText}` : `离开了 ${durationText}`,
    awayGameHours,
    coveredGameHours,
    showFreezeTag,
    freezeTagText,
    ...amounts,
    doubled: claim.doubled,
    extended: claim.extended,
    maintenanceAmount: claim.maintenance,
    showMaintenance: claim.maintenance > 0,
    tollsAmount: claim.tollsShown,
    showTolls: claim.tollsShown > 0,
    doubleButton,
    extendButton,
    collectDisabled: params.confirmingAction !== null,
    confirmingAction: params.confirmingAction,
    shakeFeedback: params.shakeFeedback,
  };
}
