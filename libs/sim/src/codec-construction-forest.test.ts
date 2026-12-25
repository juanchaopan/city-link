import { describe, expect, it } from 'vitest';
import {
  decodeConstructionForests,
  encodeConstructionForests,
  FOREST_WORK_KIND,
} from './codec-construction-forest';
import type { ConstructionForest } from './codec-construction-forest';

const CLEARING: ConstructionForest = {
  constructionId: 5,
  kind: FOREST_WORK_KIND.CLEARING,
  costFloor: 0,
  tiles: [65_535, 0, 300],
};
const WORKS: readonly ConstructionForest[] = [
  CLEARING,
  { constructionId: 5, kind: FOREST_WORK_KIND.ROUTE, costFloor: 4_000, tiles: [300] },
  {
    constructionId: 70_000,
    kind: FOREST_WORK_KIND.FACILITY,
    costFloor: 5_000_000_000,
    tiles: [9, 8],
  },
];

/** 第一条记录各部分在字节里的位置：2 字节条数，然后是编号、种类、造价、格数和格子。 */
const FIRST_ID_OFFSET = 2;
const FIRST_KIND_OFFSET = 6;
const FIRST_COST_OFFSET = 7;
const FIRST_COUNT_OFFSET = 15;
const FIRST_TILE_OFFSET = 19;

/** 编码后从 `offset` 起换成 `values`。 */
function tamper(offset: number, ...values: number[]): Uint8Array {
  const bytes = encodeConstructionForests(WORKS);
  bytes.set(values, offset);
  return bytes;
}

describe('在建工程清掉的森林的编解码', () => {
  it('读写往返一致，格子的先后不变', () => {
    expect(decodeConstructionForests(encodeConstructionForests(WORKS))).toEqual(WORKS);
    expect(decodeConstructionForests(encodeConstructionForests([]))).toEqual([]);
  });

  it.each([
    { what: '超出地图的格子', work: { ...CLEARING, tiles: [65_536] }, error: /range/ },
    { what: '重复的格子', work: { ...CLEARING, tiles: [7, 7] }, error: /duplicate/ },
    { what: '没有格子的工程', work: { ...CLEARING, tiles: [] }, error: /no tiles/ },
    { what: '负的造价', work: { ...CLEARING, costFloor: -1 }, error: /costFloor/ },
  ])('编码时拒绝 $what', ({ work, error }) => {
    expect(() => encodeConstructionForests([work])).toThrow(error);
  });

  it('编码时拒绝乱序、重复和太多的工程', () => {
    expect(() => encodeConstructionForests([...WORKS].reverse())).toThrow(/ascending/);
    expect(() => encodeConstructionForests([CLEARING, CLEARING])).toThrow(/ascending/);
    const tooMany = Array.from({ length: 16_385 }, (_, i) => ({
      ...CLEARING,
      constructionId: i + 1,
    }));
    expect(() => encodeConstructionForests(tooMany)).toThrow(/constructionForests/);
  });

  it('全部工程合起来的格数有上限', () => {
    const tiles = Array.from({ length: 65_536 }, (_, tile) => tile);
    const works = [1, 2, 3, 4, 5].map((constructionId) => ({ ...CLEARING, constructionId, tiles }));
    expect(() => encodeConstructionForests(works.slice(0, 4))).not.toThrow();
    expect(() => encodeConstructionForests(works)).toThrow(/totalTiles/);
  });

  it.each([
    { what: '编号为 0', bytes: tamper(FIRST_ID_OFFSET, 0), error: /ascending/ },
    { what: '编号乱序', bytes: tamper(FIRST_ID_OFFSET, 6), error: /ascending/ },
    { what: '不认识的种类', bytes: tamper(FIRST_KIND_OFFSET, 3), error: /kind/ },
    {
      what: '负的造价',
      bytes: tamper(FIRST_COST_OFFSET, ...Array.from({ length: 8 }, () => 0xff)),
      error: /costFloor/,
    },
    { what: '格数为 0', bytes: tamper(FIRST_COUNT_OFFSET, 0), error: /no tiles/ },
    {
      what: '格数超过上限',
      bytes: tamper(FIRST_COUNT_OFFSET, 0xff, 0xff, 0xff, 0xff),
      error: /totalTiles/,
    },
    {
      what: '重复的格子',
      bytes: tamper(FIRST_TILE_OFFSET, 0, 0),
      error: /duplicate/,
    },
  ])('解码时拒绝 $what', ({ bytes, error }) => {
    expect(() => decodeConstructionForests(bytes)).toThrow(error);
  });

  it('解码时拒绝缺字节和多字节', () => {
    const bytes = encodeConstructionForests(WORKS);
    expect(() => decodeConstructionForests(bytes.subarray(0, -1))).toThrow();
    expect(() => decodeConstructionForests(Uint8Array.of(...bytes, 0))).toThrow(/Trailing bytes/);
  });
});
