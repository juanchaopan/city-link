/** 把模拟推进一帧时自己取消的工程转成同步通道的入参。 */

import type { SimSchedulerEvent } from '@city-link/sim';
import type { BuildSyncBatchInput } from './build-sync-input';

/**
 * 路口消失时取消的换路口工程，一笔一份入参；要在这一帧的其他改动之前入队。
 *
 * 退的钱模拟里已经加过，这里只上报。服务端按收到的时刻折算退款，所以要马上发送。
 */
export function listConversionCancelInputs(
  events: readonly SimSchedulerEvent[],
): BuildSyncBatchInput[] {
  return events.flatMap((event) =>
    event.type === 'conversion_cancelled'
      ? [
          {
            moneyDelta: event.refunded,
            changes: {
              constructionsCancel: {
                cancelledIds: [event.constructionId],
                clientCancelledBorderConstructionIds: [],
              },
            },
            flushImmediately: true,
          },
        ]
      : [],
  );
}
