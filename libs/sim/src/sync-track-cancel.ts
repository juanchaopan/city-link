/** 服务端核对取消在建的路、铁轨和道路改建：按工程的账退掉随取消消失的部分，别的线还占着的不退。 */

import type { SyncConstruction, SyncRailSegment, SyncRoadSegment } from '@city-link/protocol';
import { BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { mulDivFloor } from './fixed-math';
import {
  computeRoadTileUnitCost,
  decodeRoadLevelCode,
  EMPTY_TILE_ROAD_INFO,
  encodeRoadLevelCode,
  getRoadTileTerrainMultBps,
  resolveRoadTileTerrainKind,
} from './road-geometry';
import { countWaivedAsBuilt } from './shared-charges';
import type { WaivedTileLookup } from './shared-charges';
import { getEffectiveSegmentLength } from './sync-costs';
import { collectClearedForestTiles } from './sync-forest-rollback';
import type { ForestRollbackContext } from './sync-forest-rollback';
import { resolveGroundBaseKind } from './sync-rail-verify';
import { recordCancelledBuildRoadTileCredits } from './sync-road-verify';
import type { RemovedRoadTileCreditMap } from './sync-road-verify';
import type { StandingTiles } from './sync-standing-tiles';
import type { WorkLedgerBook } from './sync-work-ledger';
import {
  computeUpgradeRefund,
  estimateLedger,
  listRestoredForest,
  settleCancelledTrack,
} from './track-refund';
import { RAIL_LEVEL_CODE } from './work-ledger';
import type { WorkLedger } from './work-ledger';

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

/** 取消的道路改建。 */
export interface CancelledRoadUpgrade {
  readonly work: SyncConstruction;
  readonly road: SyncRoadSegment;
  /** 改建已经完工，路已经换回原来的等级。 */
  readonly isReverted: boolean;
  /** 留下来的改建里，有没有靠别人付的钱换等级的格子。 */
  readonly isWaivedTile: WaivedTileLookup;
}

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

/** 工程动工时记下的账；没有时按地形估算。 */
function readLedger(
  work: SyncConstruction,
  line: SyncRailSegment,
  level: number,
  ctx: TrackCancelContext,
): WorkLedger {
  return (
    ctx.ledgers.get(work.id) ??
    estimateLedger(
      work,
      { tiles: line.tiles, length: getEffectiveSegmentLength(line) },
      level,
      createUnitCost(level, ctx),
      ctx.serverNow,
    )
  );
}

/** 取消新修的路或铁轨，返回退款；它已经从 `standing` 里拿掉，留下来的改建还靠它免单的格子不退。 */
export function refundCancelledTrack(
  work: SyncConstruction,
  { kind, line }: CancelledTrack,
  isWaivedTile: WaivedTileLookup,
  ctx: TrackCancelContext,
  refundOf: RefundOf,
): number {
  const { config, clearedForestSet } = ctx;
  const level = kind === 'road' ? encodeRoadLevelCode(line.grade, line.elevated) : RAIL_LEVEL_CODE;
  const ledger = readLedger(work, line, level, ctx);
  const cancelled = {
    paid: work.paid,
    ledger,
    isRecorded: ctx.ledgers.get(work.id) !== undefined,
    clearedForestTiles: collectClearedForestTiles([...line.tiles, ...ledger.tiles.keys()], ctx),
  };
  const occupancy = countWaivedAsBuilt(ctx.standing.toOccupancy(config), isWaivedTile);
  const settled = settleCancelledTrack(cancelled, occupancy, config);
  const refund = refundOf(settled.refundableCost);
  if (kind === 'road') {
    recordCancelledBuildRoadTileCredits(line, settled.restorableCost, ctx.cancelledRoadCredits);
  }
  for (const tile of listRestoredForest(cancelled, settled, refund, occupancy, config)) {
    clearedForestSet.delete(tile);
  }
  return refund;
}

/** 取消道路改建，返回退款。 */
export function refundCancelledUpgrade(
  { work, road, isReverted, isWaivedTile }: CancelledRoadUpgrade,
  ctx: TrackCancelContext,
  refundOf: RefundOf,
): number {
  const { config, standing } = ctx;
  const cancelled = {
    paid: work.paid,
    ledger: readLedger(work, road, work.toLevel, ctx),
    isWaivedTile: (tile: number) => isWaivedTile(work.toLevel, tile),
    occupancyAfterRevert: isReverted ? standing.toOccupancy(config) : undefined,
  };
  return refundOf(computeUpgradeRefund(cancelled, config));
}
