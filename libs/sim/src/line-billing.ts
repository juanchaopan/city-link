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
}

/** 一条线逐格补差价的总和；抵扣多出来的部分不退，也不能挪给别的格子。 */
export function sumTileDeltaCost(
  tiles: readonly number[],
  priceTile: (tile: number, index: number) => TilePrice,
): number {
  return tiles.reduce((sum, tile, index) => {
    const { unitCost, prior } = priceTile(tile, index);
    return sum + Math.max(0, unitCost - prior);
  }, 0);
}
