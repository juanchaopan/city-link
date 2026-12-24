/**
 * 取消在建的路、铁轨和道路改建能退多少钱，客户端和服务端共用。
 *
 * 退的是这个工程自己付过、并且随取消一起消失的部分：同一层别的线还在用的格子不退造价，
 * 仍被占着的格子不退清林费。
 */

import type { SyncConstruction, SyncRoadSegment } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { ceilDiv, mulDivCeil, mulDivFloor } from './fixed-math';
import { computeRoadTileUnitCost, decodeRoadLevelCode } from './road-geometry';
import { isSameRoadLayer } from './sync-road-verify';
import { isRefundable, sumLedgerCost, withdrawPaid } from './work-ledger';
import type { LedgerTile, WorkLedger } from './work-ledger';

type RoadSpec = Pick<SyncRoadSegment, 'grade' | 'elevated'>;

/** 工程的对象拿掉以后，每一格上还有什么。 */
export interface TrackOccupancy {
  /** 有没有路、铁轨或设施。 */
  readonly isOccupied: (tile: number) => boolean;
  readonly hasRail: (tile: number) => boolean;
  /** 和 `spec` 同一层的路里等级最高的。 */
  readonly getTopSameLayerSpec: (spec: RoadSpec, tile: number) => RoadSpec | undefined;
}

/** 还留在别的线上、不能退的一格造价。 */
export interface KeptTileCost {
  readonly tile: number;
  readonly amount: number;
}

/** 一笔账现在能退和不能退的部分。 */
export interface LedgerSettlement {
  /** 造价的总额，不含清林费。 */
  readonly trackCost: number;
  /** 不能退的造价总额，等于 `keptTiles` 的和。 */
  readonly keptCost: number;
  readonly keptTiles: readonly KeptTileCost[];
  /** 靠同批移除的旧线抵掉、随取消空出来的造价。 */
  readonly restorableCost: number;
}

/** 取消一条线时的结算结果。 */
export interface TrackSettlement extends LedgerSettlement {
  /** 全额退款时能退的钱；过了撤销窗口再按剩余工期折算。 */
  readonly refundableCost: number;
  /** 不能退的清林费。 */
  readonly keptForestCost: number;
}

/**
 * 一格上还有别的路时，付的造价里不能退的部分。
 *
 * 剩下的路不比付钱时的等级低，就是用着这笔钱；低一些时只用着和它造价相当的部分。原来就有别的路时，
 * 低等级的那部分是别人付的；高速的等级都一样，另付的钱和剩下的高速无关。
 */
function computeKeptRoadCost(
  { amount, wasHeld }: LedgerTile,
  paidSpec: RoadSpec,
  heldSpec: RoadSpec,
  config: BalanceConfig,
): number {
  if (paidSpec.grade === 'highway') return wasHeld ? 0 : amount;
  const flatCostOf = ({ grade, elevated }: RoadSpec): number =>
    computeRoadTileUnitCost(grade, elevated, 'flat', config);
  const paidUnit = flatCostOf(paidSpec);
  const heldUnit = flatCostOf(heldSpec);
  if (heldUnit >= paidUnit) return amount;
  return wasHeld ? 0 : mulDivCeil(amount, heldUnit, paidUnit);
}

/** 账上每一格的造价还能不能退。 */
export function settleLedger(
  ledger: WorkLedger,
  occupancy: TrackOccupancy,
  config: BalanceConfig,
): LedgerSettlement {
  const spec = decodeRoadLevelCode(ledger.level);
  const keptTiles: KeptTileCost[] = [];
  let trackCost = ledger.extraCost;
  let keptCost = 0;
  let restorableCost = 0;
  for (const [tile, charge] of ledger.tiles) {
    trackCost += charge.amount;
    const heldSpec = spec && occupancy.getTopSameLayerSpec(spec, tile);
    const isHeld = spec ? heldSpec !== undefined : occupancy.hasRail(tile);
    if (!isHeld) {
      restorableCost += charge.restorable;
      continue;
    }
    const amount =
      spec && heldSpec ? computeKeptRoadCost(charge, spec, heldSpec, config) : charge.amount;
    if (amount <= 0) continue;
    keptCost += amount;
    keptTiles.push({ tile, amount });
  }
  return { trackCost, keptCost, keptTiles, restorableCost };
}

/** 取消新修的路或铁轨时要结算的内容。 */
export interface CancelledTrackWork {
  readonly paid: number;
  readonly ledger: WorkLedger;
  /** 账是动工时记下的，不是估算的；估算的分不清哪些是清林费，清林费全退。 */
  readonly isRecorded: boolean;
  /** 线和账上的格子里已经清掉的森林格。 */
  readonly clearedForestTiles: readonly number[];
}

/**
 * 结算取消新修的路或铁轨。
 *
 * 已付的钱超出造价的部分是清林费。已付的钱比造价少时，差额是由取消掉的工程付的，
 * 先抵掉不能退的部分。
 */
export function settleCancelledTrack(
  { paid, ledger, isRecorded, clearedForestTiles }: CancelledTrackWork,
  occupancy: TrackOccupancy,
  config: BalanceConfig,
): TrackSettlement {
  const settled = settleLedger(ledger, occupancy, config);
  const totalCost = Math.max(paid, settled.trackCost);
  const vacantCount = clearedForestTiles.filter((tile) => !occupancy.isOccupied(tile)).length;
  const vacantForestCost = vacantCount * config.money.clearForestPerTile;
  const forestCost = totalCost - settled.trackCost;
  const keptForestCost = isRecorded ? Math.max(0, forestCost - vacantForestCost) : 0;
  const leftCost = totalCost - settled.keptCost - keptForestCost;
  return { ...settled, keptForestCost, refundableCost: Math.max(0, Math.min(paid, leftCost)) };
}

/** 退款里有清林费时，要恢复成森林的格子：按原来的顺序取没被占着的。 */
export function listRestoredForest(
  { clearedForestTiles }: Pick<CancelledTrackWork, 'clearedForestTiles'>,
  { trackCost, keptCost }: LedgerSettlement,
  refund: number,
  { isOccupied }: TrackOccupancy,
  { money: { clearForestPerTile } }: BalanceConfig,
): number[] {
  const refundedForest = refund - (trackCost - keptCost);
  if (clearForestPerTile <= 0 || refundedForest <= 0) return [];
  return clearedForestTiles
    .filter((tile) => !isOccupied(tile))
    .slice(0, ceilDiv(refundedForest, clearForestPerTile));
}

/** 取消道路改建时要结算的内容。 */
export interface CancelledUpgradeWork {
  readonly paid: number;
  readonly ledger: WorkLedger;
  /** 还有别的改建靠这个工程付的钱给这一格换等级。 */
  readonly isSharedTile: (tile: number) => boolean;
  /** 已经完工时，路换回原来等级以后每一格上还有什么；还没完工时没有。 */
  readonly occupancyAfterRevert: TrackOccupancy | undefined;
}

/** 取消道路改建能退的钱：别的改建和已经换好等级的路还在用的部分不退。 */
export function computeUpgradeRefund(
  { paid, ledger, isSharedTile, occupancyAfterRevert }: CancelledUpgradeWork,
  config: BalanceConfig,
): number {
  const ownTiles = new Map([...ledger.tiles].filter(([tile]) => !isSharedTile(tile)));
  const own = { ...ledger, tiles: ownTiles };
  const ledgerCost = sumLedgerCost(ledger);
  const left = withdrawPaid(paid, ledgerCost, ledgerCost - sumLedgerCost(own));
  if (!occupancyAfterRevert) return left;
  return Math.max(0, left - settleLedger(own, occupancyAfterRevert, config).keptCost);
}

function isSameLayerUpgrade({ kind, fromLevel, toLevel }: SyncConstruction): boolean {
  const from = decodeRoadLevelCode(fromLevel);
  const to = decodeRoadLevelCode(toLevel);
  return kind === 'upgrade' && !!from && !!to && isSameRoadLayer(from, to);
}

/**
 * 没有记账的工程：付的钱按造价比例摊到现在的每一格上，超出造价的是清林费，不够造价的差额是靠
 * 移除的旧线抵掉的。
 *
 * 能退钱却没有账的，只有存档里还没有账的时候动工的工程。已经不能退钱的工程账已经清掉，
 * 差额无从查起，算没有抵过。
 */
export function estimateLedger(
  work: SyncConstruction,
  line: { readonly tiles: readonly number[]; readonly length: number },
  level: number,
  unitCostOf: (tile: number) => number,
  nowMs: number,
): WorkLedger {
  const costByTile = new Map(line.tiles.map((tile) => [tile, unitCostOf(tile)]));
  const fullCost = [...costByTile.values()].reduce((sum, cost) => sum + cost, 0);
  const paidOnTiles = Math.min(work.paid, fullCost);
  const wasHeld = isSameLayerUpgrade(work);
  const hasPrior = isRefundable(work, nowMs);
  const extraTiles = Math.max(0, line.length - line.tiles.length);
  return {
    level,
    extraCost: Math.min(work.paid - paidOnTiles, extraTiles * unitCostOf(line.tiles[0] ?? 0)),
    tiles: new Map(
      [...costByTile].map(([tile, cost]) => {
        const amount = mulDivFloor(cost, paidOnTiles, Math.max(1, fullCost));
        return [tile, { amount, restorable: hasPrior ? cost - amount : 0, wasHeld }];
      }),
    ),
  };
}
