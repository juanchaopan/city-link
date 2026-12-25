/** 公交线和地铁线预览的文字：每天的维护费、站数和不能建的原因。 */

import type {
  BusLinePreview,
  MetroLinePreview,
  TransitMode,
  TransitPlanErrorCode,
} from '@city-link/sim';
import { formatCardMoney, MINUS_SIGN } from '../format';
import { ROUNDABOUT_ERROR_LABEL } from './roundabout-text';

export interface TransitPlanBubbleText {
  readonly primaryLine: string;
  readonly detailLine: string | null;
  readonly shortfallText: string | null;
  readonly errorText: string | null;
  readonly canConfirm: boolean;
}

const COMMON_ERROR_LABELS: Record<
  Exclude<TransitPlanErrorCode, 'NO_ROUTE' | 'STOP_INVALID'>,
  string
> = {
  LEVEL_LOCKED: '城市等级不足',
  LINE_LIMIT_REACHED: '线路已经到上限',
  LINE_BUSY: '这条线正在施工或拆除中',
  TOO_FEW_STOPS: '至少放 2 站',
  TOO_MANY_STOPS: '站数到上限了',
  SELF_CROSSING: '线路不能和自己交叉',
  PATH_TOO_LONG: '线路太长了',
  NO_CHANGES: '走向没有变化',
};

const ERROR_LABELS: Record<TransitMode, Record<TransitPlanErrorCode, string>> = {
  bus: {
    ...COMMON_ERROR_LABELS,
    STOP_INVALID: '有的站不能放在那里',
    NO_ROUTE: '有两站之间没有路',
  },
  metro: {
    ...COMMON_ERROR_LABELS,
    STOP_INVALID: '有的站放不下，挪一下线路',
    NO_ROUTE: '线路没有连起来',
  },
};

/** 改线以后维护费可能变少，写成加号；不变时不写。 */
function formatMaintenanceDelta(deltaFen: number): string | null {
  if (deltaFen === 0) return null;
  const sign = deltaFen > 0 ? MINUS_SIGN : '+';
  return `每天 ${sign}${formatCardMoney(Math.abs(deltaFen))}`;
}

function resolveErrorText({
  mode,
  valid,
  errorCodes: [error],
  invalidStops,
}: BusLinePreview | MetroLinePreview): string | null {
  if (valid || !error) return null;
  const isOnRoundabout = invalidStops.some(
    ({ errorCode }) => errorCode === 'BLOCKED_BY_ROUNDABOUT',
  );
  return error === 'STOP_INVALID' && isOnRoundabout
    ? ROUNDABOUT_ERROR_LABEL
    : ERROR_LABELS[mode][error];
}

/** 公交线不要造价，只写维护费和站数；地铁先写造价，站数写在第二行。 */
export function formatTransitPlanBubble(
  preview: BusLinePreview | MetroLinePreview,
): TransitPlanBubbleText {
  const stops = `${String(preview.stops.length)} 站`;
  const maintenance = formatMaintenanceDelta(preview.dailyMaintenanceDelta);
  const isBus = preview.mode === 'bus';
  const parts = isBus ? [maintenance, stops] : [formatCardMoney(preview.totalCost), maintenance];
  return {
    primaryLine: parts.filter((part) => part !== null).join(' · '),
    detailLine: isBus ? null : stops,
    shortfallText: preview.canAfford ? null : `差 ${formatCardMoney(preview.shortfall)}`,
    errorText: resolveErrorText(preview),
    canConfirm: preview.canConfirm,
  };
}
