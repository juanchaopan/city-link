/**
 * 地区结算 3 次参与平滑窗口与最新下发摘要维护（客户端持久化进 CTSV v7 段 20）。
 *
 * 严格纯整数确定性实现：未参与分配的日子不会写入历史，离线期间沿用持久化平滑值，
 * 新解锁尚未参与过的档位回退到本地区均值 `latestTierAverage`。
 */

import type {
  RegionResultPortMetric,
  RegionResultSummary,
  RegionResultTransitFlow,
  TierSaleRateEntry,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import { clampInt, floorDiv } from './fixed-math';

/** 外部地区/全国/海外市场售出率（万分比 bps，按 `category:star` 索引）。 */
export interface ExternalTierSaleRates {
  readonly regionalBps?: number;
  readonly nationalBps?: number;
  readonly foreignBps?: number;
}

/** 外部注入的外地客人每日人次。 */
export interface ExternalVisitorsInput {
  readonly visitorsShort: number;
  readonly visitorsLong: number;
  readonly shoppers: number;
}

const RATE_MILLI_MAX = 1_000;
const BPS_PER_MILLI = 10;

/** 单次参与过的地区结算分档售出率历史条目。 */
export interface TradeDeliveredHistoryEntry {
  readonly gameDate: number;
  readonly tierSaleRates: Record<string, TierSaleRateEntry>;
}

/** 客户端持久化在 `CitySimState` 与 `CTSV v7` 段 20 的最近地区结算下发与平滑窗口状态。 */
export interface TradeDeliveredState {
  latestDeliveredGameDate: number;
  /** 最近最多 3 次参与过的地区结算记录，按 `gameDate` 升序。 */
  deliveredHistory: TradeDeliveredHistoryEntry[];
  /** 最新一次下发的本地区各档平均售出率（供新解锁档位首次结算前使用）。 */
  latestTierAverage: Record<string, TierSaleRateEntry>;
  visitorsShort: number;
  visitorsLong: number;
  shoppers: number;
  byPort: RegionResultPortMetric[];
  transitFlows: RegionResultTransitFlow[];
  mainDestinations: Record<string, string>;
}

/** 构造空的地区结算下发状态。 */
export function createEmptyTradeDeliveredState(): TradeDeliveredState {
  return {
    latestDeliveredGameDate: 0,
    deliveredHistory: [],
    latestTierAverage: {},
    visitorsShort: 0,
    visitorsLong: 0,
    shoppers: 0,
    byPort: [],
    transitFlows: [],
    mainDestinations: {},
  };
}

function cloneTierMap(
  src: Readonly<Record<string, TierSaleRateEntry>> | undefined,
): Record<string, TierSaleRateEntry> {
  const out: Record<string, TierSaleRateEntry> = {};
  if (!src) return out;
  for (const key of Object.keys(src).sort()) {
    const item = src[key];
    if (!item) continue;
    out[key] = {
      regionalMilli: clampInt(Math.trunc(item.regionalMilli), 0, RATE_MILLI_MAX),
      nationalMilli: clampInt(Math.trunc(item.nationalMilli), 0, RATE_MILLI_MAX),
      foreignMilli: clampInt(Math.trunc(item.foreignMilli), 0, RATE_MILLI_MAX),
    };
  }
  return out;
}

/** 深拷贝 `TradeDeliveredState`（确保状态与存档快照之间无共享可变引用）。 */
export function cloneTradeDeliveredState(src: TradeDeliveredState): TradeDeliveredState {
  return {
    latestDeliveredGameDate: src.latestDeliveredGameDate,
    deliveredHistory: src.deliveredHistory.map((h) => ({
      gameDate: h.gameDate,
      tierSaleRates: cloneTierMap(h.tierSaleRates),
    })),
    latestTierAverage: cloneTierMap(src.latestTierAverage),
    visitorsShort: src.visitorsShort,
    visitorsLong: src.visitorsLong,
    shoppers: src.shoppers,
    byPort: src.byPort.map((p) => ({ ...p })),
    transitFlows: src.transitFlows.map((f) => ({ ...f })),
    mainDestinations: { ...src.mainDestinations },
  };
}

function extractTierRatesFromRegionResult(
  result: RegionResultSummary,
): Record<string, TierSaleRateEntry> {
  if (result.tierSaleRates) {
    return cloneTierMap(result.tierSaleRates);
  }
  const fallback: Record<string, TierSaleRateEntry> = {};
  for (const key of Object.keys(result.saleRates).sort()) {
    const rate = clampInt(Math.trunc(result.saleRates[key] ?? 0), 0, RATE_MILLI_MAX);
    fallback[key] = { regionalMilli: rate, nationalMilli: 0, foreignMilli: 0 };
  }
  return fallback;
}

function appendHistoryEntry(
  prevHistory: readonly TradeDeliveredHistoryEntry[],
  gameDate: number,
  tierSaleRates: Record<string, TierSaleRateEntry>,
  maxEntries: number,
): TradeDeliveredHistoryEntry[] {
  const next = prevHistory
    .filter((item) => item.gameDate !== gameDate)
    .map((item) => ({
      gameDate: item.gameDate,
      tierSaleRates: cloneTierMap(item.tierSaleRates),
    }));
  if (Object.keys(tierSaleRates).length === 0) return next;
  next.push({ gameDate, tierSaleRates });
  next.sort((a, b) => a.gameDate - b.gameDate);
  while (next.length > maxEntries) next.shift();
  return next;
}

function cloneMainDestinations(
  src: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!src) return out;
  for (const key of Object.keys(src).sort()) {
    const val = src[key];
    if (val) out[key] = val;
  }
  return out;
}

/**
 * 收下一份新的地区结算摘要并更新最近 `windowSize`（默认 3）次参与记录。
 * 仅当 `regionResult.gameDate > prev.latestDeliveredGameDate` 时生效，避免重复或旧包覆盖。
 */
export function applyDeliveredRegionResult(
  prev: TradeDeliveredState,
  regionResult: RegionResultSummary,
  windowSize = BALANCE_CONFIG_V1.demand.saleRateSmoothWindow,
): TradeDeliveredState {
  if (regionResult.gameDate <= prev.latestDeliveredGameDate) {
    return cloneTradeDeliveredState(prev);
  }
  const maxEntries = Math.max(1, Math.trunc(windowSize));
  const tierSaleRates = extractTierRatesFromRegionResult(regionResult);
  return {
    latestDeliveredGameDate: regionResult.gameDate,
    deliveredHistory: appendHistoryEntry(
      prev.deliveredHistory,
      regionResult.gameDate,
      tierSaleRates,
      maxEntries,
    ),
    latestTierAverage: regionResult.tierAverage
      ? cloneTierMap(regionResult.tierAverage)
      : cloneTierMap(prev.latestTierAverage),
    visitorsShort: Math.max(0, Math.trunc(regionResult.visitorsShort)),
    visitorsLong: Math.max(0, Math.trunc(regionResult.visitorsLong)),
    shoppers: Math.max(0, Math.trunc(regionResult.shoppers)),
    byPort: (regionResult.byPort ?? []).map((p) => ({ ...p })),
    transitFlows: (regionResult.transitFlows ?? []).map((f) => ({ ...f })),
    mainDestinations: cloneMainDestinations(regionResult.mainDestinations),
  };
}

function milliEntryToBps(entry: TierSaleRateEntry): ExternalTierSaleRates {
  return {
    regionalBps: clampInt(entry.regionalMilli * BPS_PER_MILLI, 0, BPS_SCALE),
    nationalBps: clampInt(entry.nationalMilli * BPS_PER_MILLI, 0, BPS_SCALE),
    foreignBps: clampInt(entry.foreignMilli * BPS_PER_MILLI, 0, BPS_SCALE),
  };
}

function accumulateDeliveredHistory(
  history: readonly TradeDeliveredHistoryEntry[],
): Map<string, { reg: number; nat: number; for_: number; count: number }> {
  const accum = new Map<string, { reg: number; nat: number; for_: number; count: number }>();
  for (const entry of history) {
    for (const key of Object.keys(entry.tierSaleRates)) {
      const rate = entry.tierSaleRates[key];
      if (!rate) continue;
      const cur = accum.get(key) ?? { reg: 0, nat: 0, for_: 0, count: 0 };
      cur.reg += clampInt(rate.regionalMilli, 0, RATE_MILLI_MAX);
      cur.nat += clampInt(rate.nationalMilli, 0, RATE_MILLI_MAX);
      cur.for_ += clampInt(rate.foreignMilli, 0, RATE_MILLI_MAX);
      cur.count += 1;
      accum.set(key, cur);
    }
  }
  return accum;
}

/**
 * 计算平滑后的外部市场分档售出率（万分比 bps）：
 * - 对每个 `cat:star`，在 `deliveredHistory` 中筛选包含该键的记录（1–3 条）求整数均值并乘 10 转 bps；
 * - 对新解锁尚未参与过结算的档位，回退到 `latestTierAverage` 的对应档位；
 * - 其余档位不返回（按 0 处理）。
 */
export function computeSmoothedExternalSaleRates(
  tradeState: TradeDeliveredState,
): Record<string, ExternalTierSaleRates> {
  const accum = accumulateDeliveredHistory(tradeState.deliveredHistory);
  const out: Record<string, ExternalTierSaleRates> = {};
  for (const key of [...accum.keys()].sort()) {
    const cur = accum.get(key);
    if (!cur || cur.count <= 0) continue;
    out[key] = milliEntryToBps({
      regionalMilli: floorDiv(cur.reg, cur.count),
      nationalMilli: floorDiv(cur.nat, cur.count),
      foreignMilli: floorDiv(cur.for_, cur.count),
    });
  }
  for (const key of Object.keys(tradeState.latestTierAverage).sort()) {
    if (Object.hasOwn(out, key)) continue;
    const avg = tradeState.latestTierAverage[key];
    if (avg) out[key] = milliEntryToBps(avg);
  }
  return out;
}

/** 提取最近一次下发的外地客人人数，供本城市场商场消费计算使用。 */
export function getDeliveredVisitors(tradeState: TradeDeliveredState): ExternalVisitorsInput {
  return {
    visitorsShort: tradeState.visitorsShort,
    visitorsLong: tradeState.visitorsLong,
    shoppers: tradeState.shoppers,
  };
}

/** 判断 `TradeDeliveredState` 是否包含任意可用于本城市场的外部售出率数据。 */
export function hasDeliveredTradeRates(tradeState: TradeDeliveredState): boolean {
  return (
    tradeState.deliveredHistory.length > 0 || Object.keys(tradeState.latestTierAverage).length > 0
  );
}
