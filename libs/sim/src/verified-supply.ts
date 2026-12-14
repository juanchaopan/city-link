/**
 * 按已核楼宇重算每日权威对外供应上限（`category:star` → 每日产量），
 * 供服务端把客户端上报的 `exportSupply` 夹紧到可信范围。
 */

import type { SyncBuilding } from '@city-link/protocol';
import { formatExportSupplyKey, getBuildingCategorySpec, isMallCategory } from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig, SupplyPerWorkerDayBpsConfig } from './config/types';
import { clampInt, mulDivFloor } from './fixed-math';
import { hasActiveAgriTechPark, isObjectOperational } from './sync-costs';
import type { VerifiedCityState } from './verified-codec';

const MAX_AGRICULTURE_STAR = 3;

/**
 * 计算单栋建筑的每日产量（农田/工业/办公）或每日服务容量（商场）；住宅返回 0。
 *
 * - 农田：占地格数 × 每格日产量（有活跃农业科技园乘提升系数）；
 * - 商场：占地格数 × 密度系数 × 低密度每格日服务容量；
 * - 工业与办公：`workers`（在岗人数或满编岗位上限）× 对应类别与星级的每人每日产量系数（bps）。
 */
export function computeBuildingDailySupply(
  building: Pick<SyncBuilding, 'type' | 'category' | 'width' | 'depth' | 'density' | 'stars'>,
  workers: number,
  hasAgriTechPark: boolean,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  if (building.type === 'residential') return 0;
  const area = building.width * building.depth;
  if (building.type === 'agricultural') {
    const base = config.growth.lowDensityBasePerTile;
    const techMultBps = hasAgriTechPark ? base.agricultureTechParkOutputMultiplierBps : BPS_SCALE;
    return mulDivFloor(area * base.agricultureOutputPerDay, techMultBps, BPS_SCALE);
  }
  if (isMallCategory(building.category)) {
    const mult = config.growth.densityMultipliers[building.density];
    return area * mult * config.growth.lowDensityBasePerTile.mallServiceCapacityPerDay;
  }
  const rates = config.demand.supplyPerWorkerDayBps;
  if (!Object.hasOwn(rates, building.category)) return 0;
  const starIdx = clampInt(building.stars - 1, 0, 3);
  const rateBps = rates[building.category as keyof SupplyPerWorkerDayBpsConfig][starIdx] ?? 0;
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
  const hasTechPark = hasActiveAgriTechPark(state.objects);
  const supply = new Map<string, number>();
  for (const b of state.buildings) {
    const spec = getBuildingCategorySpec(b.category);
    if (!spec?.marketKey || !isObjectOperational(b.status)) continue;
    const workers = b.jobsByStars[0] + b.jobsByStars[1] + b.jobsByStars[2] + b.jobsByStars[3];
    const daily = computeBuildingDailySupply(b, workers, hasTechPark, config);
    if (daily <= 0) continue;
    const key = formatExportSupplyKey(spec.marketKey, supplyStarFor(spec.marketKey, b.stars));
    supply.set(key, (supply.get(key) ?? 0) + daily);
  }
  return Object.fromEntries(supply);
}
