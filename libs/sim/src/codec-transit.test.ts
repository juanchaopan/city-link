import type { SyncTransitLine } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  decodeTransitLines,
  decodeTransitLinesSection,
  encodeTransitLines,
  encodeTransitLinesSection,
} from './codec-transit';
import {
  createEmptyVerifiedState,
  decodeVerifiedState,
  encodeVerifiedState,
} from './verified-codec';

function makeBusLine(patch: Partial<SyncTransitLine> = {}): SyncTransitLine {
  return {
    id: 60,
    mode: 'bus',
    number: 1,
    stops: [1_000, 1_002],
    path: [1_000, 1_001, 1_002],
    loop: false,
    suspended: false,
    status: 'active',
    startedAt: 1_700_000_000_000,
    finishAt: 1_700_000_060_000,
    ...patch,
  };
}

const METRO_LOOP = makeBusLine({
  id: 61,
  mode: 'metro',
  stops: [10, 12, 268],
  path: [10, 11, 12, 268, 267],
  loop: true,
  status: 'constructing',
});
const SUSPENDED_BUS = makeBusLine({ id: 62, number: 99, path: [], suspended: true });

describe('codec-transit', () => {
  it('公交、地铁环线和暂停的公交线无损往返，不同种类可以用同一个编号', () => {
    const lines = [makeBusLine(), METRO_LOOP, SUSPENDED_BUS];
    expect(decodeTransitLines(encodeTransitLines(lines))).toEqual(lines);
    const section = { lines, originals: [makeBusLine({ path: [1_000, 1_257, 1_002] })] };
    expect(decodeTransitLinesSection(encodeTransitLinesSection(section))).toEqual(section);
  });

  it('拒绝超过 48 条、编号乱序或重复、同种类重号', () => {
    const many = Array.from({ length: 49 }, (_, i) => makeBusLine({ id: i + 1, number: i + 1 }));
    expect(decodeTransitLines(encodeTransitLines(many.slice(0, 48)))).toHaveLength(48);
    expect(() => encodeTransitLines(many)).toThrow(/count out of range/);
    expect(() => decodeTransitLines(new Uint8Array([49]))).toThrow(/count out of range/);
    expect(() => encodeTransitLines([SUSPENDED_BUS, makeBusLine()])).toThrow(/ascending/);
    expect(() => encodeTransitLines([makeBusLine(), makeBusLine({ number: 2 })])).toThrow(
      /ascending/,
    );
    expect(() => encodeTransitLines([makeBusLine(), makeBusLine({ id: 61 })])).toThrow(
      /Duplicate transit line number/,
    );
  });

  it('拒绝不合线路规则的线和多余字节', () => {
    expect(() => encodeTransitLines([makeBusLine({ stops: [1_000] })])).toThrow(/Invalid transit/);
    expect(() => encodeTransitLines([makeBusLine({ number: 100 })])).toThrow(/Invalid transit/);
    expect(() => encodeTransitLines([makeBusLine({ path: [1_000, 1_002] })])).toThrow(/相邻/);

    const good = encodeTransitLines([makeBusLine()]);
    const badMode = good.slice();
    badMode[5] = 9;
    expect(() => decodeTransitLines(badMode)).toThrow(/mode code/);
    const trailing = new Uint8Array(good.byteLength + 1);
    trailing.set(good);
    expect(() => decodeTransitLines(trailing)).toThrow(/Trailing bytes/);
  });

  it('改线中的原线路必须对得上一条同种类、同号的线', () => {
    const lines = [makeBusLine()];
    for (const original of [
      makeBusLine({ id: 99 }),
      makeBusLine({ mode: 'metro' }),
      makeBusLine({ number: 2 }),
    ]) {
      expect(() => encodeTransitLinesSection({ lines, originals: [original] })).toThrow(
        /no matching line/,
      );
    }
  });

  it('已核数据有线路时才带可选段 14，没有时字节和不带该字段一样', () => {
    const base = createEmptyVerifiedState();
    const withLines = { ...base, transitLines: [makeBusLine(), METRO_LOOP] };
    expect(decodeVerifiedState(encodeVerifiedState(withLines))).toEqual(withLines);
    expect(encodeVerifiedState({ ...base, transitLines: [] })).toEqual(encodeVerifiedState(base));
    expect(decodeVerifiedState(encodeVerifiedState(base))).not.toHaveProperty('transitLines');
  });
});
