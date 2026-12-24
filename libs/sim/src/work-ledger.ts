/**
 * 工程的账：在建的路和铁轨在每一格上付了多少钱，取消时才知道哪些钱能退。客户端和服务端共用。
 *
 * 退款只退这个工程自己付过、并且随取消一起消失的部分。别的线免费盖在同一格上时，那一格的钱就留在
 * 那条线上；它再换到别的层，钱跟着它走，从原来的工程里扣掉。
 */

import type { SyncConstruction, SyncRoadSegment } from '@city-link/protocol';
import type { VerifiedWorkCharge, VerifiedWorkLedger } from './codec-work-ledgers';
import type { TileCharge } from './line-billing';

/** 铁轨在账里的等级编码。 */
export const RAIL_LEVEL_CODE = 0;

/** 一格上付的钱。 */
export type LedgerTile = Omit<TileCharge, 'tile'>;

/** 一个工程的账；同一格付过几次时合成一条。 */
export interface WorkLedger {
  /** 道路等级编码，铁轨为 `RAIL_LEVEL_CODE`。 */
  readonly level: number;
  /** 上报长度比格数多出来的部分付的钱。 */
  readonly extraCost: number;
  readonly tiles: Map<number, LedgerTile>;
}

/** 一条线在一批里付的造价。 */
export interface LineCharges extends Pick<WorkLedger, 'level' | 'extraCost'> {
  readonly charges: readonly TileCharge[];
}

/** 工程经过、但没有付钱的格子。 */
export const UNPAID_TILE: LedgerTile = { amount: 0, restorable: 0, wasHeld: true };

/** 一格都没付过钱的账。 */
export function createEmptyLedger(level: number): WorkLedger {
  return { level, extraCost: 0, tiles: new Map() };
}

/** 把新付的钱并进原来的账；等级以新付的为准。 */
export function mergeCharges(
  known: WorkLedger,
  { level, extraCost, charges }: LineCharges,
): WorkLedger {
  const { tiles } = known;
  for (const { tile, amount, restorable, wasHeld } of charges) {
    const paid = tiles.get(tile) ?? UNPAID_TILE;
    tiles.set(tile, {
      amount: paid.amount + amount,
      restorable: Math.max(paid.restorable, restorable),
      wasHeld: paid.wasHeld && wasHeld,
    });
  }
  return { level, extraCost: known.extraCost + extraCost, tiles };
}

/** 账上造价的总额，不含清林费。 */
export function sumLedgerCost({ extraCost, tiles }: WorkLedger): number {
  let sum = extraCost;
  for (const { amount } of tiles.values()) sum += amount;
  return sum;
}

/**
 * 账上没有付钱的格子。
 *
 * 一笔里几截改建都经过的格子只由其中一截付钱，在另外几截的账上就是没有付钱的。
 */
export function listUnpaidTiles({ tiles }: WorkLedger): number[] {
  return [...tiles].flatMap(([tile, { amount }]) => (amount === 0 ? [tile] : []));
}

/** 从存档的样子还原一份账。 */
export function fromStoredLedger({ level, extraCost, charges }: VerifiedWorkLedger): WorkLedger {
  const tiles = new Map<number, LedgerTile>();
  for (const { tiles: group, ...charge } of charges) {
    for (const tile of group) tiles.set(tile, charge);
  }
  return { level, extraCost, tiles };
}

/** 换成存档的样子：付的钱相同的格子合成一组。 */
export function toStoredLedger(constructionId: number, ledger: WorkLedger): VerifiedWorkLedger {
  const groups = new Map<string, VerifiedWorkCharge & { readonly tiles: number[] }>();
  for (const [tile, charge] of ledger.tiles) {
    const key = `${String(charge.amount)}:${String(charge.restorable)}:${String(charge.wasHeld)}`;
    const group = groups.get(key);
    if (group) group.tiles.push(tile);
    else groups.set(key, { ...charge, tiles: [tile] });
  }
  const { level, extraCost } = ledger;
  return { constructionId, level, extraCost, charges: [...groups.values()] };
}

/** 工程还在撤销窗口里或者还没完工，取消时可能退钱。 */
export function isRefundable(
  { undoUntil, finishAt }: Pick<SyncConstruction, 'undoUntil' | 'finishAt'>,
  nowMs: number,
): boolean {
  return nowMs <= undoUntil || nowMs < finishAt;
}

/**
 * 工程的账还有没有用。
 *
 * 能退钱时要靠它算退款。改建过了完工时刻、完工却还没报上来时，要靠它认出哪些格子已经由别的改建
 * 付过钱，所以留到工程了结。
 */
export function needsLedger(
  work: Pick<SyncConstruction, 'kind' | 'undoUntil' | 'finishAt'>,
  nowMs: number,
): boolean {
  return work.kind === 'upgrade' || isRefundable(work, nowMs);
}

/** 判断改建工程付过钱的格子和路现在的走向是不是一样；没有记账时算一样。 */
export function coversSameTiles(
  ledger: WorkLedger | undefined,
  road: Pick<SyncRoadSegment, 'tiles'>,
): boolean {
  if (!ledger) return true;
  const tiles = new Set(road.tiles);
  return tiles.size === ledger.tiles.size && [...tiles].every((tile) => ledger.tiles.has(tile));
}

/**
 * 从一个工程已付的钱里扣走 `amount`，返回剩下的。
 *
 * 付的钱比造价少时，差额是由取消掉的工程付的，先从差额里扣。
 */
export function withdrawPaid(paid: number, ledgerCost: number, amount: number): number {
  const paidByOthers = Math.max(0, ledgerCost - paid);
  return Math.max(0, paid - Math.max(0, amount - paidByOthers));
}
