import type { AdGrantPurpose, TaxByClass } from '@city-link/protocol';
import {
  computeOfflineExtendHours as computeSimOfflineExtendHours,
  computeOfflineExtendTax,
  getDefaultFreeGrantLimits,
} from '@city-link/sim';

const POSITIVE_DECIMAL_INT_PATTERN = /^[1-9]\d*$/;
const MAX_CONSTRUCTION_OBJECT_ID = 0xffff_ffff;

/** 除不限次的 end_city 外，全部按天限次的激励视频用途列表。 */
export const LIMITED_AD_GRANT_PURPOSES = [
  'video_money',
  'speed_up_construction',
  'reroll_slot',
  'double_offline',
  'extend_offline',
  'double_level_reward',
] as const;

export type LimitedAdPurposeKey = (typeof LIMITED_AD_GRANT_PURPOSES)[number];

/** 全部七种激励视频用途集合（用于运营开关白名单校验）。 */
export const ALL_AD_GRANT_PURPOSES: readonly AdGrantPurpose[] = [
  'reroll_slot',
  'video_money',
  'speed_up_construction',
  'double_offline',
  'extend_offline',
  'double_level_reward',
  'end_city',
];

/** 各限次用途的默认每日上限（整数次）。 */
export const DEFAULT_FREE_GRANT_LIMITS: Readonly<Record<LimitedAdPurposeKey, number>> =
  getDefaultFreeGrantLimits();

/** 汇总四类税的非负整数分总和。 */
export function sumTaxByClass(tax: TaxByClass): number {
  return (
    Math.max(0, Math.trunc(tax.residential)) +
    Math.max(0, Math.trunc(tax.commercial)) +
    Math.max(0, Math.trunc(tax.industrial)) +
    Math.max(0, Math.trunc(tax.agricultural))
  );
}

/** 严格解析正十进制安全整数工地 ID（上界与协议 objectIdSchema 对齐为 uint32 最大值）。 */
export function parseValidConstructionId(raw: string): number | null {
  const trimmed = raw.trim();
  if (!POSITIVE_DECIMAL_INT_PATTERN.test(trimmed)) return null;
  const id = Number(trimmed);
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_CONSTRUCTION_OBJECT_ID) {
    return null;
  }
  return id;
}

/** 计算单条离线记录可延长的游戏小时数（超出 cap_hours 部分，最高 240 小时）。 */
export function computeOfflineExtendHours(claim: {
  from_time: number;
  to_time: number;
  cap_hours: number;
}): number {
  return computeSimOfflineExtendHours(claim.to_time - claim.from_time, claim.cap_hours);
}

/** 计算离线收益翻倍应入账金额：未延长取基础税，已延长取基础税加延长税。 */
export function computeOfflineDoubleAmount(claim: {
  tax_by_class: TaxByClass;
  cap_hours: number;
  extra_hours: number;
  extended: boolean;
}): number {
  const baseTax = sumTaxByClass(claim.tax_by_class);
  if (!claim.extended) return baseTax;
  const extendTax = computeOfflineExtendTax(
    claim.tax_by_class,
    claim.cap_hours,
    claim.extra_hours,
  ).totalTax;
  return baseTax + extendTax;
}

/** 计算离线收益延长应入账的小时数与金额：已翻倍时延长税按双倍入账。 */
export function computeOfflineExtendAmount(claim: {
  tax_by_class: TaxByClass;
  from_time: number;
  to_time: number;
  cap_hours: number;
  doubled: boolean;
}): { extendHours: number; amount: number } {
  const extendHours = computeOfflineExtendHours(claim);
  if (extendHours <= 0) return { extendHours: 0, amount: 0 };
  const extendTax = computeOfflineExtendTax(
    claim.tax_by_class,
    claim.cap_hours,
    extendHours,
  ).totalTax;
  return {
    extendHours,
    amount: claim.doubled ? extendTax * 2 : extendTax,
  };
}

/** 构造非资金入账类用途（换位置、工地加速、结束城市）的 ad_grant.result 载荷。 */
export function buildNonCreditAdResultPayload(
  purpose: 'reroll_slot' | 'speed_up_construction' | 'end_city',
  input: {
    slotId?: string;
    offerId?: string;
    speedupSec?: number;
    cityEndEnqueued?: boolean;
  },
): {
  slotId?: string;
  offerId?: string;
  speedupSec?: number;
  cityEndEnqueued?: boolean;
} {
  if (purpose === 'reroll_slot') {
    const out: { slotId?: string; offerId?: string } = {};
    if (input.slotId) out.slotId = input.slotId;
    if (input.offerId) out.offerId = input.offerId;
    return out;
  }
  if (purpose === 'speed_up_construction') {
    return input.speedupSec !== undefined && input.speedupSec > 0
      ? { speedupSec: input.speedupSec }
      : {};
  }
  return { cityEndEnqueued: input.cityEndEnqueued ?? true };
}
