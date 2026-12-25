/** 服务端核对工期时用的广告加速，和清林工程自己要清多久、最多可以等多久才开始。 */

import type { SyncConstruction } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { MAP_GRID_SIZE, MS_PER_SEC } from './sync-verify-types';

/** 按工程编号记下的广告加速秒数。 */
type AdSpeedups = Readonly<Record<number, number>>;

type EntityLookup = Pick<ReadonlyMap<number, unknown>, 'has'>;

/** 核对清林工期要查的工程、对象和加速。 */
interface ClearingContext {
  readonly constructionsMap: ReadonlyMap<number, SyncConstruction>;
  readonly objectsMap: EntityLookup;
  readonly roadsMap: EntityLookup;
  readonly railsMap: EntityLookup;
  readonly linesMap: EntityLookup;
  readonly adSpeedups: AdSpeedups;
  readonly isBaselineRebuild: boolean;
  readonly config: BalanceConfig;
}

/** 这个工程看广告一共缩短了多久。 */
export function getAdSpeedupMs(constructionId: number, adSpeedups: AdSpeedups): number {
  if (!Object.hasOwn(adSpeedups, constructionId)) return 0;
  return (adSpeedups[constructionId] ?? 0) * MS_PER_SEC;
}

/** 清林工程付的钱够清几格，就要清多久。 */
export function resolveClearingMs(
  { paid }: Pick<SyncConstruction, 'paid'>,
  { money, time }: BalanceConfig,
): number {
  const perTileCost = money.clearForestPerTile;
  const tiles = perTileCost > 0 ? Math.floor(paid / perTileCost) : 0;
  return tiles * time.constructionSec.clearForestPerTile * MS_PER_SEC;
}

/** 看不到清林前面的工程时最多认它等多久：路上的楼搬空，或者修一条横穿整张地图、全压着森林的路。 */
function resolveMaxUnseenWaitMs({ time: { constructionSec } }: BalanceConfig): number {
  const { clearForestPerTile, expropriateOrDisconnectVacate, fourLaneRoad } = constructionSec;
  const longestRoadSec = fourLaneRoad + MAP_GRID_SIZE * clearForestPerTile;
  return Math.max(expropriateOrDisconnectVacate, longestRoadSec) * MS_PER_SEC;
}

/**
 * 清林最多可以等多久才开始。
 *
 * 修路时选的环岛，占地里的林接在同时动工的路和别的环岛后面清，所以最多等它们按原来的工期一个接一个
 * 做完；看广告提前完工的，把缩短的时间加回来。前面的路可能在上报以前就取消了，服务端看不到，也分不出
 * 是不是单独清林，所以至少认 `resolveMaxUnseenWaitMs`。清林工程的对象编号是新分配的，指向别的对象的
 * 不是这样来的，不给等待时间。
 */
function resolveMaxClearingWaitMs(
  { id, objectId }: Pick<SyncConstruction, 'id' | 'objectId'>,
  startedAt: number,
  { constructionsMap, adSpeedups, config, ...entities }: ClearingContext,
): number {
  const { objectsMap, roadsMap, railsMap, linesMap } = entities;
  if ([objectsMap, roadsMap, railsMap, linesMap].some((map) => map.has(objectId))) return 0;
  const seenWaitMs = [...constructionsMap.values()]
    .filter((work) => work.id !== id && work.startedAt === startedAt && work.kind !== 'demolish')
    .reduce(
      (sum, work) => sum + work.finishAt - startedAt + getAdSpeedupMs(work.id, adSpeedups),
      0,
    );
  return Math.max(seenWaitMs, resolveMaxUnseenWaitMs(config));
}

/**
 * 清林工程最长的工期，连同开始以前等的时间。
 *
 * 工期放宽只影响退多少：退的钱不超过付过的，每退一格的钱就收回一格清林额度，再用这一格要重新付钱。
 *
 * 重建基线时前面的工程可能已经完工、不在存档里了，等了多久以存档为准。
 */
export function resolveMaxClearingMs(
  clearing: Pick<SyncConstruction, 'id' | 'objectId' | 'paid'>,
  startedAt: number,
  ctx: ClearingContext,
): number {
  if (ctx.isBaselineRebuild) return Number.MAX_SAFE_INTEGER;
  return (
    resolveClearingMs(clearing, ctx.config) + resolveMaxClearingWaitMs(clearing, startedAt, ctx)
  );
}
