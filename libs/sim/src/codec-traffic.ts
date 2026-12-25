/**
 * 交通状态段（CTSV 段 14）的二进制编解码。
 *
 * 编码和解码共用同一套范围检查；各行必须按键严格升序，重复或乱序都当作损坏拒绝。
 * 没有负荷的路段不写，读出来就是零。
 */

import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';
import { compareLinkKeys, TRAFFIC_ZONE_COUNT, TRAFFIC_ZONE_PAIR_COUNT } from './traffic-state';
import type {
  DirectCommute,
  DoorTrips,
  IntersectionLoads,
  LinkKeys,
  LinkLoads,
  TrafficDayProgress,
  TrafficPublication,
  TrafficState,
} from './traffic-state';

const MAX_U32 = 0xffff_ffff;
const MAX_LINK_LOADS = 65_536;
const MAX_INTERSECTION_LOADS = 16_384;
/** 建筑和设施的数量上限之和，再给外来车流的门口留出余量。 */
const MAX_DOOR_TRIPS = 98_304;
const MAX_DIRECT_COMMUTES = 524_288;
const MAX_ASSIGNMENT_ROUNDS = 100;
const HOURS_PER_DAY = 24;

type NumberColumn = Uint8Array | Uint16Array | Uint32Array;

function assertInt(value: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`${label} out of range [0, ${String(max)}]: ${String(value)}`);
  }
  return value;
}

function writeCounter(writer: ByteWriter, value: number, label: string): void {
  writer.writeU32(assertInt(value, MAX_U32, label));
}

function assertAscending(
  count: number,
  compare: (previous: number, current: number) => number,
  label: string,
): void {
  for (let i = 1; i < count; i++) {
    if (compare(i - 1, i) >= 0) {
      throw new Error(`${label} rows are not in strictly ascending order at ${String(i)}`);
    }
  }
}

function assertLinkKeys(keys: LinkKeys): void {
  keys.head.forEach((head, i) => {
    if (head > (keys.tail[i] ?? 0)) {
      throw new Error(`linkLoad ends out of order at ${String(i)}`);
    }
  });
  assertAscending(keys.head.length, (a, b) => compareLinkKeys(keys, a, keys, b), 'linkLoads');
}

function writeColumn(writer: ByteWriter, column: NumberColumn): void {
  for (const value of column) {
    if (column instanceof Uint8Array) writer.writeU8(value);
    else if (column instanceof Uint16Array) writer.writeU16(value);
    else writer.writeU32(value);
  }
}

/** 逐列写出等长的数列。 */
function writeColumns(writer: ByteWriter, columns: readonly NumberColumn[], label: string): void {
  const count = columns[0]?.length ?? 0;
  for (const column of columns) {
    if (column.length !== count) {
      throw new Error(`${label} length mismatch: ${String(column.length)} vs ${String(count)}`);
    }
    writeColumn(writer, column);
  }
}

function readU16Column(reader: ByteReader, count: number): Uint16Array {
  return Uint16Array.from({ length: count }, () => reader.readU16());
}

function readU32Column(reader: ByteReader, count: number): Uint32Array {
  return Uint32Array.from({ length: count }, () => reader.readU32());
}

function writeLoads(writer: ByteWriter, { keys, forward, backward }: LinkLoads): void {
  assertLinkKeys(keys);
  const isLoaded = (_: number, i: number): boolean =>
    (forward[i] ?? 0) > 0 || (backward[i] ?? 0) > 0;
  const columns = [
    keys.layer.filter(isLoaded),
    keys.head.filter(isLoaded),
    keys.tail.filter(isLoaded),
    forward.filter(isLoaded),
    backward.filter(isLoaded),
  ];
  writer.writeU32(assertBoundedCount(columns[0]?.length ?? 0, MAX_LINK_LOADS, 'linkLoads'));
  writeColumns(writer, columns, 'linkLoads');
}

function readLoads(reader: ByteReader): LinkLoads {
  const count = assertBoundedCount(reader.readU32(), MAX_LINK_LOADS, 'linkLoads');
  const keys = {
    layer: Uint8Array.from({ length: count }, () => reader.readU8()),
    head: readU32Column(reader, count),
    tail: readU32Column(reader, count),
  };
  assertLinkKeys(keys);
  return { keys, forward: readU32Column(reader, count), backward: readU32Column(reader, count) };
}

function assertIntersectionOrder({ tiles }: IntersectionLoads): void {
  assertAscending(tiles.length, (a, b) => (tiles[a] ?? 0) - (tiles[b] ?? 0), 'intersectionLoads');
}

function writeIntersections(writer: ByteWriter, rows: IntersectionLoads): void {
  assertIntersectionOrder(rows);
  writer.writeU32(
    assertBoundedCount(rows.tiles.length, MAX_INTERSECTION_LOADS, 'intersectionLoads'),
  );
  writeColumns(writer, [rows.tiles, rows.loads], 'intersectionLoads');
}

function readIntersections(reader: ByteReader): IntersectionLoads {
  const count = assertBoundedCount(reader.readU32(), MAX_INTERSECTION_LOADS, 'intersectionLoads');
  const rows = { tiles: readU16Column(reader, count), loads: readU32Column(reader, count) };
  assertIntersectionOrder(rows);
  return rows;
}

function writeZonePairs(writer: ByteWriter, table: Uint32Array, label: string): void {
  if (table.length !== TRAFFIC_ZONE_PAIR_COUNT) {
    throw new Error(`${label} length mismatch: ${String(table.length)}`);
  }
  writeColumn(writer, table);
}

function readZonePairs(reader: ByteReader): Uint32Array {
  return readU32Column(reader, TRAFFIC_ZONE_PAIR_COUNT);
}

function assertDoorOrder({ objectId, doorTile }: DoorTrips): void {
  assertAscending(
    objectId.length,
    (a, b) => (objectId[a] ?? 0) - (objectId[b] ?? 0) || (doorTile[a] ?? 0) - (doorTile[b] ?? 0),
    'doorTrips',
  );
}

function writeDoors(writer: ByteWriter, doors: DoorTrips): void {
  assertDoorOrder(doors);
  writer.writeU32(assertBoundedCount(doors.objectId.length, MAX_DOOR_TRIPS, 'doorTrips'));
  const { objectId, doorTile, outbound, inbound, accessTime, accessTiles } = doors;
  writeColumns(
    writer,
    [objectId, doorTile, outbound, inbound, accessTime, accessTiles],
    'doorTrips',
  );
}

function readDoors(reader: ByteReader): DoorTrips {
  const count = assertBoundedCount(reader.readU32(), MAX_DOOR_TRIPS, 'doorTrips');
  const doors = {
    objectId: readU32Column(reader, count),
    doorTile: readU16Column(reader, count),
    outbound: readU32Column(reader, count),
    inbound: readU32Column(reader, count),
    accessTime: readU32Column(reader, count),
    accessTiles: readU32Column(reader, count),
  };
  assertDoorOrder(doors);
  return doors;
}

function writeDirectCommutes(writer: ByteWriter, rows: readonly DirectCommute[]): void {
  writer.writeU32(assertBoundedCount(rows.length, MAX_DIRECT_COMMUTES, 'directCommutes'));
  for (const row of rows) {
    writeCounter(writer, row.residentialId, 'directCommute.residentialId');
    writeCounter(writer, row.employerId, 'directCommute.employerId');
    writeCounter(writer, row.time, 'directCommute.time');
    writeCounter(writer, row.tiles, 'directCommute.tiles');
  }
}

function readDirectCommutes(reader: ByteReader): DirectCommute[] {
  const count = assertBoundedCount(reader.readU32(), MAX_DIRECT_COMMUTES, 'directCommutes');
  return Array.from({ length: count }, () => ({
    residentialId: reader.readU32(),
    employerId: reader.readU32(),
    time: reader.readU32(),
    tiles: reader.readU32(),
  }));
}

function readFlag(reader: ByteReader, label: string): boolean {
  return assertInt(reader.readU8(), 1, label) === 1;
}

function assertStage(
  day: Pick<TrafficDayProgress, 'completedRounds' | 'completedZones' | 'localHour'>,
): void {
  assertInt(day.completedRounds, MAX_ASSIGNMENT_ROUNDS, 'traffic.completedRounds');
  assertInt(day.completedZones, TRAFFIC_ZONE_COUNT, 'traffic.completedZones');
  assertInt(day.localHour, HOURS_PER_DAY, 'traffic.localHour');
}

function writeDay(writer: ByteWriter, day: TrafficDayProgress): void {
  assertStage(day);
  writer.writeU8(day.completedRounds);
  writer.writeU8(day.completedZones);
  writer.writeU8(day.localHour);
  writer.writeU8(day.isDoorToDoor ? 1 : 0);
  writeCounter(writer, day.dayIndex, 'traffic.dayIndex');
  writeCounter(writer, day.localResidentialId, 'traffic.localResidentialId');
  writeCounter(writer, day.routedTrips, 'traffic.routedTrips');
  writeCounter(writer, day.unroutedTrips, 'traffic.unroutedTrips');
  writeZonePairs(writer, day.zoneTrips, 'traffic.zoneTrips');
  writeDoors(writer, day.doors);
  writeLoads(writer, day.placed);
  writeLoads(writer, day.costBasis);
  writeZonePairs(writer, day.zoneTimes, 'traffic.zoneTimes');
  writeZonePairs(writer, day.zoneTiles, 'traffic.zoneTiles');
  writeDirectCommutes(writer, day.directCommutes);
}

function readDay(reader: ByteReader): TrafficDayProgress {
  const stage = {
    completedRounds: reader.readU8(),
    completedZones: reader.readU8(),
    localHour: reader.readU8(),
  };
  assertStage(stage);
  return {
    ...stage,
    isDoorToDoor: readFlag(reader, 'traffic.isDoorToDoor'),
    dayIndex: reader.readU32(),
    localResidentialId: reader.readU32(),
    routedTrips: reader.readU32(),
    unroutedTrips: reader.readU32(),
    zoneTrips: readZonePairs(reader),
    doors: readDoors(reader),
    placed: readLoads(reader),
    costBasis: readLoads(reader),
    zoneTimes: readZonePairs(reader),
    zoneTiles: readZonePairs(reader),
    directCommutes: readDirectCommutes(reader),
  };
}

function writePublication(writer: ByteWriter, published: TrafficPublication): void {
  writeLoads(writer, published.loads);
  writeIntersections(writer, published.intersections);
  writeZonePairs(writer, published.zoneTimes, 'traffic.published.zoneTimes');
  writeCounter(writer, published.routedTrips, 'traffic.published.routedTrips');
  writeCounter(writer, published.unroutedTrips, 'traffic.published.unroutedTrips');
}

function readPublication(reader: ByteReader): TrafficPublication {
  return {
    loads: readLoads(reader),
    intersections: readIntersections(reader),
    zoneTimes: readZonePairs(reader),
    routedTrips: reader.readU32(),
    unroutedTrips: reader.readU32(),
  };
}

/** 编码交通状态段。 */
export function encodeTrafficSection({ published, day }: TrafficState): Uint8Array {
  const writer = new ByteWriter();
  writePublication(writer, published);
  writer.writeU8(day ? 1 : 0);
  if (day) writeDay(writer, day);
  return writer.toUint8Array();
}

/** 解码交通状态段；尾随字节、越界计数和乱序的行都当作损坏拒绝。 */
export function decodeTrafficSection(bytes: Uint8Array): TrafficState {
  const reader = new ByteReader(bytes);
  const published = readPublication(reader);
  const day = reader.readU8() === 0 ? null : readDay(reader);
  if (reader.remaining() !== 0) {
    throw new Error(`Trailing bytes in traffic section: ${String(reader.remaining())} unread`);
  }
  return { published, day };
}
