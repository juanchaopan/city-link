import { describe, expect, it } from 'vitest';
import { chargeTiles, countWorkTiles, sumCharges, sumFullCost } from './line-billing';
import { splitPathIntoStrokes } from './path-strokes';
import { tileEdgeKey } from './rail-network';

describe('splitPathIntoStrokes', () => {
  it.each([
    { name: '不走回头路是一段', path: [1, 2, 3], strokes: [[0, 2]] },
    { name: '原路返回的部分不再铺', path: [1, 2, 3, 2, 1], strokes: [[0, 2]] },
    {
      name: '往回走再岔出去，从岔口另起一段',
      path: [1, 2, 3, 2, 258],
      strokes: [
        [0, 2],
        [3, 4],
      ],
    },
    { name: '闭合一圈仍是一段', path: [1, 2, 258, 257, 1], strokes: [[0, 4]] },
    { name: '只有一格也成一段', path: [7], strokes: [[0, 0]] },
  ])('$name', ({ path, strokes }) => {
    expect(splitPathIntoStrokes(path).map(({ start, end }) => [start, end])).toEqual(strokes);
  });

  it('已经有线的一步跳过，后面的另起一段', () => {
    const laid = tileEdgeKey(2, 3);
    expect(splitPathIntoStrokes([1, 2, 3, 4], (key) => key === laid)).toEqual([
      { start: 0, end: 1 },
      { start: 2, end: 3 },
    ]);
  });
});

describe('重复经过的格子', () => {
  const tiles = [1, 2, 3, 1];

  it('只付一次造价', () => {
    const charges = chargeTiles(tiles, () => ({
      unitCost: 10,
      prior: 4,
      isPriorRemoved: false,
      wasHeld: false,
    }));
    expect(charges.map(({ amount }) => amount)).toEqual([6, 6, 6, 0]);
    expect(sumCharges(charges)).toBe(18);
  });

  it('全造价和工期只算一次，多报的长度照算', () => {
    expect(sumFullCost(tiles.map((tileIndex) => ({ tileIndex, unitCost: 10 })))).toBe(30);
    expect(countWorkTiles({ tiles, length: 4 })).toBe(3);
    expect(countWorkTiles({ tiles, length: 6 })).toBe(5);
  });
});
