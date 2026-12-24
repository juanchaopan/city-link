/** 在建的路和铁轨逐格付了多少钱（工程的账）的二进制编解码，CTVF 可选段 15。 */

import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';

/** 全城工程的账一共最多记多少格。 */
export const MAX_WORK_LEDGER_TILES = 262_144;

const MAX_WORK_LEDGERS = 16_384;
const MAX_LEVEL_CODE = 4;
const MAX_U32 = 0xffff_ffff;

/** 付的钱相同的一组格子。 */
export interface VerifiedWorkCharge {
  /** 每格付的钱。 */
  readonly amount: number;
  /** 每格靠同一批移除的旧线抵掉的造价。 */
  readonly restorable: number;
  /** 付钱时这些格子同一层已经有别的线。 */
  readonly wasHeld: boolean;
  readonly tiles: readonly number[];
}

/** 一个工程的账；已付金额里不属于这些格子的部分是清林费。 */
export interface VerifiedWorkLedger {
  readonly constructionId: number;
  /** 付钱时的道路等级编码，见 `encodeRoadLevelCode`；铁轨为 0。 */
  readonly level: number;
  /** 上报长度比格数多出来的部分付的钱。 */
  readonly extraCost: number;
  readonly charges: readonly VerifiedWorkCharge[];
}

function assertIntInRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} out of range [${String(min)}, ${String(max)}]: ${String(value)}`);
  }
  return value;
}

/** 边读写边检查编号递增和总格数。 */
class LedgerSetGuard {
  private previousId = 0;
  private tileCount = 0;

  checkId(id: number): number {
    if (id <= this.previousId) {
      throw new Error(`workLedgers are not in strictly ascending id order at ${String(id)}`);
    }
    this.previousId = id;
    return id;
  }

  checkTileCount(count: number): number {
    this.tileCount += assertIntInRange(count, 1, MAX_WORK_LEDGER_TILES, 'workLedger.tiles');
    assertBoundedCount(this.tileCount, MAX_WORK_LEDGER_TILES, 'workLedgers.totalTiles');
    return count;
  }
}

function writeCharge(writer: ByteWriter, charge: VerifiedWorkCharge, guard: LedgerSetGuard): void {
  writer.writeU32(assertIntInRange(charge.amount, 0, MAX_U32, 'workLedger.amount'));
  writer.writeU32(assertIntInRange(charge.restorable, 0, MAX_U32, 'workLedger.restorable'));
  writer.writeBool(charge.wasHeld);
  writer.writeU32(guard.checkTileCount(charge.tiles.length));
  for (const tile of charge.tiles) writer.writeU16(tile);
}

function readCharge(reader: ByteReader, guard: LedgerSetGuard): VerifiedWorkCharge {
  const amount = reader.readU32();
  const restorable = reader.readU32();
  const wasHeld = reader.readBool();
  const tileCount = guard.checkTileCount(reader.readU32());
  const tiles = Array.from({ length: tileCount }, () => reader.readU16());
  return { amount, restorable, wasHeld, tiles };
}

/** 编码全部工程的账；须按工程编号升序。 */
export function encodeWorkLedgers(ledgers: readonly VerifiedWorkLedger[]): Uint8Array {
  assertBoundedCount(ledgers.length, MAX_WORK_LEDGERS, 'workLedgers');
  const guard = new LedgerSetGuard();
  const writer = new ByteWriter(256);
  writer.writeU16(ledgers.length);
  for (const { constructionId, level, extraCost, charges } of ledgers) {
    writer.writeU32(guard.checkId(constructionId));
    writer.writeU8(assertIntInRange(level, 0, MAX_LEVEL_CODE, 'workLedger.level'));
    writer.writeSafeInt64(
      assertIntInRange(extraCost, 0, Number.MAX_SAFE_INTEGER, 'workLedger.extraCost'),
    );
    writer.writeU32(charges.length);
    for (const charge of charges) writeCharge(writer, charge, guard);
  }
  return writer.toUint8Array();
}

/** 解码全部工程的账。 */
export function decodeWorkLedgers(bytes: Uint8Array): VerifiedWorkLedger[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU16(), MAX_WORK_LEDGERS, 'workLedgers');
  const guard = new LedgerSetGuard();
  const ledgers: VerifiedWorkLedger[] = [];
  for (let i = 0; i < count; i++) {
    const constructionId = guard.checkId(reader.readU32());
    const level = assertIntInRange(reader.readU8(), 0, MAX_LEVEL_CODE, 'workLedger.level');
    const extraCost = assertIntInRange(
      reader.readSafeInt64(),
      0,
      Number.MAX_SAFE_INTEGER,
      'workLedger.extraCost',
    );
    const chargeCount = assertBoundedCount(
      reader.readU32(),
      MAX_WORK_LEDGER_TILES,
      'workLedger.charges',
    );
    const charges = Array.from({ length: chargeCount }, () => readCharge(reader, guard));
    ledgers.push({ constructionId, level, extraCost, charges });
  }
  if (reader.remaining() !== 0) {
    throw new Error(`Trailing bytes in workLedgers section: ${String(reader.remaining())} unread`);
  }
  return ledgers;
}
