/**
 * 把一次同步的支出和退款分到拆开的几包上。
 *
 * 服务端按包核对：哪一包动工就在哪一包收造价，哪一包取消就在哪一包退款，报多报少都会被截断。
 */

import type { SyncChanges, SyncConstruction, TaxByClass } from '@city-link/protocol';
import { sumTaxByClass } from './sync-accrual';
import { collectMetroStationIds, listFundedStationIds } from './sync-change-units';

export type EstimateBuildCost = (changes: SyncChanges) => number;

/** 分摊时要读写的字段。 */
interface CostedPart {
  readonly changes: SyncChanges;
  readonly moneyDelta: number;
  readonly expenseReported: number;
}

/** 整次同步的资金变化。 */
export interface BatchMoney {
  readonly moneyDelta: number;
  readonly expenseReported: number;
  /** `expenseReported` 里的每小时维护费，不能拿去付造价。 */
  readonly maintenanceReported?: number;
  readonly taxReportedByClass: TaxByClass;
  readonly changes: SyncChanges;
}

/** 一包里动工要付的钱。 */
interface PartCost {
  /** 工程记录里写明已付的。 */
  readonly paid: number;
  /** 没有工程记录、按新建估算的。 */
  readonly estimated: number;
}

const sumOf = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);

function listPaidWorks({ constructionsUpsert }: SyncChanges): SyncConstruction[] {
  return constructionsUpsert.filter(({ kind }) => kind !== 'demolish');
}

/**
 * 路网这次动过工或者有段消失时，造价都写在工程里，其余的段是合并、切开后留下的，不用付钱。
 */
function isPathCostSettled(changes: SyncChanges): boolean {
  if (changes.roadsRemove.length > 0 || changes.railsRemove.length > 0) return true;
  const pathIds = new Set([...changes.roadsUpsert, ...changes.railsUpsert].map(({ id }) => id));
  return changes.constructionsUpsert.some(({ objectId }) => pathIds.has(objectId));
}

/** 去掉造价已经写在工程里的改动，剩下的才需要估算。 */
function omitPaidChanges(changes: SyncChanges, isPathSettled: boolean): SyncChanges {
  const works = listPaidWorks(changes);
  const stationIds = collectMetroStationIds(changes.objectsUpsert);
  const paidIds = new Set([
    ...works.map(({ objectId }) => objectId),
    ...works.flatMap((work) => listFundedStationIds(work, stationIds)),
  ]);
  const hasZoneWork = works.some(({ id, objectId }) => id === objectId);
  return {
    ...changes,
    roadsUpsert: isPathSettled ? [] : changes.roadsUpsert,
    railsUpsert: isPathSettled ? [] : changes.railsUpsert,
    objectsUpsert: changes.objectsUpsert.filter(({ id }) => !paidIds.has(id)),
    transitLinesUpsert: [],
    zonePatches: hasZoneWork ? [] : changes.zonePatches,
    clearedForestTiles: works.length > 0 ? 0 : changes.clearedForestTiles,
  };
}

function isCancelPart({ changes }: CostedPart): boolean {
  const { cancelledIds, clientCancelledBorderConstructionIds } = changes.constructionsCancel;
  return cancelledIds.length + clientCancelledBorderConstructionIds.length > 0;
}

/** 每包动工要付的钱，合计不超过扣掉维护费的支出。 */
function listPartCosts(
  parts: readonly CostedPart[],
  money: BatchMoney,
  estimateBuildCost: EstimateBuildCost,
): number[] {
  const isPathSettled = isPathCostSettled(money.changes);
  const costs = parts.map(({ changes }): PartCost => {
    const rest = omitPaidChanges(changes, isPathSettled);
    return {
      paid: sumOf(listPaidWorks(changes).map(({ paid }) => paid)),
      estimated: Math.max(0, Math.floor(estimateBuildCost(rest))),
    };
  });
  const paidTotal = sumOf(costs.map(({ paid }) => paid));
  const estimatedTotal = sumOf(costs.map(({ estimated }) => estimated));
  const buildBudget = Math.max(0, money.expenseReported - (money.maintenanceReported ?? 0));
  // 支出不够付全部估算，说明没有工程的那些只是完工刷新，不是新建的
  const isNewlyBuilt = paidTotal + estimatedTotal <= buildBudget;
  let remaining = buildBudget;
  return costs.map(({ paid, estimated }) => {
    const cost = Math.min(remaining, paid + (isNewlyBuilt ? estimated : 0));
    remaining -= cost;
    return cost;
  });
}

/**
 * 造价记在动工的那一包，退款记在带取消的第一包；税收、维护费和剩下的零头都留在最后一包。
 *
 * 几包合计的资金变化和支出与拆开前一样。
 */
export function allocatePartMoney<T extends CostedPart>(
  parts: readonly T[],
  money: BatchMoney,
  estimateBuildCost: EstimateBuildCost,
): T[] {
  const lastIndex = parts.length - 1;
  const costs = listPartCosts(parts, money, estimateBuildCost).slice(0, lastIndex);
  const taxTotal = sumTaxByClass(money.taxReportedByClass);
  const refund = Math.max(0, money.moneyDelta + money.expenseReported - taxTotal);
  const refundIndex = parts.findIndex(isCancelPart);
  const deltas = costs.map((cost, i) => (i === refundIndex ? refund - cost : 0 - cost));
  return parts.map((part, i) => {
    const expenseReported = costs[i] ?? money.expenseReported - sumOf(costs);
    const moneyDelta = deltas[i] ?? money.moneyDelta - sumOf(deltas);
    return { ...part, moneyDelta, expenseReported };
  });
}
