import { describe, expect, it } from 'vitest';
import { ByteWriter } from './binary-io';
import { decodeTrafficSection, encodeTrafficSection } from './codec-traffic';
import {
  createEmptyTrafficState,
  createUnreachableZoneTimes,
  TRAFFIC_ZONE_PAIR_COUNT,
} from './traffic-state';
import type { DoorTrips, LinkLoads, TrafficDayProgress, TrafficState } from './traffic-state';

/** 一段路：层、起头、收尾、两个方向的负荷。 */
type LinkRow = readonly [
  layer: number,
  head: number,
  tail: number,
  forward: number,
  backward: number,
];

const FIRST: LinkRow = [0, 10, 14, 120, 80];
const SECOND: LinkRow = [0, 14, 20, 0, 4_000_000_000];
const ELEVATED: LinkRow = [2, 5, 5, 1, 2];

function makeLoads(...rows: readonly LinkRow[]): LinkLoads {
  return {
    keys: {
      layer: Uint8Array.from(rows, ([layer]) => layer),
      head: Uint32Array.from(rows, ([, head]) => head),
      tail: Uint32Array.from(rows, ([, , tail]) => tail),
    },
    forward: Uint32Array.from(rows, ([, , , forward]) => forward),
    backward: Uint32Array.from(rows, ([, , , , backward]) => backward),
  };
}

/** 一个门口：对象编号和门口格，其余各列取不同的值。 */
function makeDoors(...rows: readonly (readonly [objectId: number, doorTile: number])[]): DoorTrips {
  const column = (base: number): Uint32Array => Uint32Array.from(rows, (_, i) => base + i);
  return {
    objectId: Uint32Array.from(rows, ([objectId]) => objectId),
    doorTile: Uint16Array.from(rows, ([, doorTile]) => doorTile),
    outbound: column(5),
    inbound: column(60),
    accessTime: column(700),
    accessTiles: column(8_000),
  };
}

function makeDay(patch: Partial<TrafficDayProgress> = {}): TrafficDayProgress {
  const zoneTrips = new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT);
  zoneTrips[65] = 33;
  const zoneTiles = new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT);
  zoneTiles[2] = 41;
  return {
    dayIndex: 6,
    isDoorToDoor: false,
    zoneTrips,
    doors: makeDoors([0, 900], [12, 40], [12, 41]),
    placed: makeLoads(FIRST, SECOND, ELEVATED),
    costBasis: makeLoads(FIRST),
    zoneTimes: createUnreachableZoneTimes(),
    zoneTiles,
    directCommutes: [{ residentialId: 7, employerId: 9, time: 1_234, tiles: 21 }],
    completedRounds: 2,
    completedZones: 63,
    localHour: 24,
    localResidentialId: 77,
    routedTrips: 800,
    unroutedTrips: 11,
    ...patch,
  };
}

function makeState(day: TrafficDayProgress | null = makeDay()): TrafficState {
  const zoneTimes = createUnreachableZoneTimes();
  zoneTimes[1] = 450;
  return {
    published: {
      loads: makeLoads(FIRST, SECOND, ELEVATED),
      intersections: { tiles: Uint16Array.of(14, 65_535), loads: Uint32Array.of(200, 7) },
      zoneTimes,
      routedTrips: 300,
      unroutedTrips: 4,
    },
    day,
  };
}

/** 空的发布结果后面接上伪造的当天进度，依次是轮数、大区数、小时和是否不分大区。 */
function forgeDay(...head: readonly number[]): Uint8Array {
  const empty = encodeTrafficSection(createEmptyTrafficState());
  const forged = new Uint8Array(empty.byteLength + head.length);
  forged.set(empty);
  forged[empty.byteLength - 1] = 1;
  forged.set(head, empty.byteLength);
  return forged;
}

describe('codec-traffic', () => {
  it('空状态、没有当天进度和做到一半的状态都无损往返', () => {
    const doorToDoor = makeState(makeDay({ isDoorToDoor: true }));
    for (const state of [createEmptyTrafficState(), makeState(null), makeState(), doorToDoor]) {
      expect(decodeTrafficSection(encodeTrafficSection(state))).toEqual(state);
    }
  });

  it('没有负荷的路段不写进存档', () => {
    const placed = makeLoads(FIRST, [0, 14, 20, 0, 0], ELEVATED);
    const decoded = decodeTrafficSection(encodeTrafficSection(makeState(makeDay({ placed }))));
    expect(decoded.day?.placed).toEqual(makeLoads(FIRST, ELEVATED));
  });

  it('编码时拒绝超出范围的进度计数', () => {
    for (const patch of [
      { completedRounds: 101 },
      { completedZones: 65 },
      { localHour: 25 },
      { unroutedTrips: -1 },
      { localResidentialId: 1.5 },
    ]) {
      expect(() => encodeTrafficSection(makeState(makeDay(patch)))).toThrow(/out of range/);
    }
  });

  it('编码时拒绝乱序、重复的行和两端颠倒的路段', () => {
    const encodePlaced = (...rows: readonly LinkRow[]): Uint8Array =>
      encodeTrafficSection(makeState(makeDay({ placed: makeLoads(...rows) })));
    expect(() => encodePlaced(SECOND, FIRST)).toThrow(/ascending/);
    expect(() => encodePlaced(FIRST, FIRST)).toThrow(/ascending/);
    expect(() => encodePlaced([0, 15, 14, 1, 1])).toThrow(/ends out of order/);
    const doors = makeDoors([1, 1], [1, 1]);
    expect(() => encodeTrafficSection(makeState(makeDay({ doors })))).toThrow(/ascending/);
  });

  it('拒绝长度不对的大区表和超过上限的行数', () => {
    expect(() =>
      encodeTrafficSection(makeState(makeDay({ zoneTrips: new Uint32Array(10) }))),
    ).toThrow(/length mismatch/);

    // 只写一个超限的行数：解码器在读任何一行之前就要拒绝
    const writer = new ByteWriter(8);
    writer.writeU32(65_537);
    expect(() => decodeTrafficSection(writer.toUint8Array())).toThrow(/linkLoads count/);
  });

  it('解码时拒绝截断、尾随字节和超范围的计数', () => {
    const good = encodeTrafficSection(makeState());
    expect(() => decodeTrafficSection(good.subarray(0, good.byteLength - 1))).toThrow();
    const trailing = new Uint8Array(good.byteLength + 1);
    trailing.set(good);
    expect(() => decodeTrafficSection(trailing)).toThrow(/Trailing bytes/);

    expect(() => decodeTrafficSection(forgeDay(0, 65, 0, 0))).toThrow(
      /completedZones out of range/,
    );
    expect(() => decodeTrafficSection(forgeDay(0, 0, 0, 2))).toThrow(/isDoorToDoor out of range/);
  });
});
