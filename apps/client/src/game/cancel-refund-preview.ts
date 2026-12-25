/** 工地气泡上的预计退款，和点下取消时到账的数一致。 */

import type { SyncConstruction } from '@city-link/protocol';
import { computeRefundableCost, listLinkedClearings, prorateCancelRefund } from '@city-link/sim';
import type { CitySimSession } from './city-sim-types';

/** 取消一个工程时能退的一笔钱；一起取消的清林工程各有自己的工期，单独算一笔。 */
interface RefundPart {
  readonly work: SyncConstruction;
  readonly cost: number;
}

interface RefundPartsMemo {
  readonly cityVersion: number;
  readonly constructionId: number;
  readonly parts: readonly RefundPart[];
}

/** 气泡开着时每帧都要读；能退的造价要看全城的路，城市没变就沿用上次算的。 */
const MEMOS = new WeakMap<CitySimSession, RefundPartsMemo>();

function readRefundParts(
  session: CitySimSession,
  construction: SyncConstruction,
): readonly RefundPart[] {
  const cityVersion = session.getVersion();
  const { id: constructionId } = construction;
  const memo = MEMOS.get(session);
  if (memo?.cityVersion === cityVersion && memo.constructionId === constructionId) {
    return memo.parts;
  }
  const state = session.getState();
  const parts = [
    { work: construction, cost: computeRefundableCost(state, construction, session.getConfig()) },
    ...listLinkedClearings(state, construction).map((work) => ({ work, cost: work.paid })),
  ];
  MEMOS.set(session, { cityVersion, constructionId, parts });
  return parts;
}

/** 一个工程在 `nowMs` 取消能退多少。 */
export function estimateCancelRefund(
  session: CitySimSession,
  construction: SyncConstruction,
  nowMs: number,
): number {
  return readRefundParts(session, construction).reduce(
    (sum, { work, cost }) => sum + prorateCancelRefund(work, cost, nowMs),
    0,
  );
}
