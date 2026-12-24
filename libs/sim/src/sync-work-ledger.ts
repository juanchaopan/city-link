/**
 * 工程的账：在建的路和铁轨在每一格上付了多少钱，取消时才知道哪些钱能退。
 *
 * 退款只退这个工程自己付过、并且随取消一起消失的部分。别的线免费盖在同一格上时，那一格的钱就留在
 * 那条线上；它再换到别的层，钱跟着它走，从原来的工程里扣掉。
 */

import type { SyncConstruction, SyncRoadSegment } from '@city-link/protocol';
import { MAX_WORK_LEDGER_TILES } from './codec-work-ledgers';
import type { VerifiedWorkCharge, VerifiedWorkLedger } from './codec-work-ledgers';
import type { TileCharge } from './line-billing';
import { decodeRoadLevelCode } from './road-geometry';
import { roadLayerTileKey } from './sync-road-verify';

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

const UNPAID_TILE: LedgerTile = { amount: 0, restorable: 0, wasHeld: true };

function createEmptyLedger(level: number): WorkLedger {
  return { level, extraCost: 0, tiles: new Map() };
}

/** 把新付的钱并进原来的账；等级以新付的为准。 */
function mergeCharges(known: WorkLedger, { level, extraCost, charges }: LineCharges): WorkLedger {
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

function fromVerified({ level, extraCost, charges }: VerifiedWorkLedger): WorkLedger {
  const tiles = new Map<number, LedgerTile>();
  for (const { tiles: group, ...charge } of charges) {
    for (const tile of group) tiles.set(tile, charge);
  }
  return { level, extraCost, tiles };
}

function toVerified(constructionId: number, ledger: WorkLedger): VerifiedWorkLedger {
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

/** 工程还在撤销窗口里或者还没完工，取消时可能退钱；只有这样的工程才留着账。 */
export function isRefundable(
  { undoUntil, finishAt }: Pick<SyncConstruction, 'undoUntil' | 'finishAt'>,
  serverNow: number,
): boolean {
  return serverNow <= undoUntil || serverNow < finishAt;
}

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

/** 一批改动里全部工程的账，和这一批刚付、还没分给工程的钱。 */
export class WorkLedgerBook {
  private readonly constructionsMap: Map<number, SyncConstruction>;
  private readonly byWorkId: Map<number, WorkLedger>;
  private readonly unclaimedBuilds = new Map<number, WorkLedger>();
  private readonly unclaimedUpgrades = new Map<number, WorkLedger>();
  /** 大多数批次没有路换层，第一次用到时才建。 */
  private index: LedgerTileIndex | undefined;
  private tileCount = 0;

  constructor(
    ledgers: readonly VerifiedWorkLedger[],
    constructionsMap: Map<number, SyncConstruction>,
  ) {
    this.constructionsMap = constructionsMap;
    this.byWorkId = new Map(ledgers.map((item) => [item.constructionId, fromVerified(item)]));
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
      .map(([id, ledger]) => toVerified(id, ledger));
  }

  private buildIndex(costById: Map<number, number>): LedgerTileIndex {
    const index = new LedgerTileIndex();
    for (const [id, ledger] of this.byWorkId) {
      const withdraw = (amount: number): void => {
        const c = this.constructionsMap.get(id);
        if (c) this.constructionsMap.set(id, { ...c, paid: Math.max(0, c.paid - amount) });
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

/** 判断改建工程付过钱的格子和路现在的走向是不是一样；没有记账时算一样。 */
export function coversSameTiles(
  ledger: WorkLedger | undefined,
  road: Pick<SyncRoadSegment, 'tiles'>,
): boolean {
  if (!ledger) return true;
  const tiles = new Set(road.tiles);
  return tiles.size === ledger.tiles.size && [...tiles].every((tile) => ledger.tiles.has(tile));
}
