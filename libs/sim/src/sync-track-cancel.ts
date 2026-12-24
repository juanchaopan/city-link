/** 服务端核对取消在建的路、铁轨和道路改建：按工程的账退掉随取消消失的部分，别的线还占着的不退。 */

import type { SyncConstruction, SyncRailSegment, SyncRoadSegment } from '@city-link/protocol';
import { BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv, mulDivFloor } from './fixed-math';
import {
  computeRoadTileUnitCost,
  decodeRoadLevelCode,
  EMPTY_TILE_ROAD_INFO,
  encodeRoadLevelCode,
  getRoadTileTerrainMultBps,
  resolveRoadTileTerrainKind,
} from './road-geometry';
import { getEffectiveSegmentLength } from './sync-costs';
import { collectClearedForestTiles, rollbackClearedForest } from './sync-forest-rollback';
import type { ForestRollbackContext } from './sync-forest-rollback';
import { resolveGroundBaseKind } from './sync-rail-verify';
import { isSameRoadLayer, recordCancelledBuildRoadTileCredits } from './sync-road-verify';
import type { RemovedRoadTileCreditMap } from './sync-road-verify';
import type { StandingTiles } from './sync-standing-tiles';
import { isRefundable, RAIL_LEVEL_CODE } from './sync-work-ledger';
import type { WorkLedger, WorkLedgerBook } from './sync-work-ledger';

/** 取消路和铁轨的工程要读写的已核数据。 */
export interface TrackCancelContext extends ForestRollbackContext {
  readonly standing: StandingTiles;
  readonly ledgers: WorkLedgerBook;
  readonly cancelledRoadCredits: RemovedRoadTileCreditMap;
  readonly serverNow: number;
  readonly config: BalanceConfig;
}

/** 随工程取消拿掉的路或铁轨。 */
export type CancelledTrack =
  | { readonly kind: 'road'; readonly line: SyncRoadSegment }
  | { readonly kind: 'rail'; readonly line: SyncRailSegment };

/** 按剩余工期折算退款。 */
export type RefundOf = (paid: number) => number;

function createUnitCost(
  level: number,
  { terrain, config }: Pick<TrackCancelContext, 'terrain' | 'config'>,
): (tile: number) => number {
  const spec = decodeRoadLevelCode(level);
  return (tile) => {
    const baseKind = terrain ? resolveGroundBaseKind(terrain, tile) : 'flat';
    if (!spec) {
      const { buildCost } = config.money.transportInfra.railTrack;
      return mulDivFloor(buildCost, getRoadTileTerrainMultBps(baseKind, config), BPS_SCALE);
    }
    const { grade, elevated } = spec;
    const kind = resolveRoadTileTerrainKind(baseKind, grade, elevated, EMPTY_TILE_ROAD_INFO);
    return computeRoadTileUnitCost(grade, elevated, kind, config);
  };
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
 * 能退钱却没有账的，只有存档里还没有账的时候收下的工程。已经不能退钱的工程账已经清掉，
 * 差额无从查起，算没有抵过。
 */
function estimateLedger(
  work: SyncConstruction,
  line: SyncRailSegment,
  level: number,
  ctx: Pick<TrackCancelContext, 'terrain' | 'config' | 'serverNow'>,
): WorkLedger {
  const unitCostOf = createUnitCost(level, ctx);
  const costByTile = new Map(line.tiles.map((tile) => [tile, unitCostOf(tile)]));
  const fullCost = [...costByTile.values()].reduce((sum, cost) => sum + cost, 0);
  const paidOnTiles = Math.min(work.paid, fullCost);
  const wasHeld = isSameLayerUpgrade(work);
  const hasPrior = isRefundable(work, ctx.serverNow);
  const extraTiles = Math.max(0, getEffectiveSegmentLength(line) - line.tiles.length);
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

/** 取消新修的路或铁轨，返回退款；它已经从 `standing` 里拿掉。 */
export function refundCancelledTrack(
  work: SyncConstruction,
  { kind, line }: CancelledTrack,
  ctx: TrackCancelContext,
  refundOf: RefundOf,
): number {
  const recorded = ctx.ledgers.get(work.id);
  const level = kind === 'road' ? encodeRoadLevelCode(line.grade, line.elevated) : RAIL_LEVEL_CODE;
  const ledger = recorded ?? estimateLedger(work, line, level, ctx);
  const settled = ctx.standing.settleLedger(ledger, ctx.config);
  const perTile = ctx.config.money.clearForestPerTile;
  const forestTiles = collectClearedForestTiles([...line.tiles, ...ledger.tiles.keys()], ctx);
  const vacantCount = forestTiles.filter((tile) => !ctx.standing.isOccupied(tile)).length;
  const forestCost = Math.max(0, work.paid - settled.trackCost);
  const keptForestCost = recorded ? Math.max(0, forestCost - vacantCount * perTile) : 0;
  const refund = refundOf(Math.max(0, work.paid - settled.keptCost - keptForestCost));
  if (kind === 'road') {
    recordCancelledBuildRoadTileCredits(line, settled.restorableCost, ctx.cancelledRoadCredits);
  }
  const refundedForest = refund - (settled.trackCost - settled.keptCost);
  if (perTile > 0 && refundedForest > 0) {
    rollbackClearedForest(forestTiles, ceilDiv(refundedForest, perTile), ctx);
  }
  return refund;
}

/** 撤销已经完工的道路改建，返回退款；路已经换回原来的等级。 */
export function refundRevertedUpgrade(
  work: SyncConstruction,
  road: SyncRoadSegment,
  ctx: TrackCancelContext,
  refundOf: RefundOf,
): number {
  const ledger = ctx.ledgers.get(work.id) ?? estimateLedger(work, road, work.toLevel, ctx);
  const { keptCost } = ctx.standing.settleLedger(ledger, ctx.config);
  return refundOf(Math.max(0, work.paid - keptCost));
}
