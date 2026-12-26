/**
 * 经济进度、经验里程碑、破产本地计时与 24 游戏小时环形账本的二进制编解码（CTSV v6 段 18）。
 *
 * 严格纯整数读写并校验边界与尾随字节，读旧版 v1–v5 存档缺段时由调用方补默认值。
 */

import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';

/** 24 游戏小时环形账本最大保留条数。 */
export const MAX_HOURLY_LEDGER_ENTRIES = 24;

/** 累计经验里程碑数组固定长度（对应 1–10 级）。 */
export const XP_LEVEL_MILESTONE_COUNT = 10;

const MAX_UINT32 = 0xffff_ffff;

/** 单游戏小时收支明细账本条目（收入 5 项 + 支出 7 项 + 小时末资金）。 */
export interface HourlyLedgerEntry {
  readonly gameHour: number;
  readonly residentialTax: number;
  readonly commercialTax: number;
  readonly industrialTax: number;
  readonly agriculturalTax: number;
  readonly toll: number;
  readonly roads: number;
  readonly rail: number;
  readonly transit: number;
  readonly utilities: number;
  readonly publicServices: number;
  readonly wasteAndPark: number;
  readonly rewardBuildings: number;
  readonly endMoney: number;
}

/** CTSV v6 段 18（`SECTION_ECONOMY_PROGRESS`）完整内存结构。 */
export interface EconomyProgressSectionData {
  readonly xp: number;
  readonly xpTotal: number;
  /** 长度固定为 10，下标 `L - 1` 为首次达到 `L` 级门槛的时刻（0 表示尚未达标）。 */
  readonly xpLevelAt: number[];
  readonly bankruptSince: number | null;
  readonly bankruptDeadline: number | null;
  readonly bankruptOnlineLeftSec: number | null;
  readonly recentHourlyLedger: HourlyLedgerEntry[];
}

/** 构造全 0 的 10 级经验里程碑数组。 */
export function createEmptyXpLevelAt(): number[] {
  return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
}

/** 构造默认经济与进度段结构（用于新建城或读取 v1–v5 存档补缺）。 */
export function createDefaultEconomyProgress(xp = 0): EconomyProgressSectionData {
  const safeXp = Math.max(0, Math.trunc(xp));
  return {
    xp: safeXp,
    xpTotal: safeXp,
    xpLevelAt: createEmptyXpLevelAt(),
    bankruptSince: null,
    bankruptDeadline: null,
    bankruptOnlineLeftSec: null,
    recentHourlyLedger: [],
  };
}

function assertNonNegSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer: ${String(value)}`);
  }
  return value;
}

function assertU32(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new Error(`${label} out of uint32 range: ${String(value)}`);
  }
  return value;
}

function writeNullableInt64(writer: ByteWriter, value: number | null, label: string): void {
  writer.writeBool(value !== null);
  if (value !== null) {
    writer.writeSafeInt64(assertNonNegSafeInt(value, label));
  }
}

function readNullableInt64(reader: ByteReader, label: string): number | null {
  if (!reader.readBool()) return null;
  return assertNonNegSafeInt(reader.readSafeInt64(), label);
}

function validateBankruptcyWindow(since: number | null, deadline: number | null): void {
  if (since !== null && deadline !== null && deadline < since) {
    throw new Error('bankruptDeadline cannot precede bankruptSince');
  }
}

function writeLedgerEntry(writer: ByteWriter, entry: HourlyLedgerEntry): void {
  writer.writeU32(assertU32(entry.gameHour, 'ledger.gameHour'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.residentialTax, 'ledger.residentialTax'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.commercialTax, 'ledger.commercialTax'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.industrialTax, 'ledger.industrialTax'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.agriculturalTax, 'ledger.agriculturalTax'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.toll, 'ledger.toll'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.roads, 'ledger.roads'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.rail, 'ledger.rail'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.transit, 'ledger.transit'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.utilities, 'ledger.utilities'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.publicServices, 'ledger.publicServices'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.wasteAndPark, 'ledger.wasteAndPark'));
  writer.writeSafeInt64(assertNonNegSafeInt(entry.rewardBuildings, 'ledger.rewardBuildings'));
  if (!Number.isSafeInteger(entry.endMoney)) {
    throw new Error(`ledger.endMoney must be a safe integer: ${String(entry.endMoney)}`);
  }
  writer.writeSafeInt64(entry.endMoney);
}

function readLedgerEntry(reader: ByteReader): HourlyLedgerEntry {
  return {
    gameHour: reader.readU32(),
    residentialTax: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.residentialTax'),
    commercialTax: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.commercialTax'),
    industrialTax: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.industrialTax'),
    agriculturalTax: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.agriculturalTax'),
    toll: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.toll'),
    roads: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.roads'),
    rail: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.rail'),
    transit: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.transit'),
    utilities: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.utilities'),
    publicServices: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.publicServices'),
    wasteAndPark: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.wasteAndPark'),
    rewardBuildings: assertNonNegSafeInt(reader.readSafeInt64(), 'ledger.rewardBuildings'),
    endMoney: reader.readSafeInt64(),
  };
}

/** 编码 CTSV v6 段 18（经验进度、里程碑、破产本地状态与最近 24 小时账本）。 */
export function encodeEconomyProgressSection(data: EconomyProgressSectionData): Uint8Array {
  if (data.xpLevelAt.length !== XP_LEVEL_MILESTONE_COUNT) {
    throw new Error(`xpLevelAt must have length 10, got ${String(data.xpLevelAt.length)}`);
  }
  assertBoundedCount(
    data.recentHourlyLedger.length,
    MAX_HOURLY_LEDGER_ENTRIES,
    'recentHourlyLedger',
  );
  validateBankruptcyWindow(data.bankruptSince, data.bankruptDeadline);

  const writer = new ByteWriter(128 + data.recentHourlyLedger.length * 108);
  writer.writeSafeInt64(assertNonNegSafeInt(data.xp, 'economyProgress.xp'));
  writer.writeSafeInt64(assertNonNegSafeInt(data.xpTotal, 'economyProgress.xpTotal'));
  for (let i = 0; i < XP_LEVEL_MILESTONE_COUNT; i++) {
    writer.writeSafeInt64(assertNonNegSafeInt(data.xpLevelAt[i] ?? 0, `xpLevelAt[${String(i)}]`));
  }
  writeNullableInt64(writer, data.bankruptSince, 'bankruptSince');
  writeNullableInt64(writer, data.bankruptDeadline, 'bankruptDeadline');
  writer.writeBool(data.bankruptOnlineLeftSec !== null);
  if (data.bankruptOnlineLeftSec !== null) {
    writer.writeU32(assertU32(data.bankruptOnlineLeftSec, 'bankruptOnlineLeftSec'));
  }
  writer.writeU8(data.recentHourlyLedger.length);
  for (const entry of data.recentHourlyLedger) {
    writeLedgerEntry(writer, entry);
  }
  return writer.toUint8Array();
}

/** 解码 CTSV v6 段 18 并校验数组上限、时间顺序与无尾随字节。 */
export function decodeEconomyProgressSection(bytes: Uint8Array): EconomyProgressSectionData {
  const reader = new ByteReader(bytes);
  const xp = assertNonNegSafeInt(reader.readSafeInt64(), 'economyProgress.xp');
  const xpTotal = assertNonNegSafeInt(reader.readSafeInt64(), 'economyProgress.xpTotal');
  const xpLevelAt: number[] = [];
  for (let i = 0; i < XP_LEVEL_MILESTONE_COUNT; i++) {
    xpLevelAt.push(assertNonNegSafeInt(reader.readSafeInt64(), `xpLevelAt[${String(i)}]`));
  }
  const bankruptSince = readNullableInt64(reader, 'bankruptSince');
  const bankruptDeadline = readNullableInt64(reader, 'bankruptDeadline');
  validateBankruptcyWindow(bankruptSince, bankruptDeadline);
  const bankruptOnlineLeftSec = reader.readBool() ? reader.readU32() : null;
  const ledgerCount = assertBoundedCount(
    reader.readU8(),
    MAX_HOURLY_LEDGER_ENTRIES,
    'recentHourlyLedger',
  );
  const recentHourlyLedger: HourlyLedgerEntry[] = [];
  for (let i = 0; i < ledgerCount; i++) {
    recentHourlyLedger.push(readLedgerEntry(reader));
  }
  if (reader.remaining() !== 0) {
    throw new Error(
      `Trailing bytes in economyProgress section: ${String(reader.remaining())} unread`,
    );
  }
  return {
    xp,
    xpTotal,
    xpLevelAt,
    bankruptSince,
    bankruptDeadline,
    bankruptOnlineLeftSec,
    recentHourlyLedger,
  };
}
