import type { SyncChanges } from '@city-link/protocol';

/** 增量里登记对象新增、改动和移除的一对数组。 */
export interface EntityArrayKeys {
  readonly upsert:
    'roadsUpsert' | 'railsUpsert' | 'objectsUpsert' | 'buildingsUpsert' | 'transitLinesUpsert';
  readonly remove:
    'roadsRemove' | 'railsRemove' | 'objectsRemove' | 'buildingsRemove' | 'transitLinesRemove';
}

/** 全部按编号同步的对象种类。 */
export const ENTITY_ARRAY_KEYS: readonly EntityArrayKeys[] = [
  { upsert: 'roadsUpsert', remove: 'roadsRemove' },
  { upsert: 'railsUpsert', remove: 'railsRemove' },
  { upsert: 'objectsUpsert', remove: 'objectsRemove' },
  { upsert: 'buildingsUpsert', remove: 'buildingsRemove' },
  { upsert: 'transitLinesUpsert', remove: 'transitLinesRemove' },
];

/** 增量顶层的数组字段。 */
export type ChangeArrayKey =
  EntityArrayKeys['upsert'] | EntityArrayKeys['remove'] | 'zonePatches' | 'constructionsUpsert';

/** 构造空的增量变更对象；线路两个字段可省略，没有线路变化时不写。 */
export function createEmptySyncChanges(): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
  };
}

/** 某个数组字段有多少项；省略的字段算 0 项。 */
export function countChangeItems(changes: SyncChanges, key: ChangeArrayKey): number {
  return changes[key]?.length ?? 0;
}

/** 某类对象里新增或改动的编号。 */
export function listUpsertedIds(changes: SyncChanges, { upsert }: EntityArrayKeys): number[] {
  return (changes[upsert] ?? []).map(({ id }: { readonly id: number }) => id);
}

/** 某类对象里移除的编号。 */
export function listRemovedIds(
  changes: SyncChanges,
  { remove }: EntityArrayKeys,
): readonly number[] {
  return changes[remove] ?? [];
}

/** 去掉指定编号的新增和改动，其余字段原样保留。 */
export function omitUpserts(
  changes: SyncChanges,
  kinds: readonly EntityArrayKeys[],
  omittedIds: ReadonlySet<number>,
): SyncChanges {
  const next: SyncChanges = { ...changes };
  for (const { upsert } of kinds) {
    const items = changes[upsert];
    if (!items) continue;
    const kept = (items as readonly { readonly id: number }[]).filter(
      ({ id }) => !omittedIds.has(id),
    );
    Object.assign(next, { [upsert]: kept });
  }
  return next;
}
