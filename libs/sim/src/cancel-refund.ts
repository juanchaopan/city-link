/** 工程取消时按剩余工期折算退款；玩家自己取消和路口消失时了结用同一个算法。 */

import type { SyncConstruction } from '@city-link/protocol';
import { mulDivFloor } from './fixed-math';

/** 一笔能退的钱在 `nowMs` 取消时实际退多少：撤销窗口内全额，之后按剩余工期比例向下取整。 */
export function prorateCancelRefund(
  { startedAt, finishAt, undoUntil }: SyncConstruction,
  refundableCost: number,
  nowMs: number,
): number {
  if (nowMs <= undoUntil) return refundableCost;
  const totalMs = Math.max(1, finishAt - startedAt);
  return mulDivFloor(refundableCost, Math.max(0, finishAt - nowMs), totalMs);
}
