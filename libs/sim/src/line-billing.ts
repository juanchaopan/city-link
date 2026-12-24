/**
 * 路和铁轨按格子计费：同一层的一格只收一次维护费，已经付过造价的格子只补差价，
 * 所以一条线分几段存、合不合并，造价和维护费都一样。
 */

const TILE_COUNT = 0x10000;

/** 要付维护费的一条线。 */
export interface BilledLine {
  /** 从 0 开始的层号；同一层里重叠的格子按最贵的一条收一次。 */
  readonly layer: number;
  readonly tiles: readonly number[] | Uint16Array;
  /** 上报的长度；比格数多出来的部分照收，防短报格子。 */
  readonly length: number;
  readonly dailyPerTile: number;
}

/** 逐条累加维护费；`layerCount` 是一共有几层。 */
export class LineMaintenanceSum {
  private readonly paidByTile: Int32Array;
  private sum = 0;

  constructor(layerCount: number) {
    this.paidByTile = new Int32Array(layerCount * TILE_COUNT);
  }

  add({ layer, tiles, length, dailyPerTile }: BilledLine): void {
    const base = layer * TILE_COUNT;
    this.sum += Math.max(0, length - tiles.length) * dailyPerTile;
    for (const tile of tiles) {
      const paid = this.paidByTile[base + tile] ?? 0;
      if (dailyPerTile <= paid) continue;
      this.paidByTile[base + tile] = dailyPerTile;
      this.sum += dailyPerTile - paid;
    }
  }

  get total(): number {
    return this.sum;
  }
}

/** 一格现在的造价，以及已经付过、可以抵掉的部分。 */
export interface TilePrice {
  readonly unitCost: number;
  readonly prior: number;
  /** 抵掉的部分来自同一批移除的旧线。 */
  readonly isPriorRemoved: boolean;
  /** 这一格同一层原来就有还在的线。 */
  readonly wasHeld: boolean;
}

/** 一条线在一格上付的差价。 */
export interface TileCharge {
  readonly tile: number;
  readonly amount: number;
  /** 靠同一批移除的旧线抵掉的造价；取消这条线时，这部分留给恢复回来的旧线。 */
  readonly restorable: number;
  /** 付钱时这一格同一层已经有别的线，这笔钱是在那条线的造价以外另付的。 */
  readonly wasHeld: boolean;
}

/** 一条线逐格付的差价；抵扣多出来的部分不退，也不能挪给别的格子。 */
export function chargeTiles(
  tiles: readonly number[],
  priceTile: (tile: number, index: number) => TilePrice,
): TileCharge[] {
  return tiles.map((tile, index) => {
    const { unitCost, prior, isPriorRemoved, wasHeld } = priceTile(tile, index);
    const covered = Math.min(unitCost, prior);
    return { tile, amount: unitCost - covered, restorable: isPriorRemoved ? covered : 0, wasHeld };
  });
}

/** 各格差价的总和。 */
export function sumCharges(charges: readonly TileCharge[]): number {
  return charges.reduce((sum, { amount }) => sum + amount, 0);
}
