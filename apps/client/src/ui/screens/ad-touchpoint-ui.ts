/** 激励视频与广告不可用直接领取触点（A1b / C1 / B6b / B4 / D8 / H1）的统一按钮文案与状态解析。 */

import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import type {
  AdTouchpointViewState,
  RewardedAdController,
} from '../../game/rewarded-ad-controller';
import type { ButtonVariant } from '../components';
import { formatCardMoney, MINUS_SIGN } from '../format';

const SPEEDUP_INSTANT_THRESHOLD_MS = 30 * 60 * 1_000;

/** 供各画面触点传递的只读按钮状态快照。 */
export interface AdTouchpointSnapshot {
  readonly state: AdTouchpointViewState | null;
  readonly isVideoAvailable: boolean;
}

/** 渲染单个激励视频触点按钮所需的全部视觉参数。 */
export interface AdButtonRenderSpec {
  readonly label: string;
  readonly variant: ButtonVariant;
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly showOfflineBadge: boolean;
  readonly compactFont: boolean;
}

interface TouchpointCopyTable {
  readonly videoLabel: string;
  readonly freeClaimLabel: (remaining: number) => string;
  readonly limitReachedLabel: string;
  readonly unavailableLabel: string;
  readonly offlineLabel: string;
  readonly offlineVariant?: ButtonVariant;
  readonly busyLabel: string;
  readonly busyCompact?: boolean;
  readonly forceOffline?: boolean;
  readonly extraDisabled?: boolean;
}

function makeButtonSpec(
  fields: Partial<AdButtonRenderSpec> & Pick<AdButtonRenderSpec, 'label' | 'variant'>,
): AdButtonRenderSpec {
  return {
    disabled: false,
    loading: false,
    showOfflineBadge: false,
    compactFont: false,
    ...fields,
  };
}

function resolveDisabledTouchpointSpec(
  reason: AdTouchpointViewState['disabledReason'],
  copy: TouchpointCopyTable,
): AdButtonRenderSpec | null {
  if (reason === 'offline') {
    return makeButtonSpec({
      label: copy.offlineLabel,
      variant: copy.offlineVariant ?? 'gold',
      disabled: true,
      showOfflineBadge: true,
    });
  }
  if (reason === 'limit_reached') {
    return makeButtonSpec({
      label: copy.limitReachedLabel,
      variant: 'gray',
      disabled: true,
      compactFont: true,
    });
  }
  if (reason === 'purpose_disabled' || reason === 'free_disabled') {
    return makeButtonSpec({
      label: copy.unavailableLabel,
      variant: 'gray',
      disabled: true,
      compactFont: true,
    });
  }
  return null;
}

function resolveActiveTouchpointSpec(
  st: AdTouchpointViewState | null,
  copy: TouchpointCopyTable,
): AdButtonRenderSpec {
  if (st?.mode === 'free_claim') {
    return makeButtonSpec({
      label: copy.freeClaimLabel(Math.max(0, st.remaining ?? 0)),
      variant: 'gold',
      disabled: Boolean(copy.extraDisabled),
      compactFont: true,
    });
  }
  return makeButtonSpec({
    label: copy.videoLabel,
    variant: 'gold',
    disabled: Boolean(copy.extraDisabled) || st?.disabledReason === 'busy',
  });
}

function resolveTouchpointButtonSpec(
  touchpoint: AdTouchpointSnapshot | null,
  copy: TouchpointCopyTable,
): AdButtonRenderSpec {
  if (copy.forceOffline) {
    return makeButtonSpec({
      label: copy.offlineLabel,
      variant: copy.offlineVariant ?? 'gold',
      disabled: true,
      showOfflineBadge: true,
    });
  }
  const st = touchpoint?.state ?? null;
  if (st?.busy) {
    return makeButtonSpec({
      label: copy.busyLabel,
      variant: 'gold',
      loading: true,
      compactFont: Boolean(copy.busyCompact),
    });
  }
  return (
    resolveDisabledTouchpointSpec(st?.disabledReason, copy) ?? resolveActiveTouchpointSpec(st, copy)
  );
}

/** 读取指定等级的激励视频保底资金（整数分），供无服务端 `adRuntime` 时的回退展示。 */
export function resolveVideoMoneyFloorFen(cityLevel: number): number {
  const floors = BALANCE_CONFIG_V1.money.videoMoneyFloors;
  const idx = Math.max(0, Math.min(floors.length - 1, Math.trunc(cityLevel) - 1));
  return floors[idx] ?? 60_000;
}

/** 从控制器读取指定触点的视图快照；未注入控制器时返回 `null`。 */
export function readAdTouchpointSnapshot(
  adController: RewardedAdController | null | undefined,
  purpose: AdTouchpointViewState['purpose'],
  opts: { readonly isOnline: boolean; readonly cityLevel?: number },
): AdTouchpointSnapshot | null {
  if (!adController) return null;
  return {
    state: adController.getTouchpointState(purpose, opts),
    isVideoAvailable: adController.isVideoAdAvailable(),
  };
}

/** A1 / A1b 换位置按钮状态解析。 */
export function resolveRerollButtonSpec(
  touchpoint: AdTouchpointSnapshot | null,
  selectingOtherOffer = false,
): AdButtonRenderSpec {
  return resolveTouchpointButtonSpec(touchpoint, {
    videoLabel: '▶ 换一个',
    freeClaimLabel: (n) => `换一个 今天还剩 ${String(n)} 次`,
    limitReachedLabel: '换一个 今天还剩 0 次',
    unavailableLabel: '换一个 暂不可用',
    offlineLabel: '换一个',
    offlineVariant: 'gray',
    busyLabel: '换一个',
    extraDisabled: selectingOtherOffer,
  });
}

interface MoneyTouchpointParams {
  readonly touchpoint: AdTouchpointSnapshot | null;
  readonly cityLevel: number;
  readonly isOnline: boolean;
}

function readMoneyTouchpointContext(params: MoneyTouchpointParams): {
  readonly moneyStr: string;
  readonly isVideoAvailable: boolean;
} {
  const amountFen =
    params.touchpoint?.state?.videoMoneyAmount ?? resolveVideoMoneyFloorFen(params.cityLevel);
  return {
    moneyStr: formatCardMoney(amountFen),
    isVideoAvailable: params.touchpoint?.isVideoAvailable ?? true,
  };
}

/** C1 / B6b 钱的小卡底部领钱按钮状态解析。 */
export function resolveEconomyMoneyButtonSpec(params: MoneyTouchpointParams): AdButtonRenderSpec {
  const { moneyStr, isVideoAvailable } = readMoneyTouchpointContext(params);
  return resolveTouchpointButtonSpec(params.touchpoint, {
    videoLabel: `▶ 看视频领 ${moneyStr}`,
    freeClaimLabel: (n) => `直接领取 ${moneyStr} 今天还剩 ${String(n)} 次`,
    limitReachedLabel: '直接领取 今天还剩 0 次',
    unavailableLabel: '领钱 暂不可用',
    offlineLabel: `▶ 看视频领 ${moneyStr}`,
    busyLabel: isVideoAvailable ? '领取中' : '直接领取',
    forceOffline: !params.isOnline,
  });
}

/** B4 建造模式缺钱价格气泡右侧补钱按钮状态解析。 */
export function resolvePriceBubbleTopUpSpec(params: MoneyTouchpointParams): AdButtonRenderSpec {
  const { moneyStr, isVideoAvailable } = readMoneyTouchpointContext(params);
  return resolveTouchpointButtonSpec(params.touchpoint, {
    videoLabel: `▶ +${moneyStr}`,
    freeClaimLabel: (n) => `直接领 +${moneyStr} 剩${String(n)}次`,
    limitReachedLabel: '直接领 剩0次',
    unavailableLabel: '暂不可用',
    offlineLabel: `▶ +${moneyStr}`,
    busyLabel: isVideoAvailable ? '领取中' : '直接领',
    busyCompact: true,
    forceOffline: !params.isOnline,
  });
}

/** D8 工地气泡加速按钮状态解析。 */
export function resolveSpeedUpButtonSpec(
  remainingMs: number,
  touchpoint: AdTouchpointSnapshot | null,
): AdButtonRenderSpec {
  const isInstant = remainingMs < SPEEDUP_INSTANT_THRESHOLD_MS;
  const baseText = isInstant ? '立即完成' : `${MINUS_SIGN}30 分钟`;
  return resolveTouchpointButtonSpec(touchpoint, {
    videoLabel: `▶ ${baseText}`,
    freeClaimLabel: (n) => `${baseText} 剩${String(n)}次`,
    limitReachedLabel: `${baseText} 剩0次`,
    unavailableLabel: '加速暂不可用',
    offlineLabel: `▶ ${baseText}`,
    busyLabel: isInstant ? '完成中' : '加速中',
    busyCompact: true,
  });
}

/** H1 站内信待处理升级奖励翻倍按钮状态解析。 */
export function resolveDoubleRewardButtonSpec(params: {
  readonly touchpoint: AdTouchpointSnapshot | null;
  readonly isOffline: boolean;
  readonly isClaiming: boolean;
}): AdButtonRenderSpec {
  return resolveTouchpointButtonSpec(params.touchpoint, {
    videoLabel: '▶ 翻倍',
    freeClaimLabel: (n) => `翻倍 剩${String(n)}次`,
    limitReachedLabel: '翻倍 剩0次',
    unavailableLabel: '暂不可用',
    offlineLabel: '▶ 翻倍',
    busyLabel: '翻倍中',
    busyCompact: true,
    forceOffline: params.isOffline,
    extraDisabled: params.isClaiming,
  });
}
