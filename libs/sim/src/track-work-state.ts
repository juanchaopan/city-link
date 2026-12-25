/** 城市状态里在建路和铁轨的账：动工时记账，路换层或完工时把钱带走，取消前算出能退多少。 */

import type { SyncConstruction, SyncRoadSegment } from '@city-link/protocol';
import { decodeRoadGrade } from './codec-sections';
import type { BalanceConfig } from './config/types';
import { ceilDiv } from './fixed-math';
import type { KeptTileCharge, KeptTileLayer } from './kept-charges';
import type { TileCharge } from './line-billing';
import { computeRoadTileUnitCost, decodeRoadLevelCode, encodeRoadLevelCode } from './road-geometry';
import {
  countWaivedAsBuilt,
  createWaivedTileLookup,
  isShareableCharge,
  listWaivedTiles,
  moveTileCharge,
} from './shared-charges';
import type { LedgeredWork } from './shared-charges';
import {
  getRailSegment,
  getRoadSegment,
  getRoadSegmentTiles,
  isForestCleared,
  upsertConstruction,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { isSameRoadLayer } from './sync-road-verify';
import {
  computeUpgradeRefund,
  estimateLedger,
  listRestoredForest,
  settleCancelledTrack,
} from './track-refund';
import type { TrackOccupancy } from './track-refund';
import {
  createEmptyLedger,
  mergeCharges,
  RAIL_LEVEL_CODE,
  sumLedgerCost,
  withdrawPaid,
} from './work-ledger';
import type { WorkLedger } from './work-ledger';

type RoadSpec = Pick<SyncRoadSegment, 'grade' | 'elevated'>;

/** 占着格子的一条路。 */
interface StandingRoad extends RoadSpec {
  readonly tiles: Iterable<number>;
}

/** 一条路或铁轨的走向和付钱的等级。 */
interface PaidLine {
  readonly id: number;
  readonly tiles: readonly number[];
  readonly length: number;
  readonly level: number;
}

/** 动工时在一格上付的钱。 */
export type TrackTileCharge = Omit<TileCharge, 'restorable'>;

/** 一条路或铁轨工程在每一格上付的钱。 */
export interface TrackCharges {
  /** 道路等级编码，铁轨为 `RAIL_LEVEL_CODE`。 */
  readonly level: number;
  readonly charges: readonly TrackTileCharge[];
}

/** 给刚动工的路或铁轨工程记账。 */
export function recordWorkLedger(
  state: CitySimState,
  constructionId: number,
  { level, charges }: TrackCharges,
): void {
  const line = {
    level,
    extraCost: 0,
    charges: charges.map((charge) => ({ ...charge, restorable: 0 })),
  };
  state.workLedgers.set(constructionId, mergeCharges(createEmptyLedger(level), line));
}

/** 从账上拿走这些格子，返回它们付过的造价。 */
function takeTiles({ tiles: ledgerTiles }: WorkLedger, tiles: readonly number[]): number {
  let taken = 0;
  for (const tile of tiles) {
    taken += ledgerTiles.get(tile)?.amount ?? 0;
    ledgerTiles.delete(tile);
  }
  return taken;
}

/**
 * 一条路带着这些格子换到别的层：它在原来那一层付过的造价抵给了新的一层，
 * 付这笔钱的工程不能再退。
 */
export function movePaymentsOffLayer(
  state: CitySimState,
  spec: RoadSpec,
  tiles: readonly number[],
): void {
  for (const [id, ledger] of state.workLedgers) {
    const paidSpec = decodeRoadLevelCode(ledger.level);
    const work = state.constructions.get(id);
    if (!work || !paidSpec || !isSameRoadLayer(paidSpec, spec)) continue;
    const ledgerCost = sumLedgerCost(ledger);
    const paid = withdrawPaid(work.paid, ledgerCost, takeTiles(ledger, tiles));
    if (paid !== work.paid) upsertConstruction(state, { ...work, paid });
  }
}

/** 拿掉一个工程以后还留着的工程和它们的账；同一个对象上的工程跟着对象走，不算。 */
function listRemainingWorks(
  state: CitySimState,
  { id, objectId }: Pick<SyncConstruction, 'id' | 'objectId'>,
): LedgeredWork[] {
  return [...state.workLedgers].flatMap(([otherId, ledger]) => {
    const work = state.constructions.get(otherId);
    return work && otherId !== id && work.objectId !== objectId ? [{ work, ledger }] : [];
  });
}

/** 别的换到同一等级的改建，按工程编号升序。 */
function listOtherUpgrades(state: CitySimState, upgrade: SyncConstruction): LedgeredWork[] {
  return listRemainingWorks(state, upgrade)
    .filter(({ work, ledger }) => work.kind === 'upgrade' && ledger.level === upgrade.toLevel)
    .sort((a, b) => a.work.id - b.work.id);
}

/**
 * 一个改建完工了：它经过的格子由别的改建付过钱时，钱挪到它的账上，和修好的路一起留着。
 * 有几个改建付过时，挪编号最小的那一个的。
 */
export function takeSharedPayments(state: CitySimState, constructionId: number): void {
  const work = state.constructions.get(constructionId);
  const ledger = state.workLedgers.get(constructionId);
  if (!work || !ledger) return;
  const waivedTiles = new Set(listWaivedTiles({ work, ledger }));
  if (waivedTiles.size === 0) return;
  let received = 0;
  for (const payer of listOtherUpgrades(state, work)) {
    const ledgerCost = sumLedgerCost(payer.ledger);
    let moved = 0;
    for (const [tile, charge] of payer.ledger.tiles) {
      if (!waivedTiles.has(tile) || !isShareableCharge(ledger.level, charge)) continue;
      moved += moveTileCharge(payer.ledger, ledger, tile);
      waivedTiles.delete(tile);
    }
    if (moved === 0) continue;
    const paid = withdrawPaid(payer.work.paid, ledgerCost, moved);
    upsertConstruction(state, { ...payer.work, paid });
    received += payer.work.paid - paid;
  }
  if (received > 0) upsertConstruction(state, { ...work, paid: work.paid + received });
}

function listOtherRoads(state: CitySimState, exceptId: number): StandingRoad[] {
  const { roads } = state;
  return Array.from({ length: roads.count }, (_, slot) => slot)
    .filter((slot) => roads.id[slot] !== exceptId)
    .map((slot) => ({
      grade: decodeRoadGrade(roads.grade[slot] ?? 0),
      elevated: roads.elevated[slot] === 1,
      tiles: getRoadSegmentTiles(state, slot),
    }));
}

function groupRoadsByTile(
  roads: readonly StandingRoad[],
  tiles: ReadonlySet<number>,
): Map<number, RoadSpec[]> {
  const byTile = new Map<number, RoadSpec[]>();
  for (const road of roads) {
    for (const tile of road.tiles) {
      if (!tiles.has(tile)) continue;
      const specs = byTile.get(tile);
      if (specs) specs.push(road);
      else byTile.set(tile, [road]);
    }
  }
  return byTile;
}

function collectOtherRailTiles(state: CitySimState, exceptId: number): Set<number> {
  const rails = [...state.rails.values(), ...state.pendingRails.values()];
  return new Set(rails.filter(({ id }) => id !== exceptId).flatMap(({ tiles }) => tiles));
}

/**
 * 拿掉一条线以后，`tiles` 这些格子上还有什么。
 *
 * `reverted` 是这条线退回原来等级后的样子；整条拿掉时没有。
 */
function surveyTiles(
  state: CitySimState,
  tiles: ReadonlySet<number>,
  exceptId: number,
  config: BalanceConfig,
  reverted: readonly StandingRoad[] = [],
): TrackOccupancy {
  const roadsByTile = groupRoadsByTile([...listOtherRoads(state, exceptId), ...reverted], tiles);
  const railTiles = collectOtherRailTiles(state, exceptId);
  const flatCostOf = ({ grade, elevated }: RoadSpec): number =>
    computeRoadTileUnitCost(grade, elevated, 'flat', config);
  return {
    isOccupied: (tile) =>
      roadsByTile.has(tile) || railTiles.has(tile) || (state.facilityGrid[tile] ?? 0) > 0,
    hasRail: (tile) => railTiles.has(tile),
    getTopSameLayerSpec: (spec, tile) =>
      roadsByTile
        .get(tile)
        ?.filter((road) => isSameRoadLayer(road, spec))
        .sort((a, b) => flatCostOf(b) - flatCostOf(a))[0],
  };
}

function getKeptLayer(level: number): KeptTileLayer {
  const spec = decodeRoadLevelCode(level);
  if (!spec) return 'rail';
  if (spec.grade !== 'highway') return 'normal_road';
  return spec.elevated ? 'elevated_highway' : 'ground_highway';
}

/** 取消一个路或铁轨工程以前算好的结果。 */
export interface TrackWorkSettlement {
  /** 全额退款时能退的钱；过了撤销窗口再按剩余工期折算。 */
  readonly refundableCost: number;
  /** 不退的钱留在哪些格子上。 */
  readonly keptCharges: readonly KeptTileCharge[];
  /** 退了 `refund` 以后要恢复成森林的格子。 */
  readonly listRestoredForest: (refund: number) => readonly number[];
}

/** 动工时记下的账；存档里没有账的工程按平地造价估算。 */
function readLedger(
  state: CitySimState,
  work: SyncConstruction,
  line: PaidLine,
  config: BalanceConfig,
): WorkLedger {
  const recorded = state.workLedgers.get(work.id);
  if (recorded) return recorded;
  const spec = decodeRoadLevelCode(line.level);
  const unitCost = spec
    ? computeRoadTileUnitCost(spec.grade, spec.elevated, 'flat', config)
    : config.money.transportInfra.railTrack.buildCost;
  return estimateLedger(work, line, line.level, () => unitCost, work.startedAt);
}

function settleUpgradeWork(
  state: CitySimState,
  work: SyncConstruction,
  road: PaidLine,
  config: BalanceConfig,
): TrackWorkSettlement {
  const ledger = readLedger(state, work, { ...road, level: work.toLevel }, config);
  const isWaivedTile = createWaivedTileLookup(listRemainingWorks(state, work));
  const fromSpec = decodeRoadLevelCode(work.fromLevel);
  const reverted =
    fromSpec && road.level === work.toLevel ? [{ ...fromSpec, tiles: road.tiles }] : undefined;
  const cancelled = {
    paid: work.paid,
    ledger,
    isWaivedTile: (tile: number) => isWaivedTile(work.toLevel, tile),
    occupancyAfterRevert:
      reverted && surveyTiles(state, new Set(ledger.tiles.keys()), road.id, config, reverted),
  };
  return {
    refundableCost: computeUpgradeRefund(cancelled, config),
    keptCharges: [],
    listRestoredForest: () => [],
  };
}

function settleBuildWork(
  state: CitySimState,
  work: SyncConstruction,
  line: PaidLine,
  config: BalanceConfig,
): TrackWorkSettlement {
  const ledger = readLedger(state, work, line, config);
  const tiles = new Set([...line.tiles, ...ledger.tiles.keys()]);
  const occupancy = countWaivedAsBuilt(
    surveyTiles(state, tiles, line.id, config),
    createWaivedTileLookup(listRemainingWorks(state, work)),
  );
  const cancelled = {
    paid: work.paid,
    ledger,
    isRecorded: state.workLedgers.has(work.id),
    clearedForestTiles: [...tiles].filter((tile) => isForestCleared(state, tile)),
  };
  const settled = settleCancelledTrack(cancelled, occupancy, config);
  const perTile = config.money.clearForestPerTile;
  const keptForestCount = perTile > 0 ? ceilDiv(settled.keptForestCost, perTile) : 0;
  const keptForestTiles = cancelled.clearedForestTiles
    .filter(occupancy.isOccupied)
    .slice(0, keptForestCount);
  const layer = getKeptLayer(ledger.level);
  return {
    refundableCost: settled.refundableCost,
    keptCharges: [
      ...settled.keptTiles.map((kept) => ({ ...kept, layer })),
      ...keptForestTiles.map((tile) => ({ tile, amount: perTile, layer: 'forest' as const })),
    ],
    listRestoredForest: (refund) =>
      listRestoredForest(cancelled, settled, refund, occupancy, config),
  };
}

function findPaidLine(state: CitySimState, objectId: number): PaidLine | undefined {
  const road = getRoadSegment(state, objectId);
  if (road) return { ...road, level: encodeRoadLevelCode(road.grade, road.elevated) };
  const rail = getRailSegment(state, objectId);
  return rail && { ...rail, level: RAIL_LEVEL_CODE };
}

/** 算出取消这个工程能退多少，不改动城市；工程的对象不是路或铁轨时返回 undefined。 */
export function settleTrackWork(
  state: CitySimState,
  work: SyncConstruction,
  config: BalanceConfig,
): TrackWorkSettlement | undefined {
  const line = findPaidLine(state, work.objectId);
  if (!line) return undefined;
  return work.kind === 'upgrade'
    ? settleUpgradeWork(state, work, line, config)
    : settleBuildWork(state, work, line, config);
}
