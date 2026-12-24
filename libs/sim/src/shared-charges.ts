/**
 * 一笔里几截改建都经过的格子只由其中一截付钱，另外几截的账上记 0。客户端和服务端共用。
 *
 * 钱跟着修好的路走：没付钱的一截先完工时，这一格的钱从付钱的工程挪到它的账上，付钱的工程再取消就
 * 不退这一格。
 */

import { decodeRoadLevelCode } from './road-geometry';
import type { LedgerTile, WorkLedger } from './work-ledger';
import { UNPAID_TILE } from './work-ledger';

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
