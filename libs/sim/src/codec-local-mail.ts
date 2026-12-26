/**
 * 仅存手机的本城通知信二进制编解码（CTSV v6 段 19）。
 *
 * 覆盖三类本城通知信：工期超 10 分钟完工、资金为负、进入破产保护；上限 64 条。
 */

import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';

/** 仅存手机的本城通知信最大保留条数。 */
export const MAX_LOCAL_MAILS = 64;

const MAX_LOCAL_MAIL_ID_LEN = 128;
const MAX_LOCAL_MAIL_TITLE_LEN = 256;
const MAP_GRID_SIZE = 256;

/** 本城本地通知信类型。 */
export type LocalMailKind = 'build_complete' | 'money_negative' | 'bankruptcy_protection';

const LOCAL_MAIL_KINDS: readonly LocalMailKind[] = [
  'build_complete',
  'money_negative',
  'bankruptcy_protection',
];

/** 单封本城本地通知信。 */
export interface LocalMailItem {
  readonly id: string;
  readonly kind: LocalMailKind;
  readonly title: string;
  readonly targetX?: number;
  readonly targetY?: number;
  readonly createdAt: number;
  readAt: number | null;
  readonly expiresAt: number;
}

function encodeLocalMailKind(kind: LocalMailKind): number {
  const idx = LOCAL_MAIL_KINDS.indexOf(kind);
  if (idx < 0) throw new Error(`Unknown LocalMailKind: ${kind}`);
  return idx;
}

function decodeLocalMailKind(code: number): LocalMailKind {
  const kind = LOCAL_MAIL_KINDS[code];
  if (kind === undefined) throw new Error(`Invalid LocalMailKind code: ${String(code)}`);
  return kind;
}

function assertNonNegInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer: ${String(value)}`);
  }
  return value;
}

function assertText(value: string, maxLen: number, label: string): void {
  if (value.length < 1 || value.length > maxLen) {
    throw new Error(`${label} length must be within 1..${String(maxLen)}`);
  }
}

function assertCoord(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value >= MAP_GRID_SIZE) {
    throw new Error(`${label} out of 0..255 bounds: ${String(value)}`);
  }
  return value;
}

function validateTargetCoords(item: LocalMailItem): boolean {
  const hasX = item.targetX !== undefined;
  const hasY = item.targetY !== undefined;
  if (hasX !== hasY) {
    throw new Error(`localMail "${item.id}" must provide both targetX and targetY or neither`);
  }
  if (hasX && hasY) {
    assertCoord(item.targetX, 'localMail.targetX');
    assertCoord(item.targetY, 'localMail.targetY');
    return true;
  }
  return false;
}

function writeLocalMailItem(writer: ByteWriter, item: LocalMailItem): void {
  assertText(item.id, MAX_LOCAL_MAIL_ID_LEN, 'localMail.id');
  assertText(item.title, MAX_LOCAL_MAIL_TITLE_LEN, 'localMail.title');
  const createdAt = assertNonNegInt(item.createdAt, 'localMail.createdAt');
  const expiresAt = assertNonNegInt(item.expiresAt, 'localMail.expiresAt');
  if (expiresAt < createdAt) {
    throw new Error(`localMail "${item.id}" expiresAt precedes createdAt`);
  }
  const hasTarget = validateTargetCoords(item);
  writer.writeString(item.id);
  writer.writeU8(encodeLocalMailKind(item.kind));
  writer.writeString(item.title);
  writer.writeBool(hasTarget);
  if (hasTarget) {
    writer.writeU8(item.targetX ?? 0);
    writer.writeU8(item.targetY ?? 0);
  }
  writer.writeSafeInt64(createdAt);
  writer.writeBool(item.readAt !== null);
  if (item.readAt !== null) {
    writer.writeSafeInt64(assertNonNegInt(item.readAt, 'localMail.readAt'));
  }
  writer.writeSafeInt64(expiresAt);
}

function readLocalMailItem(reader: ByteReader): LocalMailItem {
  const id = reader.readString();
  assertText(id, MAX_LOCAL_MAIL_ID_LEN, 'localMail.id');
  const kind = decodeLocalMailKind(reader.readU8());
  const title = reader.readString();
  assertText(title, MAX_LOCAL_MAIL_TITLE_LEN, 'localMail.title');
  const hasTarget = reader.readBool();
  const targetX = hasTarget ? reader.readU8() : undefined;
  const targetY = hasTarget ? reader.readU8() : undefined;
  const createdAt = assertNonNegInt(reader.readSafeInt64(), 'localMail.createdAt');
  const readAt = reader.readBool()
    ? assertNonNegInt(reader.readSafeInt64(), 'localMail.readAt')
    : null;
  const expiresAt = assertNonNegInt(reader.readSafeInt64(), 'localMail.expiresAt');
  if (expiresAt < createdAt) {
    throw new Error(`localMail "${id}" expiresAt precedes createdAt`);
  }
  return {
    id,
    kind,
    title,
    ...(hasTarget ? { targetX, targetY } : {}),
    createdAt,
    readAt,
    expiresAt,
  };
}

/** 编码 CTSV v6 段 19（本城本地通知信，最多 64 条）。 */
export function encodeLocalMailSection(items: readonly LocalMailItem[]): Uint8Array {
  assertBoundedCount(items.length, MAX_LOCAL_MAILS, 'localMails');
  const writer = new ByteWriter(8 + items.length * 64);
  writer.writeU8(items.length);
  for (const item of items) {
    writeLocalMailItem(writer, item);
  }
  return writer.toUint8Array();
}

/** 解码 CTSV v6 段 19 并校验条数、字段边界与无尾随字节。 */
export function decodeLocalMailSection(bytes: Uint8Array): LocalMailItem[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU8(), MAX_LOCAL_MAILS, 'localMails');
  const items: LocalMailItem[] = [];
  for (let i = 0; i < count; i++) {
    items.push(readLocalMailItem(reader));
  }
  if (reader.remaining() !== 0) {
    throw new Error(`Trailing bytes in localMail section: ${String(reader.remaining())} unread`);
  }
  return items;
}
