/**
 * 划区时，环岛已经清掉的森林不再收清林费。
 *
 * 服务端不知道换环岛清了哪几格，只留着一笔清林额度，所以在这些格上划区时，它仍按有森林算出要付
 * 清林费。玩家少付的部分在额度的富余里抵掉；富余是额度减去各分区里已经预付、还没清掉的格数。
 */

import type { BalanceConfig } from './config/types';
import { ceilDiv, clampInt } from './fixed-math';
import { countBrushZoneForestTiles } from './sync-building-verify';
import type { SimTerrainView } from './terrain-view';
import type { VerifiedCityState } from './verified-codec';

/** 这一批新划的分区里，最多有几格可以用额度抵清林费。 */
export function countWaivableZoneForestTiles(
  {
    newlyZonedForestTiles,
    paidForestCredit,
    zoneGrid,
    clearedForestSet,
  }: {
    readonly newlyZonedForestTiles: number;
    /** 这一批收支都算完以后的额度，已经包含新划分区预付的格数。 */
    readonly paidForestCredit: number;
    readonly zoneGrid: Uint8Array;
    readonly clearedForestSet: ReadonlySet<number>;
  },
  terrain: SimTerrainView | undefined,
): number {
  if (!terrain || newlyZonedForestTiles === 0) return 0;
  const prepaidTiles = countBrushZoneForestTiles(zoneGrid, terrain, (tile) =>
    clearedForestSet.has(tile),
  );
  return clampInt(paidForestCredit - prepaidTiles, 0, newlyZonedForestTiles);
}

/** 玩家少付了 `shortfall`，要抵几格清林费才补得上，最多 `waivableTiles` 格。 */
export function countWaivedZoneForestTiles(
  shortfall: number,
  waivableTiles: number,
  { money: { clearForestPerTile } }: BalanceConfig,
): number {
  if (shortfall <= 0 || waivableTiles <= 0 || clearForestPerTile <= 0) return 0;
  return Math.min(waivableTiles, ceilDiv(shortfall, clearForestPerTile));
}

/** 从额度里扣掉抵用的格数；这一批的划区撤销时，抵掉的格子也不退清林费。 */
export function settleWaivedZoneForest(
  state: VerifiedCityState,
  previousWindows: VerifiedCityState['zoneUndoWindows'],
  waivedTiles: number,
): VerifiedCityState {
  if (waivedTiles === 0) return state;
  const previousIds = new Set(previousWindows.map(({ constructionId }) => constructionId));
  return {
    ...state,
    paidForestCredit: state.paidForestCredit - waivedTiles,
    zoneUndoWindows: state.zoneUndoWindows.map((window) =>
      previousIds.has(window.constructionId)
        ? window
        : { ...window, forestTilesPaid: Math.max(0, window.forestTilesPaid - waivedTiles) },
    ),
  };
}
