/** 路口类型由哪个工程定下的二进制编解码，CTSV 可选段 16。 */

import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';
import { decodeIntersectionKind, encodeIntersectionKind } from './codec-sections';
import type { IntersectionWork } from './intersection-works';
import { SIM_TILE_COUNT } from './sim-state';

const MAX_INTERSECTION_WORKS = 16_384;

/** 每条记录：工程编号、路口格、原来的类型和要换成的类型。 */
const BYTES_PER_WORK = 8;

/** 记录按路口格升序，同一个路口的按先后排列，所以格子可以相同但不能变小。 */
function assertTileOrder(tileIndex: number, previousTile: number): void {
  if (!Number.isSafeInteger(tileIndex) || tileIndex < 0 || tileIndex >= SIM_TILE_COUNT) {
    throw new Error(`intersectionWorks tileIndex out of range: ${String(tileIndex)}`);
  }
  if (tileIndex < previousTile) {
    throw new Error(`intersectionWorks are not in ascending tile order at ${String(tileIndex)}`);
  }
}

/** 编码全部记录；顺序见 `listIntersectionWorks`。 */
export function encodeIntersectionWorks(works: readonly IntersectionWork[]): Uint8Array {
  assertBoundedCount(works.length, MAX_INTERSECTION_WORKS, 'intersectionWorks');
  const writer = new ByteWriter(2 + works.length * BYTES_PER_WORK);
  writer.writeU16(works.length);
  let previousTile = 0;
  for (const { constructionId, tileIndex, fromKind, toKind } of works) {
    assertTileOrder(tileIndex, previousTile);
    previousTile = tileIndex;
    writer.writeU32(constructionId);
    writer.writeU16(tileIndex);
    writer.writeU8(encodeIntersectionKind(fromKind));
    writer.writeU8(encodeIntersectionKind(toKind));
  }
  return writer.toUint8Array();
}

/** 解码全部记录。 */
export function decodeIntersectionWorks(bytes: Uint8Array): IntersectionWork[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU16(), MAX_INTERSECTION_WORKS, 'intersectionWorks');
  const works: IntersectionWork[] = [];
  let previousTile = 0;
  for (let i = 0; i < count; i++) {
    const constructionId = reader.readU32();
    const tileIndex = reader.readU16();
    assertTileOrder(tileIndex, previousTile);
    previousTile = tileIndex;
    const fromKind = decodeIntersectionKind(reader.readU8());
    const toKind = decodeIntersectionKind(reader.readU8());
    works.push({ constructionId, tileIndex, fromKind, toKind });
  }
  if (reader.remaining() !== 0) {
    throw new Error(
      `Trailing bytes in intersectionWorks section: ${String(reader.remaining())} unread`,
    );
  }
  return works;
}
