/** 服务端一批改动里全部工程的账：记下付的钱、路换层或完工时把钱带走，和还有用的账的存取。 */

import type { SyncConstruction, SyncRoadSegment } from '@city-link/protocol';
import { MAX_WORK_LEDGER_TILES } from './codec-work-ledgers';
import type { VerifiedWorkLedger } from './codec-work-ledgers';
import { decodeRoadLevelCode } from './road-geometry';
import { isShareableCharge, moveTileCharge } from './shared-charges';
import { roadLayerTileKey } from './sync-road-verify';
import { MAP_TILE_COUNT } from './sync-verify-types';
import {
  createEmptyLedger,
  fromStoredLedger,
  listUnpaidTiles,
  mergeCharges,
  needsLedger,
  RAIL_LEVEL_CODE,
  sumLedgerCost,
  toStoredLedger,
  withdrawPaid,
} from './work-ledger';
import type { LineCharges, WorkLedger } from './work-ledger';

export { coversSameTiles, RAIL_LEVEL_CODE } from './work-ledger';

interface IndexedLedger {
  readonly ledger: WorkLedger;
  /** 从付钱的一方扣走这笔钱；要在从账上拿掉格子以前调用。 */
  readonly withdraw: (amount: number) => void;
}

/** 按同层的格子查账。 */
class LedgerTileIndex {
  private readonly byTileKey = new Map<number, IndexedLedger[]>();

  add(entry: IndexedLedger): void {
    const spec = decodeRoadLevelCode(entry.ledger.level);
    if (!spec) return;
    for (const tile of entry.ledger.tiles.keys()) {
      const key = roadLayerTileKey(spec.grade, spec.elevated, tile);
      const entries = this.byTileKey.get(key);
      if (entries) entries.push(entry);
      else this.byTileKey.set(key, [entry]);
    }
  }

  withdrawTile(key: number, tile: number): void {
    for (const { ledger, withdraw } of this.byTileKey.get(key) ?? []) {
      withdraw(ledger.tiles.get(tile)?.amount ?? 0);
      ledger.tiles.delete(tile);
    }
    this.byTileKey.delete(key);
  }
}

/** 一个工程和它的账。 */
interface WorkEntry {
  readonly id: number;
  readonly ledger: WorkLedger;
}

function levelTileKey(level: number, tile: number): number {
  return level * MAP_TILE_COUNT + tile;
}

/** 按编号升序插入；很多改建叠在一格上时也只比较几次。 */
function insertById(entries: WorkEntry[], entry: WorkEntry): void {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((entries[middle]?.id ?? 0) < entry.id) low = middle + 1;
    else high = middle;
  }
  entries.splice(low, 0, entry);
}

/** 一批改动里全部工程的账，和这一批刚付、还没分给工程的钱。 */
export class WorkLedgerBook {
  private readonly constructionsMap: Map<number, SyncConstruction>;
  private readonly byWorkId: Map<number, WorkLedger>;
  private readonly unclaimedBuilds = new Map<number, WorkLedger>();
  private readonly unclaimedUpgrades = new Map<number, WorkLedger>();
  /** 本批动工的改建付了钱、同一笔里别的改建再经过时不用再付的格子。 */
  private readonly paidUpgradeTiles = new Set<number>();
  /** 每个工程账上造价的总额，第一次用到时才算。 */
  private readonly ledgerCosts = new Map<number, number>();
  /** 大多数批次没有路换层，第一次用到时才建。 */
  private index: LedgerTileIndex | undefined;
  /** 每一格由哪些改建付了能共用的钱，按工程编号升序；第一次有共用格子的改建完工时才建。 */
  private payersByTile: Map<number, WorkEntry[]> | undefined;
  private tileCount = 0;

  constructor(
    ledgers: readonly VerifiedWorkLedger[],
    constructionsMap: Map<number, SyncConstruction>,
  ) {
    this.constructionsMap = constructionsMap;
    this.byWorkId = new Map(ledgers.map((item) => [item.constructionId, fromStoredLedger(item)]));
    for (const { tiles } of this.byWorkId.values()) this.tileCount += tiles.size;
  }

  get(constructionId: number): WorkLedger | undefined {
    return this.byWorkId.get(constructionId);
  }

  /** 工程留着，但再也不能退钱：付过的钱清零，账也不用再记。 */
  forfeit(constructionId: number): void {
    this.byWorkId.delete(constructionId);
    const work = this.constructionsMap.get(constructionId);
    if (work) this.constructionsMap.set(constructionId, { ...work, paid: 0 });
  }

  /** 记下一条线付的造价；`costById` 是等着分给工程的钱。 */
  recordBuild(objectId: number, line: LineCharges, costById: Map<number, number>): void {
    const known = this.unclaimedBuilds.get(objectId) ?? createEmptyLedger(line.level);
    const ledger = mergeCharges(known, line);
    this.unclaimedBuilds.set(objectId, ledger);
    this.index?.add(this.indexUnclaimed(objectId, ledger, costById));
  }

  /** 记下一条路动工改建要付的差价。 */
  recordUpgrade(roadId: number, line: LineCharges): void {
    this.unclaimedUpgrades.set(roadId, mergeCharges(createEmptyLedger(line.level), line));
  }

  /** 本批动工的改建里，有没有给这一格付过换到 `level` 的钱、别的改建再经过时不用再付的。 */
  isUpgradePaid(level: number, tile: number): boolean {
    return this.paidUpgradeTiles.has(levelTileKey(level, tile));
  }

  /** 拿掉 `cancelledIds` 以后，其余改建靠别人付的钱换等级的格子；返回的函数按等级和格子查。 */
  createSharedTileLookup(
    cancelledIds: ReadonlySet<number>,
  ): (level: number, tile: number) => boolean {
    const shared = new Set<number>();
    for (const [id, ledger] of this.byWorkId) {
      if (cancelledIds.has(id) || this.constructionsMap.get(id)?.kind !== 'upgrade') continue;
      for (const tile of listUnpaidTiles(ledger)) shared.add(levelTileKey(ledger.level, tile));
    }
    return (level, tile) => shared.has(levelTileKey(level, tile));
  }

  /**
   * 一条路带着这些格子换到别的层：它在原来那一层付过的造价抵给了新的一层，
   * 付这笔钱的工程不能再退。
   */
  moveOffLayer(
    { grade, elevated }: Pick<SyncRoadSegment, 'grade' | 'elevated'>,
    tiles: Iterable<number>,
    costById: Map<number, number>,
  ): void {
    const index = (this.index ??= this.buildIndex(costById));
    for (const tile of tiles) index.withdrawTile(roadLayerTileKey(grade, elevated, tile), tile);
  }

  /**
   * 一个改建把 `tiles` 修好了：其中由别的改建付过钱的格子，钱挪到它的账上，和修好的路一起留着。
   * 有几个改建付过时，挪编号最小的那一个的。
   */
  takeSharedPayments(id: number, tiles: Iterable<number>): void {
    const ledger = this.byWorkId.get(id);
    if (!ledger) return;
    const finishedTiles = new Set(tiles);
    for (const tile of listUnpaidTiles(ledger)) {
      if (finishedTiles.has(tile)) this.takeSharedTile({ id, ledger }, tile);
    }
  }

  /** 给新收下的路或铁轨工程记账；全城的账记不下时记成空账并返回 false，这个工程不能算付过钱。 */
  claim({ id, objectId, kind }: Pick<SyncConstruction, 'id' | 'objectId' | 'kind'>): boolean {
    const unclaimed = kind === 'upgrade' ? this.unclaimedUpgrades : this.unclaimedBuilds;
    const ledger = unclaimed.get(objectId) ?? createEmptyLedger(RAIL_LEVEL_CODE);
    const hasRoom = this.tileCount + ledger.tiles.size <= MAX_WORK_LEDGER_TILES;
    const claimed = hasRoom ? ledger : createEmptyLedger(ledger.level);
    this.tileCount += claimed.tiles.size;
    this.byWorkId.set(id, claimed);
    if (kind === 'upgrade') this.markPaidTiles(claimed);
    return hasRoom;
  }

  /** 还有用的账，按工程编号升序。 */
  exportNeeded(serverNow: number): VerifiedWorkLedger[] {
    return [...this.byWorkId]
      .filter(([id]) => {
        const c = this.constructionsMap.get(id);
        return c !== undefined && needsLedger(c, serverNow);
      })
      .sort(([a], [b]) => a - b)
      .map(([id, ledger]) => toStoredLedger(id, ledger));
  }

  private markPaidTiles({ level, tiles }: WorkLedger): void {
    for (const [tile, { amount }] of tiles) {
      if (amount > 0) this.paidUpgradeTiles.add(levelTileKey(level, tile));
    }
  }

  /** 把一格由别的改建付的钱挪到 `taker` 账上；没有别的改建付过时什么也不做。 */
  private takeSharedTile(taker: WorkEntry, tile: number): void {
    const payersByTile = (this.payersByTile ??= this.collectPayers());
    const payers = payersByTile.get(levelTileKey(taker.ledger.level, tile)) ?? [];
    const payer = this.shiftPayer(payers, tile);
    if (!payer) return;
    const takerCost = this.getLedgerCost(taker);
    const payerCost = this.getLedgerCost(payer);
    const amount = moveTileCharge(payer.ledger, taker.ledger, tile);
    this.ledgerCosts.set(taker.id, takerCost + amount);
    const money = this.withdrawFromWork(payer.id, payerCost, amount);
    const work = this.constructionsMap.get(taker.id);
    if (work) this.constructionsMap.set(taker.id, { ...work, paid: work.paid + money });
    insertById(payers, taker);
  }

  /** 取出编号最小的付钱工程；已经了结的，和这一格的钱已经跟着路换层的，一起丢掉。 */
  private shiftPayer(payers: WorkEntry[], tile: number): WorkEntry | undefined {
    for (let payer = payers.shift(); payer; payer = payers.shift()) {
      if (this.constructionsMap.has(payer.id) && payer.ledger.tiles.has(tile)) return payer;
    }
    return undefined;
  }

  private collectPayers(): Map<number, WorkEntry[]> {
    const payersByTile = new Map<number, WorkEntry[]>();
    for (const [id, ledger] of this.byWorkId) {
      if (this.constructionsMap.get(id)?.kind !== 'upgrade') continue;
      for (const [tile, charge] of ledger.tiles) {
        if (!isShareableCharge(ledger.level, charge)) continue;
        const key = levelTileKey(ledger.level, tile);
        const payers = payersByTile.get(key);
        if (payers) payers.push({ id, ledger });
        else payersByTile.set(key, [{ id, ledger }]);
      }
    }
    return payersByTile;
  }

  private getLedgerCost({ id, ledger }: WorkEntry): number {
    const cost = this.ledgerCosts.get(id) ?? sumLedgerCost(ledger);
    this.ledgerCosts.set(id, cost);
    return cost;
  }

  /** 账上少了 `amount`（原来一共 `ledgerCost`），从工程已付的钱里扣走，返回实际扣掉的钱。 */
  private withdrawFromWork(id: number, ledgerCost: number, amount: number): number {
    this.ledgerCosts.set(id, ledgerCost - amount);
    const work = this.constructionsMap.get(id);
    if (!work) return 0;
    const paid = withdrawPaid(work.paid, ledgerCost, amount);
    this.constructionsMap.set(id, { ...work, paid });
    return work.paid - paid;
  }

  private buildIndex(costById: Map<number, number>): LedgerTileIndex {
    const index = new LedgerTileIndex();
    for (const [id, ledger] of this.byWorkId) {
      const withdraw = (amount: number): void => {
        this.withdrawFromWork(id, this.getLedgerCost({ id, ledger }), amount);
      };
      index.add({ ledger, withdraw });
    }
    for (const [objectId, ledger] of this.unclaimedBuilds) {
      index.add(this.indexUnclaimed(objectId, ledger, costById));
    }
    return index;
  }

  private indexUnclaimed(
    objectId: number,
    ledger: WorkLedger,
    costById: Map<number, number>,
  ): IndexedLedger {
    const withdraw = (amount: number): void => {
      costById.set(objectId, Math.max(0, (costById.get(objectId) ?? 0) - amount));
    };
    return { ledger, withdraw };
  }
}
