/**
 * 交通状态段（CTSV 段 14）的二进制编解码。
 *
 * 编码和解码共用同一套范围检查；各行必须按键严格升序，重复或乱序都当作损坏拒绝。
 */

import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';
import {
  compareDoorTrips,
  compareSegmentLoads,
  TRAFFIC_ZONE_COUNT,
  TRAFFIC_ZONE_PAIR_COUNT,
} from './traffic-state';
import type {
  DoorTrips,
  IntersectionLoad,
  SegmentLoad,
  TrafficDayProgress,
  TrafficLoads,
  TrafficState,
} from './traffic-state';

const MAP_TILE_COUNT = 256 * 256;
const MAX_U32 = 0xffff_ffff;
const MAX_SEGMENT_LOADS = 65_536;
const MAX_INTERSECTION_LOADS = 16_384;
/** 建筑和设施的数量上限之和，再给外来车流的门口留出余量。 */
const MAX_DOOR_TRIPS = 98_304;
const MAX_ASSIGNMENT_ROUNDS = 100;
const HOURS_PER_DAY = 24;

function assertInt(value: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`${label} out of range [0, ${String(max)}]: ${String(value)}`);
  }
  return value;
}

function assertAscending<T>(
  rows: readonly T[],
  compare: (a: T, b: T) => number,
  label: string,
): void {
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const row = rows[i];
    if (prev !== undefined && row !== undefined && compare(prev, row) >= 0) {
      throw new Error(`${label} rows are not in strictly ascending order at ${String(i)}`);
    }
  }
}

function assertSegmentLoads(rows: readonly SegmentLoad[]): void {
  for (const row of rows) {
    if (row.tileA > row.tileB) {
      throw new Error(`segmentLoad ends out of order: ${String(row.tileA)}, ${String(row.tileB)}`);
    }
  }
  assertAscending(rows, compareSegmentLoads, 'segmentLoads');
}

function compareIntersectionLoads(a: IntersectionLoad, b: IntersectionLoad): number {
  return a.tileIndex - b.tileIndex;
}

function writeU32Checked(writer: ByteWriter, value: number, label: string): void {
  writer.writeU32(assertInt(value, MAX_U32, label));
}

function writeTile(writer: ByteWriter, tile: number, label: string): void {
  writer.writeU16(assertInt(tile, MAP_TILE_COUNT - 1, label));
}

function writeLoads(writer: ByteWriter, loads: TrafficLoads): void {
  assertBoundedCount(loads.segments.length, MAX_SEGMENT_LOADS, 'segmentLoads');
  assertSegmentLoads(loads.segments);
  writer.writeU32(loads.segments.length);
  for (const row of loads.segments) {
    writeU32Checked(writer, row.segmentId, 'segmentLoad.segmentId');
    writeTile(writer, row.tileA, 'segmentLoad.tileA');
    writeTile(writer, row.tileB, 'segmentLoad.tileB');
    writeU32Checked(writer, row.forward, 'segmentLoad.forward');
    writeU32Checked(writer, row.backward, 'segmentLoad.backward');
  }
  assertBoundedCount(loads.intersections.length, MAX_INTERSECTION_LOADS, 'intersectionLoads');
  assertAscending(loads.intersections, compareIntersectionLoads, 'intersectionLoads');
  writer.writeU32(loads.intersections.length);
  for (const row of loads.intersections) {
    writeTile(writer, row.tileIndex, 'intersectionLoad.tileIndex');
    writeU32Checked(writer, row.load, 'intersectionLoad.load');
  }
}

function readLoads(reader: ByteReader): TrafficLoads {
  const segmentCount = assertBoundedCount(reader.readU32(), MAX_SEGMENT_LOADS, 'segmentLoads');
  const segments: SegmentLoad[] = [];
  for (let i = 0; i < segmentCount; i++) {
    segments.push({
      segmentId: reader.readU32(),
      tileA: reader.readU16(),
      tileB: reader.readU16(),
      forward: reader.readU32(),
      backward: reader.readU32(),
    });
  }
  assertSegmentLoads(segments);
  const intersectionCount = assertBoundedCount(
    reader.readU32(),
    MAX_INTERSECTION_LOADS,
    'intersectionLoads',
  );
  const intersections: IntersectionLoad[] = [];
  for (let i = 0; i < intersectionCount; i++) {
    intersections.push({ tileIndex: reader.readU16(), load: reader.readU32() });
  }
  assertAscending(intersections, compareIntersectionLoads, 'intersectionLoads');
  return { segments, intersections };
}

function writeZonePairs(writer: ByteWriter, table: Uint32Array, label: string): void {
  if (table.length !== TRAFFIC_ZONE_PAIR_COUNT) {
    throw new Error(`${label} length mismatch: ${String(table.length)}`);
  }
  for (const value of table) {
    writer.writeU32(value);
  }
}

function readZonePairs(reader: ByteReader): Uint32Array {
  const table = new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT);
  for (let i = 0; i < TRAFFIC_ZONE_PAIR_COUNT; i++) {
    table[i] = reader.readU32();
  }
  return table;
}

function writeDoorTrips(writer: ByteWriter, rows: readonly DoorTrips[]): void {
  assertBoundedCount(rows.length, MAX_DOOR_TRIPS, 'doorTrips');
  assertAscending(rows, compareDoorTrips, 'doorTrips');
  writer.writeU32(rows.length);
  for (const row of rows) {
    writeU32Checked(writer, row.objectId, 'doorTrips.objectId');
    writeTile(writer, row.doorTile, 'doorTrips.doorTile');
    writeU32Checked(writer, row.outbound, 'doorTrips.outbound');
    writeU32Checked(writer, row.inbound, 'doorTrips.inbound');
  }
}

function readDoorTrips(reader: ByteReader): DoorTrips[] {
  const count = assertBoundedCount(reader.readU32(), MAX_DOOR_TRIPS, 'doorTrips');
  const rows: DoorTrips[] = [];
  for (let i = 0; i < count; i++) {
    rows.push({
      objectId: reader.readU32(),
      doorTile: reader.readU16(),
      outbound: reader.readU32(),
      inbound: reader.readU32(),
    });
  }
  assertAscending(rows, compareDoorTrips, 'doorTrips');
  return rows;
}

function assertDayCounters(
  day: Pick<TrafficDayProgress, 'completedRounds' | 'completedZones' | 'localHour'>,
): void {
  assertInt(day.completedRounds, MAX_ASSIGNMENT_ROUNDS, 'traffic.completedRounds');
  assertInt(day.completedZones, TRAFFIC_ZONE_COUNT - 1, 'traffic.completedZones');
  assertInt(day.localHour, HOURS_PER_DAY, 'traffic.localHour');
}

function writeDay(writer: ByteWriter, day: TrafficDayProgress): void {
  assertDayCounters(day);
  writer.writeU8(day.completedRounds);
  writer.writeU8(day.completedZones);
  writer.writeU8(day.localHour);
  writeU32Checked(writer, day.localResidentialId, 'traffic.localResidentialId');
  writeU32Checked(writer, day.unroutedTrips, 'traffic.unroutedTrips');
  writeZonePairs(writer, day.zoneTrips, 'traffic.zoneTrips');
  writeDoorTrips(writer, day.doorTrips);
  writeLoads(writer, day.placed);
  writeLoads(writer, day.costBasis);
  writeZonePairs(writer, day.zoneTimes, 'traffic.zoneTimes');
}

function readDay(reader: ByteReader): TrafficDayProgress {
  const counters = {
    completedRounds: reader.readU8(),
    completedZones: reader.readU8(),
    localHour: reader.readU8(),
  };
  assertDayCounters(counters);
  return {
    ...counters,
    localResidentialId: reader.readU32(),
    unroutedTrips: reader.readU32(),
    zoneTrips: readZonePairs(reader),
    doorTrips: readDoorTrips(reader),
    placed: readLoads(reader),
    costBasis: readLoads(reader),
    zoneTimes: readZonePairs(reader),
  };
}

/** 编码交通状态段。 */
export function encodeTrafficSection(traffic: TrafficState): Uint8Array {
  const writer = new ByteWriter(32 * 1024);
  const { published, day } = traffic;
  writeLoads(writer, published.loads);
  writeZonePairs(writer, published.zoneTimes, 'published.zoneTimes');
  writeU32Checked(writer, published.unroutedTrips, 'published.unroutedTrips');
  writer.writeBool(day !== null);
  if (day) {
    writeDay(writer, day);
  }
  return writer.toUint8Array();
}

/** 解码交通状态段；数量、范围、顺序不对或有多余字节时抛错。 */
export function decodeTrafficSection(bytes: Uint8Array): TrafficState {
  const reader = new ByteReader(bytes);
  const published = {
    loads: readLoads(reader),
    zoneTimes: readZonePairs(reader),
    unroutedTrips: reader.readU32(),
  };
  const day = reader.readBool() ? readDay(reader) : null;
  if (reader.remaining() !== 0) {
    throw new Error(`Trailing bytes in traffic section: ${String(reader.remaining())} unread`);
  }
  return { published, day };
}
