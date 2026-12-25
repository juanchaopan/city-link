import type {
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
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
export type ExpiringObjectKind = 'road' | 'facility' | 'building' | 'rail' | 'transit_line';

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
  readonly transitLinesUpsert: SyncTransitLine[];
  readonly transitLinesRemove: number[];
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
  'transitLinesUpsert',
  'transitLinesRemove',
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
    transitLinesUpsert: [],
    transitLinesRemove: [],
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

/** 登记一条线路的最新样子；同一帧里又有变化时用后一次的。 */
function pushTransitLineUpsert(buf: TickSyncBuffers, line: SyncTransitLine): void {
  const copy = { ...line, stops: [...line.stops], path: [...line.path] };
  const known = buf.transitLinesUpsert.findIndex(({ id }) => id === line.id);
  if (known >= 0) buf.transitLinesUpsert[known] = copy;
  else buf.transitLinesUpsert.push(copy);
}

function recordTrackCompletion(
  state: CitySimState,
  objectId: number,
  buf: TickSyncBuffers,
): boolean {
  const road = getRoadSegment(state, objectId);
  if (road) {
    buf.roadsUpsert.push({
      id: road.id,
      grade: road.grade,
      elevated: road.elevated,
      tiles: [...road.tiles],
      length: road.length,
    });
    return true;
  }
  const rail = state.rails.get(objectId);
  if (rail) buf.railsUpsert.push({ ...rail, tiles: [...rail.tiles] });
  return rail !== undefined;
}

/** 登记一个完工的对象。 */
export function recordCompletion(
  state: CitySimState,
  objectId: number,
  buf: TickSyncBuffers,
  config: BalanceConfig,
): void {
  if (recordTrackCompletion(state, objectId, buf)) return;
  const line = state.transitLines.get(objectId);
  if (line) {
    pushTransitLineUpsert(buf, line);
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
  if (kind === 'building') {
    pushUniqueBuildingRemove(buf, objectId);
    return false;
  }
  const removals = {
    road: buf.roadsRemove,
    rail: buf.railsRemove,
    facility: buf.objectsRemove,
    transit_line: buf.transitLinesRemove,
  };
  removals[kind].push(objectId);
  return kind === 'road';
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

/** 登记线路完工、改道、暂停或恢复，以及随之开通和拆掉的地铁站。 */
export function recordTransitLinesChanged(
  state: CitySimState,
  ev: Extract<SimSchedulerEvent, { type: 'transit_lines_changed' }>,
  buf: TickSyncBuffers,
): void {
  for (const id of ev.lineIds) {
    const line = state.transitLines.get(id);
    if (line) pushTransitLineUpsert(buf, line);
  }
  for (const id of ev.activatedStationIds) {
    const station = state.facilities.get(id);
    if (station) buf.objectsUpsert.push({ ...station });
  }
  buf.objectsRemove.push(...ev.removedStationIds);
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
