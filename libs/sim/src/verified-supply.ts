/**
 * 按已核楼宇重算每日权威对外供应上限（`category:star` → 每日产量），
 * 供服务端把客户端上报的 `exportSupply` 夹紧到可信范围。
 */

import type { SyncBuilding } from '@city-link/protocol';
import { formatExportSupplyKey, getBuildingCategorySpec } from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import { BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig, SupplyPerWorkerDayBpsConfig } from './config/types';
import { mulDivFloor } from './fixed-math';
import { hasActiveAgriTechPark, isObjectOperational } from './sync-costs';
import type { VerifiedCityState } from './verified-codec';

const MAX_AGRICULTURE_STAR = 3;

function agricultureDaily(b: SyncBuilding, techMultBps: number, config: BalanceConfig): number {
  const outputPerTile = config.growth.lowDensityBasePerTile.agricultureOutputPerDay;
  return mulDivFloor(b.width * b.depth * outputPerTile, techMultBps, BPS_SCALE);
}

/** 全部岗位都有人在岗时的每日产量（每人每日产量系数按楼的星级取，逐楼向下取整）。 */
function workerDaily(b: SyncBuilding, category: string, config: BalanceConfig): number {
  const rates = config.demand.supplyPerWorkerDayBps;
  if (!Object.hasOwn(rates, category)) return 0;
  const rateBps = rates[category as keyof SupplyPerWorkerDayBpsConfig][b.stars - 1] ?? 0;
  const workers = b.jobsByStars[0] + b.jobsByStars[1] + b.jobsByStars[2] + b.jobsByStars[3];
  return mulDivFloor(workers, rateBps, BPS_SCALE);
}

function supplyStarFor(marketKey: MarketCommodityKey, stars: number): number {
  return marketKey === 'agriculture' ? Math.min(stars, MAX_AGRICULTURE_STAR) : stars;
}

/**
 * 重算已核活跃楼宇（`isObjectOperational`）的每日出口供应：
 * - 工业五类与办公两类：全部岗位在岗的上限 × 每人每日产量系数；
 * - 农田十类：占地格数 × 每格日产量（有活跃农业科技园乘提升系数），星级最高计 3★；
 * - 办公两类合并为 `officeService`，农田合并为 `agriculture`；住宅与商场不出口。
 * 仅返回供应大于 0 的键。
 */
export function computeVerifiedSupply(
  state: Pick<VerifiedCityState, 'buildings' | 'objects'>,
  config: BalanceConfig,
): Record<string, number> {
  const techMultBps = hasActiveAgriTechPark(state.objects)
    ? config.growth.lowDensityBasePerTile.agricultureTechParkOutputMultiplierBps
    : BPS_SCALE;
  const supply = new Map<string, number>();
  for (const b of state.buildings) {
    const spec = getBuildingCategorySpec(b.category);
    if (!spec?.marketKey || !isObjectOperational(b.status)) continue;
    const daily =
      spec.marketKey === 'agriculture'
        ? agricultureDaily(b, techMultBps, config)
        : workerDaily(b, spec.id, config);
    if (daily <= 0) continue;
    const key = formatExportSupplyKey(spec.marketKey, supplyStarFor(spec.marketKey, b.stars));
    supply.set(key, (supply.get(key) ?? 0) + daily);
  }
  return Object.fromEntries(supply);
}
