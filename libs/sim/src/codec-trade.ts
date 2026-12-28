/**
 * CTSV v7 段 20（客户端地区结算 3 次平滑窗口与最新下发摘要）与
 * CTVF v1 可选段 16（服务端最近 3 份地区结算分档售出率历史）二进制编解码及纯函数维护工具。
 */

import type {
  RegionResultPortKind,
  RegionResultPortMetric,
  RegionResultTransitFlow,
  RegionResultTransitMode,
  TierSaleRateEntry,
} from '@city-link/protocol';
import {
  MAX_REGION_RESULT_MAIN_DESTINATIONS,
  MAX_REGION_RESULT_PORTS,
  MAX_REGION_RESULT_TIER_KEYS,
  MAX_REGION_RESULT_TRANSIT_FLOWS,
} from '@city-link/protocol';
import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { clampInt } from './fixed-math';
import type { TradeDeliveredHistoryEntry, TradeDeliveredState } from './trade-smoothing';

const MAX_HISTORY_ENTRIES = 3;
const MAX_RATE_MILLI = 1_000;

/** 服务端售出率历史保留与过期校验的结算滑窗日数（与 3 次平滑窗口一致）。 */
export const SALE_CAP_HISTORY_WINDOW = MAX_HISTORY_ENTRIES;

const PORT_KINDS: readonly RegionResultPortKind[] = [
  'highway',
  'rail',
  'riverPort',
  'domesticAirport',
  'internationalAirport',
  'internationalPort',
];

const TRANSIT_MODES: readonly RegionResultTransitMode[] = ['highway', 'rail', 'waterway', 'air'];

/** 服务端 CTVF 可选段 16 保存的单份地区结算售出率历史条目。 */
export interface VerifiedSaleCapHistoryEntry {
  readonly gameDate: number;
  readonly tierSaleRates: Record<string, TierSaleRateEntry>;
}

/** 服务端售出率上限输出结构（与 `VerifiedSaleCaps` 同构）。 */
export interface DerivedSaleCaps {
  ratesMilli: Record<string, number>;
  latestRegionGameDate: number;
}

function encodePortKind(kind: RegionResultPortKind): number {
  const idx = PORT_KINDS.indexOf(kind);
  if (idx < 0) throw new Error(`Invalid RegionResultPortKind: ${kind}`);
  return idx;
}

function decodePortKind(code: number): RegionResultPortKind {
  const kind = PORT_KINDS[code];
  if (!kind) throw new Error(`Invalid RegionResultPortKind code: ${String(code)}`);
  return kind;
}

function encodeTransitMode(mode: RegionResultTransitMode): number {
  const idx = TRANSIT_MODES.indexOf(mode);
  if (idx < 0) throw new Error(`Invalid RegionResultTransitMode: ${mode}`);
  return idx;
}

function decodeTransitMode(code: number): RegionResultTransitMode {
  const mode = TRANSIT_MODES[code];
  if (!mode) throw new Error(`Invalid RegionResultTransitMode code: ${String(code)}`);
  return mode;
}

function assertValidMilli(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_RATE_MILLI) {
    throw new Error(`${label} out of range [0, 1000]: ${String(value)}`);
  }
  return value;
}

function writeTierSaleRateMap(
  writer: ByteWriter,
  map: Readonly<Record<string, TierSaleRateEntry>>,
  label: string,
): void {
  const keys = Object.keys(map).sort();
  assertBoundedCount(keys.length, MAX_REGION_RESULT_TIER_KEYS, label);
  writer.writeU16(keys.length);
  for (const key of keys) {
    const entry = map[key];
    if (!entry) continue;
    writer.writeString(key);
    writer.writeU16(assertValidMilli(entry.regionalMilli, `${label}.${key}.regionalMilli`));
    writer.writeU16(assertValidMilli(entry.nationalMilli, `${label}.${key}.nationalMilli`));
    writer.writeU16(assertValidMilli(entry.foreignMilli, `${label}.${key}.foreignMilli`));
  }
}

function readTierSaleRateMap(reader: ByteReader, label: string): Record<string, TierSaleRateEntry> {
  const count = assertBoundedCount(reader.readU16(), MAX_REGION_RESULT_TIER_KEYS, label);
  const out: Record<string, TierSaleRateEntry> = {};
  for (let i = 0; i < count; i++) {
    const key = reader.readString();
    const regionalMilli = assertValidMilli(reader.readU16(), `${label}.${key}.regionalMilli`);
    const nationalMilli = assertValidMilli(reader.readU16(), `${label}.${key}.nationalMilli`);
    const foreignMilli = assertValidMilli(reader.readU16(), `${label}.${key}.foreignMilli`);
    out[key] = { regionalMilli, nationalMilli, foreignMilli };
  }
  return out;
}

function writePortMetrics(writer: ByteWriter, ports: readonly RegionResultPortMetric[]): void {
  assertBoundedCount(ports.length, MAX_REGION_RESULT_PORTS, 'tradeDelivered.byPort');
  writer.writeU16(ports.length);
  for (const p of ports) {
    writer.writeString(p.portKey);
    writer.writeU8(encodePortKind(p.kind));
    const flags = (p.pairId !== undefined ? 1 : 0) | (p.facilityId !== undefined ? 2 : 0);
    writer.writeU8(flags);
    if (p.pairId !== undefined) writer.writeString(p.pairId);
    if (p.facilityId !== undefined) writer.writeU32(p.facilityId >>> 0);
    writer.writeU32(p.outboundUnits >>> 0);
    writer.writeU32(p.inboundUnits >>> 0);
    writer.writeU32(p.transitUnits >>> 0);
    writer.writeSafeInt64(p.tollAmount);
  }
}

function readPortMetrics(reader: ByteReader): RegionResultPortMetric[] {
  const count = assertBoundedCount(
    reader.readU16(),
    MAX_REGION_RESULT_PORTS,
    'tradeDelivered.byPort',
  );
  const out: RegionResultPortMetric[] = [];
  for (let i = 0; i < count; i++) {
    const portKey = reader.readString();
    const kind = decodePortKind(reader.readU8());
    const flags = reader.readU8();
    const pairId = (flags & 1) !== 0 ? reader.readString() : undefined;
    const facilityId = (flags & 2) !== 0 ? reader.readU32() : undefined;
    const outboundUnits = reader.readU32();
    const inboundUnits = reader.readU32();
    const transitUnits = reader.readU32();
    const tollAmount = reader.readSafeInt64();
    if (tollAmount < 0) throw new Error(`Invalid port tollAmount: ${String(tollAmount)}`);
    out.push({
      portKey,
      kind,
      ...(pairId !== undefined ? { pairId } : {}),
      ...(facilityId !== undefined ? { facilityId } : {}),
      outboundUnits,
      inboundUnits,
      transitUnits,
      tollAmount,
    });
  }
  return out;
}

function writeTransitFlows(writer: ByteWriter, flows: readonly RegionResultTransitFlow[]): void {
  assertBoundedCount(flows.length, MAX_REGION_RESULT_TRANSIT_FLOWS, 'tradeDelivered.transitFlows');
  writer.writeU16(flows.length);
  for (const f of flows) {
    writer.writeString(f.fromPortKey);
    writer.writeString(f.toPortKey);
    writer.writeU8(encodeTransitMode(f.mode));
    writer.writeU32(f.cargoUnits >>> 0);
    writer.writeSafeInt64(f.tollAmount);
  }
}

function readTransitFlows(reader: ByteReader): RegionResultTransitFlow[] {
  const count = assertBoundedCount(
    reader.readU16(),
    MAX_REGION_RESULT_TRANSIT_FLOWS,
    'tradeDelivered.transitFlows',
  );
  const out: RegionResultTransitFlow[] = [];
  for (let i = 0; i < count; i++) {
    const fromPortKey = reader.readString();
    const toPortKey = reader.readString();
    const mode = decodeTransitMode(reader.readU8());
    const cargoUnits = reader.readU32();
    const tollAmount = reader.readSafeInt64();
    if (tollAmount < 0) throw new Error(`Invalid transitFlow tollAmount: ${String(tollAmount)}`);
    out.push({ fromPortKey, toPortKey, mode, cargoUnits, tollAmount });
  }
  return out;
}

function writeMainDestinations(writer: ByteWriter, dests: Readonly<Record<string, string>>): void {
  const keys = Object.keys(dests).sort();
  assertBoundedCount(
    keys.length,
    MAX_REGION_RESULT_MAIN_DESTINATIONS,
    'tradeDelivered.mainDestinations',
  );
  writer.writeU16(keys.length);
  for (const key of keys) {
    writer.writeString(key);
    writer.writeString(dests[key] ?? '');
  }
}

function readMainDestinations(reader: ByteReader): Record<string, string> {
  const count = assertBoundedCount(
    reader.readU16(),
    MAX_REGION_RESULT_MAIN_DESTINATIONS,
    'tradeDelivered.mainDestinations',
  );
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    const key = reader.readString();
    out[key] = reader.readString();
  }
  return out;
}

/** 编码 CTSV v7 段 20（`SECTION_TRADE_DELIVERED`）。 */
export function encodeTradeDeliveredSection(data: TradeDeliveredState): Uint8Array {
  assertBoundedCount(
    data.deliveredHistory.length,
    MAX_HISTORY_ENTRIES,
    'tradeDelivered.deliveredHistory',
  );
  const writer = new ByteWriter(128);
  writer.writeU32(data.latestDeliveredGameDate >>> 0);
  writer.writeU8(data.deliveredHistory.length);
  for (const item of data.deliveredHistory) {
    writer.writeU32(item.gameDate >>> 0);
    writeTierSaleRateMap(writer, item.tierSaleRates, 'deliveredHistory.tierSaleRates');
  }
  writeTierSaleRateMap(writer, data.latestTierAverage, 'tradeDelivered.latestTierAverage');
  writer.writeU32(data.visitorsShort >>> 0);
  writer.writeU32(data.visitorsLong >>> 0);
  writer.writeU32(data.shoppers >>> 0);
  writePortMetrics(writer, data.byPort);
  writeTransitFlows(writer, data.transitFlows);
  writeMainDestinations(writer, data.mainDestinations);
  return writer.toUint8Array();
}

/** 解码 CTSV v7 段 20（`SECTION_TRADE_DELIVERED`）。 */
export function decodeTradeDeliveredSection(bytes: Uint8Array): TradeDeliveredState {
  const reader = new ByteReader(bytes);
  const latestDeliveredGameDate = reader.readU32();
  const histCount = assertBoundedCount(
    reader.readU8(),
    MAX_HISTORY_ENTRIES,
    'tradeDelivered.deliveredHistory',
  );
  const deliveredHistory: TradeDeliveredHistoryEntry[] = [];
  for (let i = 0; i < histCount; i++) {
    const gameDate = reader.readU32();
    const tierSaleRates = readTierSaleRateMap(reader, 'deliveredHistory.tierSaleRates');
    deliveredHistory.push({ gameDate, tierSaleRates });
  }
  const latestTierAverage = readTierSaleRateMap(reader, 'tradeDelivered.latestTierAverage');
  const visitorsShort = reader.readU32();
  const visitorsLong = reader.readU32();
  const shoppers = reader.readU32();
  const byPort = readPortMetrics(reader);
  const transitFlows = readTransitFlows(reader);
  const mainDestinations = readMainDestinations(reader);
  if (reader.remaining() !== 0) {
    throw new Error(
      `Trailing bytes in tradeDelivered section: ${String(reader.remaining())} unread`,
    );
  }
  return {
    latestDeliveredGameDate,
    deliveredHistory,
    latestTierAverage,
    visitorsShort,
    visitorsLong,
    shoppers,
    byPort,
    transitFlows,
    mainDestinations,
  };
}

/** 编码 CTVF v1 可选段 16（`SECTION_SALE_CAP_HISTORY`）。 */
export function encodeSaleCapHistorySection(
  history: readonly VerifiedSaleCapHistoryEntry[],
): Uint8Array {
  assertBoundedCount(history.length, MAX_HISTORY_ENTRIES, 'saleCapHistory');
  const writer = new ByteWriter(64);
  writer.writeU8(history.length);
  for (const item of history) {
    writer.writeU32(item.gameDate >>> 0);
    writeTierSaleRateMap(writer, item.tierSaleRates, 'saleCapHistory.tierSaleRates');
  }
  return writer.toUint8Array();
}

/** 解码 CTVF v1 可选段 16（`SECTION_SALE_CAP_HISTORY`）。 */
export function decodeSaleCapHistorySection(bytes: Uint8Array): VerifiedSaleCapHistoryEntry[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU8(), MAX_HISTORY_ENTRIES, 'saleCapHistory');
  const out: VerifiedSaleCapHistoryEntry[] = [];
  for (let i = 0; i < count; i++) {
    const gameDate = reader.readU32();
    const tierSaleRates = readTierSaleRateMap(reader, 'saleCapHistory.tierSaleRates');
    out.push({ gameDate, tierSaleRates });
  }
  if (reader.remaining() !== 0) {
    throw new Error(
      `Trailing bytes in saleCapHistory section: ${String(reader.remaining())} unread`,
    );
  }
  return out;
}

/**
 * 服务端纯函数：将一份新的地区结算分档售出率记入最近 `windowSize`（默认 3）份历史，按 `gameDate` 升序去重保留。
 */
export function recordRegionResultIntoSaleCapHistory(
  prevHistory: readonly VerifiedSaleCapHistoryEntry[],
  gameDate: number,
  tierSaleRates: Readonly<Record<string, TierSaleRateEntry>>,
  windowSize = BALANCE_CONFIG_V1.demand.saleRateSmoothWindow,
): VerifiedSaleCapHistoryEntry[] {
  const maxEntries = clampInt(Math.trunc(windowSize), 1, MAX_HISTORY_ENTRIES);
  const normalizedRates: Record<string, TierSaleRateEntry> = {};
  for (const key of Object.keys(tierSaleRates).sort()) {
    const r = tierSaleRates[key];
    if (!r) continue;
    normalizedRates[key] = {
      regionalMilli: clampInt(Math.trunc(r.regionalMilli), 0, MAX_RATE_MILLI),
      nationalMilli: clampInt(Math.trunc(r.nationalMilli), 0, MAX_RATE_MILLI),
      foreignMilli: clampInt(Math.trunc(r.foreignMilli), 0, MAX_RATE_MILLI),
    };
  }
  if (Object.keys(normalizedRates).length === 0) {
    return prevHistory.map((entry) => ({
      gameDate: entry.gameDate,
      tierSaleRates: { ...entry.tierSaleRates },
    }));
  }
  const next = prevHistory
    .filter((entry) => entry.gameDate !== gameDate)
    .map((entry) => ({
      gameDate: entry.gameDate,
      tierSaleRates: { ...entry.tierSaleRates },
    }));
  next.push({ gameDate: Math.max(0, Math.trunc(gameDate)), tierSaleRates: normalizedRates });
  next.sort((a, b) => a.gameDate - b.gameDate);
  while (next.length > maxEntries) next.shift();
  return next;
}

/**
 * 服务端纯函数：从最近最多 3 份 `region_result` 历史派生 `saleCaps`（每档取 3 份最大值供税上限校验）。
 */
export function deriveMaxSaleCapsFromHistory(
  history: readonly VerifiedSaleCapHistoryEntry[],
  fallback?: DerivedSaleCaps,
): DerivedSaleCaps {
  if (history.length === 0) {
    return fallback
      ? {
          ratesMilli: { ...fallback.ratesMilli },
          latestRegionGameDate: fallback.latestRegionGameDate,
        }
      : { ratesMilli: {}, latestRegionGameDate: 0 };
  }
  const ratesMilli: Record<string, number> = {};
  let latestRegionGameDate = 0;
  for (const entry of history) {
    if (entry.gameDate > latestRegionGameDate) latestRegionGameDate = entry.gameDate;
    for (const key of Object.keys(entry.tierSaleRates)) {
      const r = entry.tierSaleRates[key];
      if (!r) continue;
      const merged = Math.min(
        MAX_RATE_MILLI,
        Math.max(0, r.regionalMilli) + Math.max(0, r.nationalMilli) + Math.max(0, r.foreignMilli),
      );
      if (merged > (ratesMilli[key] ?? 0)) {
        ratesMilli[key] = merged;
      }
    }
  }
  return { ratesMilli, latestRegionGameDate };
}
