/**
 * 服务端核对换路口的工程。
 *
 * 路口类型只存在完整存档里，服务端不知道换的是哪个路口，只核对钱和工期：付的钱必须是两个价格之一，
 * 工期不超过楼搬空的时间，退款和其他工程一样按时刻算。
 */

import type { SyncConstruction } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { isIntersectionConversion } from './intersection-works';
import { MS_PER_SEC } from './sync-verify-types';

/** 工程的对象编号只是一个批次编号，不能指向任何已有的对象。 */
type EntityLookup = Pick<ReadonlyMap<number, unknown>, 'has'>;

/** 付的钱是不是换环岛或换回红绿灯的价格，而且没有冒用别的对象。 */
export function isValidIntersectionConversion(
  { objectId, paid }: Pick<SyncConstruction, 'objectId' | 'paid'>,
  entityMaps: readonly EntityLookup[],
  { money: { transportInfra } }: BalanceConfig,
): boolean {
  const { roundaboutConversion, signalConversion } = transportInfra;
  const isKnownPrice =
    paid === roundaboutConversion.buildCost || paid === signalConversion.buildCost;
  return isKnownPrice && !entityMaps.some((map) => map.has(objectId));
}

/** 最多要多少毫秒：换环岛等楼搬空，换回红绿灯当场完工。占地上没有楼时环岛也当场完工，所以没有下限。 */
export function getMaxIntersectionConversionMs(paid: number, config: BalanceConfig): number {
  const { money, time } = config;
  return paid === money.transportInfra.roundaboutConversion.buildCost
    ? time.constructionSec.expropriateOrDisconnectVacate * MS_PER_SEC
    : 0;
}

/** 删掉已经换好、也过了撤销窗口的工程；它们不会再退钱。 */
export function pruneFinishedIntersectionConversions(
  constructionsMap: Map<number, SyncConstruction>,
  serverNow: number,
): void {
  for (const [id, construction] of constructionsMap) {
    const { finishAt, undoUntil } = construction;
    if (isIntersectionConversion(construction) && serverNow > undoUntil && serverNow >= finishAt) {
      constructionsMap.delete(id);
    }
  }
}
