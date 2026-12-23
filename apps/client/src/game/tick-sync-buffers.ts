import type {
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  ZonePatch,
} from '@city-link/protocol';
import {
  type BalanceConfig,
  type CitySimState,
  getRoadSegment,
  type SimSchedulerEvent,
} from '@city-link/sim';
import {
  buildEmployerWorkersByEduMap,
  hasActiveVocationalCollege,
  projectEmployedJobsByStars,
} from './city-sim-helpers';

/** 拆除或清退到期的对象种类。 */
export type ExpiringObjectKind = 'road' | 'facility' | 'building' | 'rail';

/** 四档学历或星级各一个数。 */
export type FourTierCounts = [number, number, number, number];

/** 一帧里要上报的增量，以及投影楼宇岗位时整帧共用的缓存。 */
export interface TickSyncBuffers {
  readonly zonePatches: ZonePatch[];
  readonly roadsUpsert: SyncRoadSegment[];
  readonly roadsRemove: number[];
  readonly railsUpsert: SyncRailSegment[];
  readonly railsRemove: number[];
  readonly objectsUpsert: SyncFacilityObject[];
  readonly objectsRemove: number[];
  readonly buildingsUpsert: SyncBuilding[];
  readonly buildingsRemove: number[];
  readonly buildingsUpsertIds: Set<number>;
  readonly buildingsRemoveIds: Set<number>;
  workersByEdu: Map<number, FourTierCounts> | null;
  hasVocational: boolean | null;
}

const TICK_SYNC_ARRAY_KEYS = [
  'zonePatches',
  'roadsUpsert',
  'roadsRemove',
  'railsUpsert',
  'railsRemove',
  'objectsUpsert',
  'objectsRemove',
  'buildingsUpsert',
  'buildingsRemove',
] as const;

/** 创建一帧用的空缓冲。 */
export function createTickSyncBuffers(): TickSyncBuffers {
  return {
    zonePatches: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    buildingsUpsertIds: new Set<number>(),
    buildingsRemoveIds: new Set<number>(),
    workersByEdu: null,
    hasVocational: null,
  };
}

/** 按星级投影一栋楼的在岗人数，雇主名单和职业学院状态整帧只算一次。 */
export function projectBufferedEmployedJobs(
  state: CitySimState,
  buf: TickSyncBuffers,
  b: SyncBuilding,
  config: BalanceConfig,
): FourTierCounts {
  buf.workersByEdu ??= buildEmployerWorkersByEduMap(state);
  buf.hasVocational ??= hasActiveVocationalCollege(state, config);
  return projectEmployedJobsByStars(b, buf.workersByEdu, buf.hasVocational);
}

/** 登记一栋要上报的楼，同一帧里只登记一次；返回它的在岗人数。 */
export function pushUniqueBuildingUpsert(
  state: CitySimState,
  buf: TickSyncBuffers,
  b: SyncBuilding,
  config: BalanceConfig,
  employedJobs?: Readonly<FourTierCounts>,
): FourTierCounts {
  const jobs: FourTierCounts = employedJobs
    ? [...employedJobs]
    : projectBufferedEmployedJobs(state, buf, b, config);
  if (buf.buildingsUpsertIds.has(b.id)) return jobs;
  buf.buildingsUpsertIds.add(b.id);
  buf.buildingsUpsert.push({
    ...b,
    residentsByEdu: [...b.residentsByEdu],
    jobsByStars: jobs,
  });
  return jobs;
}

/** 登记一栋消失的楼，同一帧里只登记一次。 */
export function pushUniqueBuildingRemove(buf: TickSyncBuffers, id: number): void {
  if (buf.buildingsRemoveIds.has(id)) return;
  buf.buildingsRemoveIds.add(id);
  buf.buildingsRemove.push(id);
}

/** 登记一个完工的对象。 */
export function recordCompletion(
  state: CitySimState,
  objectId: number,
  buf: TickSyncBuffers,
  config: BalanceConfig,
): void {
  const road = getRoadSegment(state, objectId);
  if (road) {
    buf.roadsUpsert.push({
      id: road.id,
      grade: road.grade,
      elevated: road.elevated,
      tiles: [...road.tiles],
      length: road.length,
    });
    return;
  }
  const fac = state.facilities.get(objectId);
  if (fac) {
    buf.objectsUpsert.push({ ...fac });
    return;
  }
  const bld = state.buildings.get(objectId);
  if (bld) pushUniqueBuildingUpsert(state, buf, bld, config);
}

/** 登记一个拆完的对象；拆的是路时返回 true，调用方据此找出失去道路的楼。 */
export function recordDemolitionRemoval(
  kind: ExpiringObjectKind,
  objectId: number,
  buf: TickSyncBuffers,
): boolean {
  if (kind === 'road') {
    buf.roadsRemove.push(objectId);
    return true;
  }
  if (kind === 'facility') buf.objectsRemove.push(objectId);
  else if (kind === 'building') pushUniqueBuildingRemove(buf, objectId);
  else buf.railsRemove.push(objectId);
  return false;
}

/**
 * 登记路和铁轨的整理结果。消失的段和替换它们的段必须在同一批里上报，
 * 服务端才能用消失的格子抵扣，不把合成的一条当成新建。
 */
export function recordLinesTidied(
  ev: Extract<SimSchedulerEvent, { type: 'lines_tidied' }>,
  buf: TickSyncBuffers,
): void {
  buf.roadsRemove.push(...ev.roadsRemove);
  buf.railsRemove.push(...ev.railsRemove);
  for (const road of ev.roadsUpsert) buf.roadsUpsert.push({ ...road, tiles: [...road.tiles] });
  for (const rail of ev.railsUpsert) buf.railsUpsert.push({ ...rail, tiles: [...rail.tiles] });
}

/** 注意：长楼清除已预付森林格绝不写入 `clearedForestTiles`，由服务端按划区清林抵扣核对。 */
export function finalizeTickSyncChanges(buf: TickSyncBuffers): Partial<SyncChanges> | null {
  const out: Partial<Record<(typeof TICK_SYNC_ARRAY_KEYS)[number], unknown>> = {};
  let hasAny = false;
  for (const key of TICK_SYNC_ARRAY_KEYS) {
    if (buf[key].length > 0) {
      out[key] = buf[key];
      hasAny = true;
    }
  }
  return hasAny ? (out as Partial<SyncChanges>) : null;
}
