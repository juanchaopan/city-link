/**
 * 几条路都经过的格子，改建时只由一个工程付钱，别的改建免单。客户端和服务端共用。
 *
 * 免单靠的是别人付的那笔钱，所以只要免单的改建还在，那笔钱就不能退：
 * - 免单的改建还没完工时，它经过的免单格子按已经修好算，付钱的工程取消时不退这些格子。
 * - 免单的改建完工时，由别的改建付的钱挪到它的账上，和修好的路一起留着；由新修的路付的钱不用挪，
 *   修好的路占着这些格子，新修的路取消时本来就不退。
 * - 免单的改建自己取消或者随路移除以后，付钱的工程又能全额退。
 */

import type { SyncConstruction } from '@city-link/protocol';
import { decodeRoadLevelCode, encodeRoadLevelCode } from './road-geometry';
import type { TrackOccupancy } from './track-refund';
import type { LedgerTile, WorkLedger } from './work-ledger';
import { UNPAID_TILE } from './work-ledger';

const TILE_COUNT = 0x10000;

/** 一个工程和它的账。 */
export interface LedgeredWork {
  readonly work: SyncConstruction;
  readonly ledger: WorkLedger;
}

/** 有没有改建在这一格免单换到 `level`。 */
export type WaivedTileLookup = (level: number, tile: number) => boolean;

/** 按等级和格子建索引用的键。 */
export function levelTileKey(level: number, tile: number): number {
  return level * TILE_COUNT + tile;
}

/** 一个改建免单的格子：往贵的等级改，自己的账上却没有付钱。往便宜的等级改本来就不收钱，不算免单。 */
export function listWaivedTiles({ work, ledger }: LedgeredWork): number[] {
  if (work.kind !== 'upgrade' || work.fromLevel >= work.toLevel) return [];
  return [...ledger.tiles].flatMap(([tile, { amount }]) => (amount === 0 ? [tile] : []));
}

/** 取消工程以前，按留下来的工程建好免单格子的索引。 */
export function createWaivedTileLookup(remaining: Iterable<LedgeredWork>): WaivedTileLookup {
  const waived = new Set<number>();
  for (const item of remaining) {
    for (const tile of listWaivedTiles(item)) waived.add(levelTileKey(item.ledger.level, tile));
  }
  return (level, tile) => waived.has(levelTileKey(level, tile));
}

/** 把免单的格子当成已经修好：取消付钱的路时，这些格子的钱和有路占着时一样不退。 */
export function countWaivedAsBuilt(
  occupancy: TrackOccupancy,
  isWaivedTile: WaivedTileLookup,
): TrackOccupancy {
  return {
    ...occupancy,
    getTopSameLayerSpec: (spec, tile) =>
      isWaivedTile(encodeRoadLevelCode(spec.grade, spec.elevated), tile)
        ? spec
        : occupancy.getTopSameLayerSpec(spec, tile),
  };
}

/**
 * 改建换到 `level` 时，这一格付的钱能不能让别的改建共用。
 *
 * 从别的高速中间穿过的格子每条高速各付各的，不能共用。
 */
export function isShareableCharge(level: number, { amount, wasHeld }: LedgerTile): boolean {
  if (amount <= 0) return false;
  return !(wasHeld && decodeRoadLevelCode(level)?.grade === 'highway');
}

/** 把一格付的钱从一个工程的账挪到另一个工程的账，返回挪走的造价。 */
export function moveTileCharge(from: WorkLedger, to: WorkLedger, tile: number): number {
  const charge = from.tiles.get(tile) ?? UNPAID_TILE;
  from.tiles.set(tile, UNPAID_TILE);
  to.tiles.set(tile, charge);
  return charge.amount;
}
