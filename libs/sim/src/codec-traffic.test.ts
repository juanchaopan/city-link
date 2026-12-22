import { describe, expect, it } from 'vitest';
import { ByteWriter } from './binary-io';
import { decodeTrafficSection, encodeTrafficSection } from './codec-traffic';
import {
  createEmptyTrafficState,
  createUnreachableZoneTimes,
  TRAFFIC_ZONE_PAIR_COUNT,
} from './traffic-state';
import type { TrafficDayProgress, TrafficLoads, TrafficState } from './traffic-state';

const LOADS: TrafficLoads = {
  segments: [
    { segmentId: 3, tileA: 10, tileB: 14, forward: 120, backward: 80 },
    { segmentId: 3, tileA: 14, tileB: 20, forward: 0, backward: 4_000_000_000 },
    { segmentId: 9, tileA: 5, tileB: 5, forward: 1, backward: 2 },
  ],
  intersections: [
    { tileIndex: 14, load: 200 },
    { tileIndex: 65_535, load: 7 },
  ],
};

function makeDay(patch: Partial<TrafficDayProgress> = {}): TrafficDayProgress {
  const zoneTrips = new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT);
  zoneTrips[65] = 33;
  return {
    zoneTrips,
    doorTrips: [
      { objectId: 0, doorTile: 900, outbound: 5, inbound: 6 },
      { objectId: 12, doorTile: 40, outbound: 7, inbound: 0 },
      { objectId: 12, doorTile: 41, outbound: 8, inbound: 1 },
    ],
    placed: LOADS,
    costBasis: { segments: LOADS.segments.slice(0, 1), intersections: [] },
    zoneTimes: createUnreachableZoneTimes(),
    completedRounds: 2,
    completedZones: 63,
    localHour: 24,
    localResidentialId: 77,
    unroutedTrips: 11,
    ...patch,
  };
}

function makeState(day: TrafficDayProgress | null = makeDay()): TrafficState {
  const empty = createEmptyTrafficState();
  const zoneTimes = createUnreachableZoneTimes();
  zoneTimes[1] = 450;
  return { published: { ...empty.published, loads: LOADS, zoneTimes, unroutedTrips: 4 }, day };
}

describe('codec-traffic', () => {
  it('空状态、没有当天进度和做到一半的状态都无损往返', () => {
    for (const state of [createEmptyTrafficState(), makeState(null), makeState()]) {
      expect(decodeTrafficSection(encodeTrafficSection(state))).toEqual(state);
    }
  });

  it('编码时拒绝超出范围的进度计数', () => {
    for (const patch of [
      { completedRounds: 101 },
      { completedZones: 64 },
      { localHour: 25 },
      { unroutedTrips: -1 },
      { localResidentialId: 1.5 },
    ]) {
      expect(() => encodeTrafficSection(makeState(makeDay(patch)))).toThrow(/out of range/);
    }
  });

  it('编码时拒绝乱序、重复的行和两端颠倒的路段', () => {
    const [first, second] = LOADS.segments;
    if (!first || !second) throw new Error('expected sample rows');
    const withSegments = (segments: TrafficLoads['segments']) =>
      makeState(makeDay({ placed: { segments, intersections: [] } }));
    expect(() => encodeTrafficSection(withSegments([second, first]))).toThrow(/ascending/);
    expect(() => encodeTrafficSection(withSegments([first, first]))).toThrow(/ascending/);
    expect(() => encodeTrafficSection(withSegments([{ ...first, tileA: 15 }]))).toThrow(
      /ends out of order/,
    );
    const door = { objectId: 1, doorTile: 1, outbound: 0, inbound: 0 };
    expect(() => encodeTrafficSection(makeState(makeDay({ doorTrips: [door, door] })))).toThrow(
      /ascending/,
    );
  });

  it('拒绝长度不对的大区表和超过上限的行数', () => {
    expect(() =>
      encodeTrafficSection(makeState(makeDay({ zoneTrips: new Uint32Array(10) }))),
    ).toThrow(/length mismatch/);

    // 只写一个超限的行数：解码器在读任何一行之前就要拒绝
    const writer = new ByteWriter(8);
    writer.writeU32(65_537);
    expect(() => decodeTrafficSection(writer.toUint8Array())).toThrow(/segmentLoads count/);
  });

  it('解码时拒绝截断、尾随字节和超范围的计数', () => {
    const good = encodeTrafficSection(makeState());
    expect(() => decodeTrafficSection(good.subarray(0, good.byteLength - 1))).toThrow();
    const trailing = new Uint8Array(good.byteLength + 1);
    trailing.set(good);
    expect(() => decodeTrafficSection(trailing)).toThrow(/Trailing bytes/);

    // 有当天进度的空发布结果后面紧跟轮数、大区数、小时三个字节
    const empty = encodeTrafficSection(createEmptyTrafficState());
    const forged = new Uint8Array(empty.byteLength + 3);
    forged.set(empty);
    forged[empty.byteLength - 1] = 1;
    forged[empty.byteLength + 1] = 64;
    expect(() => decodeTrafficSection(forged)).toThrow(/completedZones out of range/);
  });
});
