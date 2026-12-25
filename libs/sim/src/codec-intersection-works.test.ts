import { describe, expect, it } from 'vitest';
import { decodeIntersectionWorks, encodeIntersectionWorks } from './codec-intersection-works';
import type { IntersectionWork } from './intersection-works';

const WORKS: readonly IntersectionWork[] = [
  { constructionId: 70_000, tileIndex: 12, fromKind: 'signal', toKind: 'roundabout' },
  { constructionId: 70_003, tileIndex: 12, fromKind: 'roundabout', toKind: 'signal' },
  { constructionId: 5, tileIndex: 65_535, fromKind: 'signal', toKind: 'signal' },
];

/** 第一条记录的路口格和原类型在字节里的位置：2 字节条数，4 字节工程编号。 */
const FIRST_TILE_OFFSET = 6;
const FIRST_FROM_KIND_OFFSET = 8;

describe('路口类型由哪个工程定下的编解码', () => {
  it('读写往返一致，同一个路口的先后不变', () => {
    expect(decodeIntersectionWorks(encodeIntersectionWorks(WORKS))).toEqual(WORKS);
    expect(decodeIntersectionWorks(encodeIntersectionWorks([]))).toEqual([]);
  });

  it('编码时拒绝超出地图和没按格子升序的记录', () => {
    const [first, , last] = WORKS;
    if (!first || !last) throw new Error('样本不够');
    expect(() => encodeIntersectionWorks([last, first])).toThrow(/ascending/);
    expect(() => encodeIntersectionWorks([{ ...first, tileIndex: 65_536 }])).toThrow(/range/);
  });

  it('解码时拒绝缺字节、多字节、乱序和不认识的类型', () => {
    const bytes = encodeIntersectionWorks(WORKS);
    expect(() => decodeIntersectionWorks(bytes.subarray(0, -1))).toThrow();
    expect(() => decodeIntersectionWorks(Uint8Array.of(...bytes, 0))).toThrow(/Trailing bytes/);

    const unordered = Uint8Array.from(bytes);
    unordered[FIRST_TILE_OFFSET] = 13;
    expect(() => decodeIntersectionWorks(unordered)).toThrow(/ascending/);

    const unknownKind = Uint8Array.from(bytes);
    unknownKind[FIRST_FROM_KIND_OFFSET] = 250;
    expect(() => decodeIntersectionWorks(unknownKind)).toThrow();
  });
});
