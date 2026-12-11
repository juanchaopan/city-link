import { CURRENCY_SUBUNIT_PER_YUAN } from '@city-link/sim';
import type { GameClockSnapshot } from '../game/game-clock';
import type { SatisfactionTier } from '../game/start-flow-types';
import { tokens } from './tokens';

/** 真减号（U+2212），用于负资金与支出展示。 */
export const MINUS_SIGN = '\u2212';

const COMPACT_WAN_THRESHOLD = 100_000;
const COMPACT_YI_THRESHOLD = 100_000_000;
const WAN_TENTH_UNIT = 1_000;
const YI_TENTH_UNIT = 10_000_000;
const SECONDS_PER_HOUR = 3_600;
const SECONDS_PER_MINUTE = 60;

export interface SatisfactionMeta {
  readonly label: '很差' | '较差' | '一般' | '好' | '很好';
  readonly color: number;
}

/** 满意度五档全局统一文案与色板（最差一档使用深橙，不用红）。 */
export const SATISFACTION_META: Record<SatisfactionTier, SatisfactionMeta> = {
  terrible: { label: '很差', color: tokens.color.satisfactionTerrible },
  poor: { label: '较差', color: tokens.color.satisfactionPoor },
  normal: { label: '一般', color: tokens.color.satisfactionNormal },
  good: { label: '好', color: tokens.color.satisfactionGood },
  great: { label: '很好', color: tokens.color.satisfactionGreat },
};

function formatThousands(absInt: number): string {
  return String(absInt).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatScaledUnit(absInt: number, tenthUnit: number, suffix: '万' | '亿'): string {
  const tenths = Math.floor(absInt / tenthUnit);
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return frac === 0 ? `${String(whole)}${suffix}` : `${String(whole)}.${String(frac)}${suffix}`;
}

function formatCompactUnsigned(absInt: number): string {
  if (absInt >= COMPACT_YI_THRESHOLD) {
    return formatScaledUnit(absInt, YI_TENTH_UNIT, '亿');
  }
  if (absInt >= COMPACT_WAN_THRESHOLD) {
    return formatScaledUnit(absInt, WAN_TENTH_UNIT, '万');
  }
  return formatThousands(absInt);
}

/** 顶部资金格式化：不带 ¥，负数使用真减号 −；≤99,999 千分位，10万–9999.9万写万，≥1亿写亿。 */
export function formatTopMoney(moneyFen: number): string {
  const yuan = Math.trunc(moneyFen / CURRENCY_SUBUNIT_PER_YUAN);
  const formatted = formatCompactUnsigned(Math.abs(yuan));
  return yuan < 0 ? `${MINUS_SIGN}${formatted}` : formatted;
}

/** 卡片内资金格式化：带 ¥，负数写 −¥...。 */
export function formatCardMoney(moneyFen: number): string {
  const yuan = Math.trunc(moneyFen / CURRENCY_SUBUNIT_PER_YUAN);
  const formatted = formatCompactUnsigned(Math.abs(yuan));
  return yuan < 0 ? `${MINUS_SIGN}¥${formatted}` : `¥${formatted}`;
}

/** 人口数量格式化：与顶部资金一致（0、8,450、12.5万、1.2亿）。 */
export function formatPopulation(count: number): string {
  const safe = Math.max(0, Math.floor(count));
  return formatCompactUnsigned(safe);
}

/** 游戏时间 HH:MM（补零）。 */
export function formatGameTimeHM(clock: Pick<GameClockSnapshot, 'hour' | 'minute'>): string {
  const hh = String(Math.max(0, Math.floor(clock.hour))).padStart(2, '0');
  const mm = String(Math.max(0, Math.floor(clock.minute))).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 游戏日期气泡文案：第 N 年 N 月 N 日。 */
export function formatGameDateLabel(
  clock: Pick<GameClockSnapshot, 'year' | 'month' | 'day'>,
): string {
  return `第 ${String(clock.year)} 年 ${String(clock.month)} 月 ${String(clock.day)} 日`;
}

/** 通用倒计时格式化：≥1 小时写「3 时 12 分」，<1 小时写「12:05」。 */
export function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe >= SECONDS_PER_HOUR) {
    const hours = Math.floor(safe / SECONDS_PER_HOUR);
    const mins = Math.floor((safe % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
    return `${String(hours)} 时 ${String(mins)} 分`;
  }
  const mins = Math.floor(safe / SECONDS_PER_MINUTE);
  const secs = safe % SECONDS_PER_MINUTE;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
