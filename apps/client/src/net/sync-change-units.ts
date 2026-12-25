/**
 * 把一次同步的改动分成一个个不能拆散的单元。
 *
 * 服务端逐包核对，两包之间不记得上一包删过什么、收过什么钱，所以相互抵扣或记账的改动要一起到达。
 */

import type { SyncChanges, SyncConstruction, SyncFacilityObject } from '@city-link/protocol';
import type { ChangeArrayKey } from './sync-changes';

type CancelArrayKey = keyof SyncChanges['constructionsCancel'];

/** 改动里全部数组字段，包括取消清单里的两个。 */
export type ChangeListKey = ChangeArrayKey | CancelArrayKey;

const CANCEL_KEYS: readonly CancelArrayKey[] = [
  'cancelledIds',
  'clientCancelledBorderConstructionIds',
];

/** 地图一行多少格，用来把设施的锚点换成格子编号。 */
const MAP_ROW_TILES = 256;

/** 某个数组字段里的一项。 */
export interface ChangeEntry {
  readonly key: ChangeListKey;
  readonly item: unknown;
}

/** 要放在同一包里的一组改动。 */
export interface ChangeUnit {
  readonly entries: readonly ChangeEntry[];
  /** 整组一包也放不下时，按这个顺序一块一块放。 */
  readonly pieces?: readonly ChangeUnit[];
}

/** 读出一个数组字段；省略的字段当作空的。 */
export function readChangeList(changes: SyncChanges, key: ChangeListKey): readonly unknown[] {
  if (key === 'cancelledIds' || key === 'clientCancelledBorderConstructionIds') {
    return changes.constructionsCancel[key];
  }
  return changes[key] ?? [];
}

function toEntries(key: ChangeListKey, items: readonly unknown[]): ChangeEntry[] {
  return items.map((item) => ({ key, item }));
}

function toSingles(entries: readonly ChangeEntry[]): ChangeUnit[] {
  return entries.map((entry) => ({ entries: [entry] }));
}

function combine(pieces: readonly ChangeUnit[]): ChangeUnit {
  return { entries: pieces.flatMap(({ entries }) => entries), pieces };
}

type WorksByTarget = ReadonlyMap<number, readonly SyncConstruction[]>;

function groupWorksByTarget(works: readonly SyncConstruction[]): WorksByTarget {
  const byTarget = new Map<number, SyncConstruction[]>();
  for (const work of works) {
    const list = byTarget.get(work.objectId);
    if (list) list.push(work);
    else byTarget.set(work.objectId, [work]);
  }
  return byTarget;
}

/** 一个对象连同它的工程：服务端只用同一包里收的造价给工程记账。 */
function withWorks(
  key: ChangeListKey,
  item: { readonly id: number },
  works: WorksByTarget,
): ChangeUnit {
  const own = works.get(item.id) ?? [];
  return { entries: [{ key, item }, ...toEntries('constructionsUpsert', own)] };
}

/**
 * 道路或铁轨的一次整理：消失的段和替换它们的段放在一起，消失的格子才能抵扣造价。
 *
 * 一包放不下时先发全部留下的段，再发移除。留下的段里编号大的在前：
 * 切开时先登记新编号的那一截，再缩短原来的，格子一直有主，不会当成新铺的收钱。
 */
function createPathUnit(
  changes: SyncChanges,
  kind: 'roads' | 'rails',
  works: WorksByTarget,
): ChangeUnit {
  const segments: readonly { readonly id: number }[] = changes[`${kind}Upsert`];
  const newestFirst = [...segments].sort((a, b) => b.id - a.id);
  return combine([
    ...newestFirst.map((segment) => withWorks(`${kind}Upsert`, segment, works)),
    ...toSingles(toEntries(`${kind}Remove`, changes[`${kind}Remove`])),
  ]);
}

/** 工程的对象不在这次改动里：划区、清林，或者拆除早就登记过的东西。 */
function listStandaloneWorks(changes: SyncChanges): SyncConstruction[] {
  const upserted = new Set(
    [
      ...changes.roadsUpsert,
      ...changes.railsUpsert,
      ...changes.objectsUpsert,
      ...(changes.transitLinesUpsert ?? []),
    ].map(({ id }) => id),
  );
  return changes.constructionsUpsert.filter(({ objectId }) => !upserted.has(objectId));
}

/**
 * 取消、移除、划区和路网整理放在第一包：取消设施要看到它被移除，
 * 撤销划区要看到分区恢复原样，缺了就不退款。
 */
function createHeadUnit(changes: SyncChanges, works: WorksByTarget): ChangeUnit {
  const cancels = CANCEL_KEYS.flatMap((key) => toEntries(key, readChangeList(changes, key)));
  return combine([
    ...toSingles([
      ...cancels,
      ...toEntries('transitLinesRemove', changes.transitLinesRemove ?? []),
      ...toEntries('objectsRemove', changes.objectsRemove),
      ...toEntries('zonePatches', changes.zonePatches),
      ...toEntries('constructionsUpsert', listStandaloneWorks(changes)),
    ]),
    createPathUnit(changes, 'roads', works),
    createPathUnit(changes, 'rails', works),
  ]);
}

/** 线路工程出钱建的地铁站：编号紧挨在工程编号前面的一串。 */
export function listFundedStationIds(
  work: SyncConstruction,
  metroStationIds: ReadonlySet<number>,
): number[] {
  const ids: number[] = [];
  for (let id = work.id - 1; metroStationIds.has(id); id -= 1) ids.push(id);
  return ids;
}

/** 这次改动里的地铁站编号。 */
export function collectMetroStationIds(objects: readonly SyncFacilityObject[]): Set<number> {
  return new Set(objects.filter(({ kind }) => kind === 'metro_station').map(({ id }) => id));
}

/** 靠共用的站连在一起的几条线。 */
interface LineCluster {
  readonly units: readonly ChangeUnit[];
  readonly stationIds: ReadonlySet<number>;
}

/** 按共用的站把线路归成一堆一堆；每堆的线、站和工程放在同一包。 */
function clusterLines(changes: SyncChanges, works: WorksByTarget): LineCluster[] {
  const metroStationIds = collectMetroStationIds(changes.objectsUpsert);
  const stationIdByTile = new Map(
    changes.objectsUpsert
      .filter(({ id }) => metroStationIds.has(id))
      .map(({ id, anchorX, anchorY }) => [anchorY * MAP_ROW_TILES + anchorX, id]),
  );
  let clusters: LineCluster[] = [];
  for (const line of changes.transitLinesUpsert ?? []) {
    const stationIds = new Set([
      ...line.stops.flatMap((tile) => stationIdByTile.get(tile) ?? []),
      ...(works.get(line.id) ?? []).flatMap((work) => listFundedStationIds(work, metroStationIds)),
    ]);
    const isLinked = (cluster: LineCluster): boolean =>
      [...cluster.stationIds].some((id) => stationIds.has(id));
    const linked = clusters.filter(isLinked);
    clusters = [
      ...clusters.filter((cluster) => !linked.includes(cluster)),
      {
        units: [
          ...linked.flatMap(({ units }) => units),
          withWorks('transitLinesUpsert', line, works),
        ],
        stationIds: new Set([
          ...linked.flatMap((cluster) => [...cluster.stationIds]),
          ...stationIds,
        ]),
      },
    ];
  }
  return clusters;
}

/** 按发送顺序列出全部单元；路和站在线路前面，楼在最后，到达时它们依靠的东西都已经在了。 */
export function listChangeUnits(changes: SyncChanges): ChangeUnit[] {
  const works = groupWorksByTarget(changes.constructionsUpsert);
  const clusters = clusterLines(changes, works);
  const clusteredIds = new Set(clusters.flatMap(({ stationIds }) => [...stationIds]));
  const toObjectUnit = (object: SyncFacilityObject): ChangeUnit =>
    withWorks('objectsUpsert', object, works);
  return [
    createHeadUnit(changes, works),
    ...toSingles(toEntries('buildingsRemove', changes.buildingsRemove)),
    ...changes.objectsUpsert.filter(({ id }) => !clusteredIds.has(id)).map(toObjectUnit),
    ...clusters.map(({ units, stationIds }) =>
      combine([
        ...changes.objectsUpsert.filter(({ id }) => stationIds.has(id)).map(toObjectUnit),
        ...units,
      ]),
    ),
    ...toSingles(toEntries('buildingsUpsert', changes.buildingsUpsert)),
  ];
}
