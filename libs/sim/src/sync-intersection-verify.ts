/**
 * 服务端核对换路口的工程。
 *
 * 路口类型只存在完整存档里，服务端不知道换的是哪个路口，只核对钱和工期：付的钱必须是两个价格之一，
 * 工期不超过楼搬空的时间，退款和其他工程一样按时刻算。
 *
 * 换环岛的造价包含清掉占地里的森林。服务端也不知道清了哪几格，所以每收下一个换环岛的工程，就给
 * 一整块占地的已付清林额度，以后在这些格上动工时从额度里抵；工程取消时把额度收回来。
 */

import type { SyncConstruction } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { isIntersectionConversion } from './intersection-works';
import { ROUNDABOUT_TILE_COUNT } from './roundabout-footprint';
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

/** 收下的换环岛工程一共带来多少格清林额度。 */
export function sumConversionForestCredit(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  { money: { transportInfra } }: BalanceConfig,
): number {
  const conversions = [...constructionsMap.values()].filter(
    (work) =>
      isIntersectionConversion(work) && work.paid === transportInfra.roundaboutConversion.buildCost,
  );
  return conversions.length * ROUNDABOUT_TILE_COUNT;
}

/**
 * 取消换路口的工程，返回可以退的钱；`refund` 是按时刻算出来的退款。
 *
 * 换环岛带来的清林额度要收回，已经用掉的格数按清林的价格从付的钱里扣，不能清完林再把钱退回去。
 */
export function cancelIntersectionConversion(
  { paid }: Pick<SyncConstruction, 'paid'>,
  refund: number,
  paidForestCredit: { value: number },
  { money }: BalanceConfig,
): number {
  if (paid !== money.transportInfra.roundaboutConversion.buildCost) return refund;
  const revoked = Math.min(ROUNDABOUT_TILE_COUNT, paidForestCredit.value);
  paidForestCredit.value -= revoked;
  const usedTiles = ROUNDABOUT_TILE_COUNT - revoked;
  return Math.max(0, Math.min(refund, paid - usedTiles * money.clearForestPerTile));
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
