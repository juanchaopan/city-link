/** 把改动单元依次装进大小和条数都不超限的几包。 */

import type { SyncChanges } from '@city-link/protocol';
import {
  type ChangeEntry,
  type ChangeListKey,
  type ChangeUnit,
  listChangeUnits,
  readChangeList,
} from './sync-change-units';
import { createEmptySyncChanges } from './sync-changes';

/** 协议允许每包里每个数组带多少项。 */
const MAX_ITEMS: Readonly<Record<ChangeListKey, number>> = {
  buildingsRemove: 2_000,
  transitLinesRemove: 48,
  objectsRemove: 1_000,
  zonePatches: 2_048,
  roadsRemove: 2_000,
  roadsUpsert: 2_000,
  railsRemove: 2_000,
  railsUpsert: 2_000,
  objectsUpsert: 1_000,
  transitLinesUpsert: 48,
  constructionsUpsert: 500,
  buildingsUpsert: 2_000,
  cancelledIds: 500,
  clientCancelledBorderConstructionIds: 500,
};

const LIST_KEYS = Object.keys(MAX_ITEMS) as ChangeListKey[];

export const MAX_BUILDINGS_PER_PART = MAX_ITEMS.buildingsUpsert;

/** 清林费跟着这些改动收。 */
const FOREST_COST_KEYS: readonly ChangeListKey[] = [
  'roadsUpsert',
  'railsUpsert',
  'objectsUpsert',
  'transitLinesUpsert',
  'constructionsUpsert',
];

function isSurrogatePairAt(text: string, idx: number, code: number): boolean {
  if (code < 0xd800 || code > 0xdbff || idx + 1 >= text.length) return false;
  const next = text.charCodeAt(idx + 1);
  return next >= 0xdc00 && next <= 0xdfff;
}

/** 纯 TypeScript UTF-8 字节长度估算（无 Node Buffer / DOM 依赖，两端与微信一致）。 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (isSurrogatePairAt(text, i, code)) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 数组里一项占多少字节，连同后面的逗号。 */
export function estimateItemBytes(item: unknown): number {
  return utf8ByteLength(JSON.stringify(item)) + 1;
}

/** 数组字段里有没有内容。 */
export function hasChangeItems(changes: SyncChanges): boolean {
  return LIST_KEYS.some((key) => readChangeList(changes, key).length > 0);
}

/** 有没有数组超过协议允许的条数。 */
export function exceedsItemLimits(changes: SyncChanges): boolean {
  return LIST_KEYS.some((key) => readChangeList(changes, key).length > MAX_ITEMS[key]);
}

/** 正在装的一包，或者一个单元占的地方。 */
interface Load {
  bytes: number;
  readonly counts: Map<ChangeListKey, number>;
}

function measureEntries(entries: readonly ChangeEntry[]): Load {
  const load: Load = { bytes: 0, counts: new Map() };
  for (const { key, item } of entries) {
    load.bytes += estimateItemBytes(item);
    load.counts.set(key, (load.counts.get(key) ?? 0) + 1);
  }
  return load;
}

class ChunkPacker {
  readonly chunks: SyncChanges[] = [createEmptySyncChanges()];
  private current: Load = { bytes: 0, counts: new Map() };
  /** 一包里能给改动用的字节数。 */
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  /** 剩下的地方放得下就放；放不下时另起一包；单独一包也放不下的拆成小块放。 */
  add(unit: ChangeUnit): void {
    if (unit.entries.length === 0) return;
    const load = measureEntries(unit.entries);
    if (!this.fits(load, this.current)) {
      if (unit.pieces && !this.fits(load)) {
        for (const piece of unit.pieces) this.add(piece);
        return;
      }
      this.startNextChunk();
    }
    this.push(unit.entries, load);
  }

  private fits(load: Load, base?: Load): boolean {
    if ((base?.bytes ?? 0) + load.bytes > this.capacity) return false;
    return [...load.counts].every(
      ([key, count]) => (base?.counts.get(key) ?? 0) + count <= MAX_ITEMS[key],
    );
  }

  private startNextChunk(): void {
    if (this.current.counts.size === 0) return;
    this.chunks.push(createEmptySyncChanges());
    this.current = { bytes: 0, counts: new Map() };
  }

  private push(entries: readonly ChangeEntry[], load: Load): void {
    const chunk = this.chunks[this.chunks.length - 1];
    if (!chunk) return;
    chunk.transitLinesUpsert ??= [];
    chunk.transitLinesRemove ??= [];
    for (const { key, item } of entries) (readChangeList(chunk, key) as unknown[]).push(item);
    this.current.bytes += load.bytes;
    for (const [key, count] of load.counts) {
      this.current.counts.set(key, (this.current.counts.get(key) ?? 0) + count);
    }
  }
}

/** 没有线路改动的包不带线路字段。 */
function dropEmptyLineLists(changes: SyncChanges): SyncChanges {
  const { transitLinesUpsert = [], transitLinesRemove = [], ...rest } = changes;
  return {
    ...rest,
    ...(transitLinesUpsert.length > 0 ? { transitLinesUpsert } : {}),
    ...(transitLinesRemove.length > 0 ? { transitLinesRemove } : {}),
  };
}

/**
 * 把改动装成几包，按顺序发送；`capacity` 是每包能给改动用的字节数。
 *
 * 清林的格数记在第一个动工的包里：服务端按地形在这一包就会收清林费，多报的留给后面的包抵扣。
 */
export function packChanges(source: SyncChanges, capacity: number): SyncChanges[] {
  const packer = new ChunkPacker(capacity);
  for (const unit of listChangeUnits(source)) packer.add(unit);
  const chunks = packer.chunks.map(dropEmptyLineLists);
  const firstBuildIndex = chunks.findIndex((chunk) =>
    FOREST_COST_KEYS.some((key) => readChangeList(chunk, key).length > 0),
  );
  const forestIndex = firstBuildIndex >= 0 ? firstBuildIndex : chunks.length - 1;
  return chunks.map((chunk, i) =>
    i === forestIndex ? { ...chunk, clearedForestTiles: source.clearedForestTiles } : chunk,
  );
}
