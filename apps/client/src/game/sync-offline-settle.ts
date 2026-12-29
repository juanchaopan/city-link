/** 同步控制器使用的离线段结算与显示资金冻结辅助函数。 */

import type { CitySyncResult, OfflineClaimSummary, PendingCredit } from '@city-link/protocol';
import { isLateAccrualIgnored, type QueuedSyncBatch, type SyncAccrual } from '../net/sync-queue';
import type { MoneySmoother } from './money-smoother';

/** 顶栏资金显示冻结控制器：卡片开着时停在离开时的数，内部资金照常更新。 */
export interface DisplayMoneyFreeze {
  isFrozen(): boolean;
  getFrozenMoney(): number | null;
  freeze(money: number): void;
  unfreeze(smoother: MoneySmoother, nowMs: number, options?: { readonly smooth?: boolean }): number;
}

/** 创建顶栏资金显示冻结控制器。 */
export function createDisplayMoneyFreeze(): DisplayMoneyFreeze {
  let frozenMoney: number | null = null;
  return {
    isFrozen: () => frozenMoney !== null,
    getFrozenMoney: () => frozenMoney,
    freeze(money: number) {
      frozenMoney = Math.trunc(money);
    },
    unfreeze(smoother, nowMs, options) {
      const target = smoother.getMoney();
      if (frozenMoney === null) return smoother.getDisplayMoney();
      const prev = frozenMoney;
      frozenMoney = null;
      if (options?.smooth === false) {
        smoother.setImmediate(target);
      } else {
        smoother.setImmediate(prev);
        smoother.applyDelta(target - prev, nowMs, { smooth: true });
      }
      return smoother.getDisplayMoney();
    },
  };
}

/** 离线段资金落地结果。 */
export interface OfflineSyncMoneyOutcome {
  readonly newlyAppliedCredits: readonly PendingCredit[];
  readonly maintenanceDeducted: number;
  readonly frozenBeforeSettlement: boolean;
}

/** 判断一批同步结果是否包含被服务端忽略的后加自动收支。 */
export function extractIgnoredLateAccrual(
  batch: QueuedSyncBatch,
  result: CitySyncResult,
): SyncAccrual | null {
  if (!batch.lateAccrual) return null;
  return isLateAccrualIgnored(result) ? batch.lateAccrual : null;
}

/** 检查一张离线记录是不是三项全零（全零不出卡片、不冻结显示资金）。 */
export function isAllZeroOfflineClaimSummary(claim: OfflineClaimSummary): boolean {
  const tax =
    claim.taxByClass.residential +
    claim.taxByClass.commercial +
    claim.taxByClass.industrial +
    claim.taxByClass.agricultural;
  return tax === 0 && claim.maintenance === 0 && claim.tollsShown === 0;
}
