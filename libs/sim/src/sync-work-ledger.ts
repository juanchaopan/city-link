/** 服务端一批改动里全部工程的账：记下付的钱、路换层时把钱带走，和还能退钱的账的存取。 */

import type { SyncConstruction, SyncRoadSegment } from '@city-link/protocol';
import { MAX_WORK_LEDGER_TILES } from './codec-work-ledgers';
import type { VerifiedWorkLedger } from './codec-work-ledgers';
import { decodeRoadLevelCode } from './road-geometry';
import { roadLayerTileKey } from './sync-road-verify';
import { MAP_TILE_COUNT } from './sync-verify-types';
import {
  createEmptyLedger,
  fromStoredLedger,
  isRefundable,
  listUnpaidTiles,
  mergeCharges,
  RAIL_LEVEL_CODE,
  sumLedgerCost,
  toStoredLedger,
  withdrawPaid,
} from './work-ledger';
import type { LineCharges, WorkLedger } from './work-ledger';

export { coversSameTiles, RAIL_LEVEL_CODE } from './work-ledger';

interface IndexedLedger {
  readonly ledger: WorkLedger;
  /** 从付钱的一方扣走这笔钱。 */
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

function levelTileKey(level: number, tile: number): number {
  return level * MAP_TILE_COUNT + tile;
}

/** 一批改动里全部工程的账，和这一批刚付、还没分给工程的钱。 */
export class WorkLedgerBook {
  private readonly constructionsMap: Map<number, SyncConstruction>;
  private readonly byWorkId: Map<number, WorkLedger>;
  private readonly unclaimedBuilds = new Map<number, WorkLedger>();
  private readonly unclaimedUpgrades = new Map<number, WorkLedger>();
  /** 本批动工的改建付了钱、同一笔里别的改建再经过时不用再付的格子。 */
  private readonly paidUpgradeTiles = new Set<number>();
  /** 大多数批次没有路换层，第一次用到时才建。 */
  private index: LedgerTileIndex | undefined;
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

  /** 还能退钱的工程的账，按工程编号升序。 */
  exportRefundable(serverNow: number): VerifiedWorkLedger[] {
    return [...this.byWorkId]
      .filter(([id]) => {
        const c = this.constructionsMap.get(id);
        return c !== undefined && isRefundable(c, serverNow);
      })
      .sort(([a], [b]) => a - b)
      .map(([id, ledger]) => toStoredLedger(id, ledger));
  }

  /** 从别的高速中间穿过的格子每条高速各付各的，不能共用。 */
  private markPaidTiles({ level, tiles }: WorkLedger): void {
    const isHighway = decodeRoadLevelCode(level)?.grade === 'highway';
    for (const [tile, { amount, wasHeld }] of tiles) {
      if (amount > 0 && !(isHighway && wasHeld)) {
        this.paidUpgradeTiles.add(levelTileKey(level, tile));
      }
    }
  }

  private buildIndex(costById: Map<number, number>): LedgerTileIndex {
    const index = new LedgerTileIndex();
    for (const [id, ledger] of this.byWorkId) index.add(this.indexWork(id, ledger));
    for (const [objectId, ledger] of this.unclaimedBuilds) {
      index.add(this.indexUnclaimed(objectId, ledger, costById));
    }
    return index;
  }

  private indexWork(id: number, ledger: WorkLedger): IndexedLedger {
    let ledgerCost = sumLedgerCost(ledger);
    const withdraw = (amount: number): void => {
      const c = this.constructionsMap.get(id);
      if (c) {
        const paid = withdrawPaid(c.paid, ledgerCost, amount);
        this.constructionsMap.set(id, { ...c, paid });
      }
      ledgerCost -= amount;
    };
    return { ledger, withdraw };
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
