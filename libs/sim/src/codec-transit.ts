/**
 * 公交和地铁线路的二进制编解码（CTSV 段 13 和 CTVF 可选段 14 共用线路的格式）。
 *
 * 每条线在编码和解码时都过一遍协议里的线路规则，存档、已核数据和同步负载认的是同一种合法线路。
 */

import {
  MAX_TRANSIT_LINES_PER_BATCH,
  MAX_TRANSIT_PATH_TILES,
  MAX_TRANSIT_STOPS_PER_LINE,
  syncTransitLineSchema,
} from '@city-link/protocol';
import type { SyncTransitLine } from '@city-link/protocol';
import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';
import { decodeObjectStatus, encodeObjectStatus } from './codec-sections';

const BUS_MODE_CODE = 0;
const METRO_MODE_CODE = 1;

/** 存档里的线路：全部线路，加上正在改线的那些线原来的样子。 */
export interface TransitLinesSectionData {
  readonly lines: SyncTransitLine[];
  readonly originals: SyncTransitLine[];
}

function parseLine(line: unknown): SyncTransitLine {
  const parsed = syncTransitLineSchema.safeParse(line);
  if (!parsed.success) {
    throw new Error(`Invalid transit line: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
  }
  return parsed.data;
}

function assertLineSet(lines: readonly SyncTransitLine[], label: string): void {
  let previousId = 0;
  const numbers = new Set<string>();
  for (const line of lines) {
    if (line.id <= previousId) {
      throw new Error(`${label} are not in strictly ascending id order at ${String(line.id)}`);
    }
    previousId = line.id;
    const numberKey = `${line.mode}:${String(line.number)}`;
    if (numbers.has(numberKey)) {
      throw new Error(`Duplicate transit line number: ${numberKey}`);
    }
    numbers.add(numberKey);
  }
}

function writeTiles(writer: ByteWriter, tiles: readonly number[]): void {
  writer.writeU16(tiles.length);
  for (const tile of tiles) {
    writer.writeU16(tile);
  }
}

function readTiles(reader: ByteReader, max: number, label: string): number[] {
  const count = assertBoundedCount(reader.readU16(), max, label);
  const tiles: number[] = [];
  for (let i = 0; i < count; i++) {
    tiles.push(reader.readU16());
  }
  return tiles;
}

function writeLines(writer: ByteWriter, lines: readonly SyncTransitLine[], label: string): void {
  assertBoundedCount(lines.length, MAX_TRANSIT_LINES_PER_BATCH, label);
  assertLineSet(lines, label);
  writer.writeU8(lines.length);
  for (const item of lines) {
    const line = parseLine(item);
    writer.writeU32(line.id);
    writer.writeU8(line.mode === 'bus' ? BUS_MODE_CODE : METRO_MODE_CODE);
    writer.writeU8(line.number);
    writer.writeBool(line.loop);
    writer.writeBool(line.suspended);
    writer.writeU8(encodeObjectStatus(line.status));
    writer.writeSafeInt64(line.startedAt);
    writer.writeSafeInt64(line.finishAt);
    writeTiles(writer, line.stops);
    writeTiles(writer, line.path);
  }
}

function decodeMode(code: number): SyncTransitLine['mode'] {
  if (code === BUS_MODE_CODE) return 'bus';
  if (code === METRO_MODE_CODE) return 'metro';
  throw new Error(`Invalid transit mode code: ${String(code)}`);
}

function readLines(reader: ByteReader, label: string): SyncTransitLine[] {
  const count = assertBoundedCount(reader.readU8(), MAX_TRANSIT_LINES_PER_BATCH, label);
  const lines: SyncTransitLine[] = [];
  for (let i = 0; i < count; i++) {
    lines.push(
      parseLine({
        id: reader.readU32(),
        mode: decodeMode(reader.readU8()),
        number: reader.readU8(),
        loop: reader.readBool(),
        suspended: reader.readBool(),
        status: decodeObjectStatus(reader.readU8()),
        startedAt: reader.readSafeInt64(),
        finishAt: reader.readSafeInt64(),
        stops: readTiles(reader, MAX_TRANSIT_STOPS_PER_LINE, 'transitLine.stops'),
        path: readTiles(reader, MAX_TRANSIT_PATH_TILES, 'transitLine.path'),
      }),
    );
  }
  assertLineSet(lines, label);
  return lines;
}

function assertExhausted(reader: ByteReader): void {
  if (reader.remaining() !== 0) {
    throw new Error(`Trailing bytes in transit section: ${String(reader.remaining())} unread`);
  }
}

/** 改线期间的原线路必须对应一条同编号、同种类的线。 */
function assertOriginalsMatchLines(data: TransitLinesSectionData): void {
  const byId = new Map(data.lines.map((line) => [line.id, line]));
  for (const original of data.originals) {
    const line = byId.get(original.id);
    if (line?.mode !== original.mode || line.number !== original.number) {
      throw new Error(`Original transit line has no matching line: ${String(original.id)}`);
    }
  }
}

/** 编码一组线路（已核数据用）；线路须按编号升序。 */
export function encodeTransitLines(lines: readonly SyncTransitLine[]): Uint8Array {
  const writer = new ByteWriter(256);
  writeLines(writer, lines, 'transitLines');
  return writer.toUint8Array();
}

/** 解码一组线路（已核数据用）。 */
export function decodeTransitLines(bytes: Uint8Array): SyncTransitLine[] {
  const reader = new ByteReader(bytes);
  const lines = readLines(reader, 'transitLines');
  assertExhausted(reader);
  return lines;
}

/** 编码存档的线路段：全部线路和改线中的原线路。 */
export function encodeTransitLinesSection(data: TransitLinesSectionData): Uint8Array {
  assertOriginalsMatchLines(data);
  const writer = new ByteWriter(256);
  writeLines(writer, data.lines, 'transitLines');
  writeLines(writer, data.originals, 'transitLineOriginals');
  return writer.toUint8Array();
}

/** 解码存档的线路段。 */
export function decodeTransitLinesSection(bytes: Uint8Array): TransitLinesSectionData {
  const reader = new ByteReader(bytes);
  const lines = readLines(reader, 'transitLines');
  const originals = readLines(reader, 'transitLineOriginals');
  assertExhausted(reader);
  const data = { lines, originals };
  assertOriginalsMatchLines(data);
  return data;
}
