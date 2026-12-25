/** 在建工程清掉哪些森林格的二进制编解码，CTSV 可选段 17。 */

import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';
import { SIM_TILE_COUNT } from './sim-state';

const MAX_FOREST_WORKS = 16_384;
const MAX_FOREST_TILES = 262_144;

/** 每条记录格子以外的部分：工程编号、种类、造价和格数。 */
const BYTES_PER_WORK = 17;

/** 清林的是哪种工程，取值就是存档里的编码；取消时各按各的规则恢复。 */
export const FOREST_WORK_KIND = {
  /** 清林工程和换环岛的工程。 */
  CLEARING: 0,
  /** 匝道、立交、车站和线路工程。 */
  ROUTE: 1,
  /** 设施的建造和换等级。 */
  FACILITY: 2,
} as const;

export type ForestWorkKind = (typeof FOREST_WORK_KIND)[keyof typeof FOREST_WORK_KIND];

/** 一个在建工程清掉的森林。 */
export interface ConstructionForest {
  readonly constructionId: number;
  readonly kind: ForestWorkKind;
  /** 不含清林费的造价；清林工程没有别的造价，为 0。 */
  readonly costFloor: number;
  /** 清掉的格子，不重复；取消时按这个顺序恢复，不能排序。 */
  readonly tiles: readonly number[];
}

function decodeKind(code: number): ForestWorkKind {
  const kind = Object.values(FOREST_WORK_KIND).find((value) => value === code);
  if (kind === undefined) throw new Error(`Unknown constructionForest kind: ${String(code)}`);
  return kind;
}

function checkCostFloor(cost: number): number {
  if (!Number.isSafeInteger(cost) || cost < 0) {
    throw new Error(`constructionForest costFloor out of range: ${String(cost)}`);
  }
  return cost;
}

/** 边读写边检查先后、总格数，和同一个工程里的格子。 */
class ForestSetGuard {
  private previousId = 0;
  private previousKind = -1;
  private tileCount = 0;

  /** 按工程编号升序，同一个工程的按种类升序。 */
  checkOrder(id: number, kind: ForestWorkKind): void {
    const isAscending =
      id > this.previousId || (id === this.previousId && id > 0 && kind > this.previousKind);
    if (!isAscending) {
      throw new Error(`constructionForests are not in strictly ascending order at ${String(id)}`);
    }
    this.previousId = id;
    this.previousKind = kind;
  }

  checkTileCount(count: number): number {
    if (count < 1) throw new Error('constructionForest has no tiles');
    this.tileCount += count;
    assertBoundedCount(this.tileCount, MAX_FOREST_TILES, 'constructionForests.totalTiles');
    return count;
  }

  checkTiles(tiles: readonly number[]): void {
    for (const tile of tiles) {
      if (!Number.isSafeInteger(tile) || tile < 0 || tile >= SIM_TILE_COUNT) {
        throw new Error(`constructionForest tile out of range: ${String(tile)}`);
      }
    }
    if (new Set(tiles).size !== tiles.length) {
      throw new Error('constructionForest has duplicate tiles');
    }
  }
}

/** 编码全部记录；须按工程编号升序。 */
export function encodeConstructionForests(works: readonly ConstructionForest[]): Uint8Array {
  assertBoundedCount(works.length, MAX_FOREST_WORKS, 'constructionForests');
  const guard = new ForestSetGuard();
  const writer = new ByteWriter(2 + works.length * BYTES_PER_WORK);
  writer.writeU16(works.length);
  for (const { constructionId, kind, costFloor, tiles } of works) {
    guard.checkOrder(constructionId, kind);
    guard.checkTiles(tiles);
    writer.writeU32(constructionId);
    writer.writeU8(kind);
    writer.writeSafeInt64(checkCostFloor(costFloor));
    writer.writeU32(guard.checkTileCount(tiles.length));
    for (const tile of tiles) writer.writeU16(tile);
  }
  return writer.toUint8Array();
}

/** 解码全部记录。 */
export function decodeConstructionForests(bytes: Uint8Array): ConstructionForest[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU16(), MAX_FOREST_WORKS, 'constructionForests');
  const guard = new ForestSetGuard();
  const works: ConstructionForest[] = [];
  for (let i = 0; i < count; i++) {
    const constructionId = reader.readU32();
    const kind = decodeKind(reader.readU8());
    guard.checkOrder(constructionId, kind);
    const costFloor = checkCostFloor(reader.readSafeInt64());
    const tileCount = guard.checkTileCount(reader.readU32());
    const tiles = Array.from({ length: tileCount }, () => reader.readU16());
    guard.checkTiles(tiles);
    works.push({ constructionId, kind, costFloor, tiles });
  }
  if (reader.remaining() !== 0) {
    throw new Error(
      `Trailing bytes in constructionForests section: ${String(reader.remaining())} unread`,
    );
  }
  return works;
}
