/** 工地气泡上的预计退款，和点下取消时到账的数一致。 */

import type { SyncConstruction } from '@city-link/protocol';
import { computeRefundableCost, prorateCancelRefund } from '@city-link/sim';
import type { CitySimSession } from './city-sim-types';

interface RefundableCostMemo {
  readonly cityVersion: number;
  readonly constructionId: number;
  readonly cost: number;
}

/** 气泡开着时每帧都要读；能退的造价要看全城的路，城市没变就沿用上次算的。 */
const MEMOS = new WeakMap<CitySimSession, RefundableCostMemo>();

function readRefundableCost(session: CitySimSession, construction: SyncConstruction): number {
  const cityVersion = session.getVersion();
  const { id: constructionId } = construction;
  const memo = MEMOS.get(session);
  if (memo?.cityVersion === cityVersion && memo.constructionId === constructionId) return memo.cost;
  const cost = computeRefundableCost(session.getState(), construction, session.getConfig());
  MEMOS.set(session, { cityVersion, constructionId, cost });
  return cost;
}

/** 一个工程在 `nowMs` 取消能退多少。 */
export function estimateCancelRefund(
  session: CitySimSession,
  construction: SyncConstruction,
  nowMs: number,
): number {
  return prorateCancelRefund(construction, readRefundableCost(session, construction), nowMs);
}
