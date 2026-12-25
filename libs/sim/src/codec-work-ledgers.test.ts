import { describe, expect, it } from 'vitest';
import { decodeWorkLedgers, encodeWorkLedgers, MAX_WORK_LEDGER_TILES } from './codec-work-ledgers';
import type { VerifiedWorkLedger } from './codec-work-ledgers';
import {
  createEmptyVerifiedState,
  decodeVerifiedState,
  encodeVerifiedState,
} from './verified-codec';

const LEDGERS: readonly VerifiedWorkLedger[] = [
  { constructionId: 7, level: 0, extraCost: 0, charges: [] },
  {
    constructionId: 9,
    level: 2,
    extraCost: 6_000,
    charges: [
      { amount: 10_000, restorable: 0, wasHeld: false, tiles: [1, 2, 65_535] },
      { amount: 6_000, restorable: 4_000, wasHeld: true, tiles: [3] },
    ],
  },
];

const withTiles = (constructionId: number, tileCount: number): VerifiedWorkLedger => ({
  constructionId,
  level: 0,
  extraCost: 0,
  charges: [
    { amount: 1, restorable: 0, wasHeld: false, tiles: new Array<number>(tileCount).fill(5) },
  ],
});

describe('工程的账的编解码', () => {
  it('原样往返', () => {
    expect(decodeWorkLedgers(encodeWorkLedgers(LEDGERS))).toEqual(LEDGERS);
  });

  it('存进已核数据；没有账时不写这一段，解出来也没有这个字段', () => {
    const empty = createEmptyVerifiedState();
    const state = { ...empty, workLedgers: [...LEDGERS] };
    expect(decodeVerifiedState(encodeVerifiedState(state))).toEqual(state);
    expect(encodeVerifiedState({ ...empty, workLedgers: [] })).toEqual(encodeVerifiedState(empty));
    expect(decodeVerifiedState(encodeVerifiedState(empty))).not.toHaveProperty('workLedgers');
  });

  it('编号不递增、等级和金额越界、总格数超过上限都不收', () => {
    const [first, second] = LEDGERS as [VerifiedWorkLedger, VerifiedWorkLedger];
    const invalid: VerifiedWorkLedger[][] = [
      [second, first],
      [first, first],
      [{ ...first, level: 5 }],
      [{ ...first, extraCost: -1 }],
      [withTiles(1, 0)],
      [withTiles(1, MAX_WORK_LEDGER_TILES), withTiles(2, 1)],
    ];
    for (const ledgers of invalid) expect(() => encodeWorkLedgers(ledgers)).toThrow();
  });

  it('解码时也检查：截断、多余字节、编号重复', () => {
    const bytes = encodeWorkLedgers(LEDGERS);
    expect(() => decodeWorkLedgers(bytes.subarray(0, bytes.length - 1))).toThrow();
    expect(() => decodeWorkLedgers(new Uint8Array([...bytes, 0]))).toThrow('Trailing bytes');
    const repeated = encodeWorkLedgers(
      [1, 2].map((constructionId) => withTiles(constructionId, 1)),
    );
    const second = repeated.lastIndexOf(2);
    repeated[second] = 1;
    expect(() => decodeWorkLedgers(repeated)).toThrow('ascending');
  });
});
