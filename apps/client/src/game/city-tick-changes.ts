/** 把一帧里的模拟事件变成要重画的格子、闪光、提示和要上报的增量。 */

import type { SyncBuilding } from '@city-link/protocol';
import {
  type BalanceConfig,
  buildDeltaZonePatches,
  type CitySimState,
  ensureEnvDynamicFresh,
  ensureServiceCoverageFresh,
  ensureUtilitiesFresh,
  estimateFacilityDemolishImpact,
  type FacilityDemolishImpact,
  getNonActiveBuildingsCache,
  getRoadSegment,
  isMetroStationFacility,
  SIM_MAP_SIZE,
  type SimSchedulerEvent,
  type SimTerrainView,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import { collectIntersectionWorkTiles } from './build-dirty-tiles';
import {
  type BuildingChanges,
  type BuildingChangeTarget,
  collectTilesForRect,
  reportBuilding,
  startFlash,
  trackBuilding,
} from './city-building-changes';
import type { ActiveFlashEntry, CachedStaticRenderLists } from './city-render-snapshot';
import {
  type CityNoticeItem,
  COMPLETION_FLASH_DURATION_MS,
  type CompletionFlashItem,
} from './city-sim-types';
import {
  appendUniqueLocalMail,
  createBuildCompleteLocalMail,
  LONG_BUILD_MAIL_THRESHOLD_MS,
} from './local-mail-helper';
import type { Store } from './store';
import {
  type ExpiringObjectKind,
  projectBufferedEmployedJobs,
  pushUniqueBuildingRemove,
  recordCompletion,
  recordDemolitionRemoval,
  recordLinesTidied,
  recordTransitLinesChanged,
} from './tick-sync-buffers';
import { resolveCityFacilityName } from './transport-view';

const MAX_NOTICES = 16;

type TickEvent<T extends SimSchedulerEvent['type']> = Extract<SimSchedulerEvent, { type: T }>;

/** 处理事件要读写的会话数据。 */
export interface TickChangeTarget extends BuildingChangeTarget {
  readonly terrain: SimTerrainView;
  readonly noticeStore: Store<readonly CityNoticeItem[]>;
  readonly flashes: ActiveFlashEntry[];
  readonly cachedStatic: CachedStaticRenderLists | null;
  readonly onLocalMailsChanged?: () => void;
  nextNoticeId: number;
  zoneVersion: number;
}

interface ExpiringTargetInfo {
  readonly kind: ExpiringObjectKind;
  readonly tiles: number[];
  readonly facilityName?: string;
  readonly facilityImpact?: FacilityDemolishImpact;
}

/** 推进之前记下的长工期工程信息（工期严格大于 10 分钟，完工时写入本城本地通知信）。 */
export interface LongBuildMailInfo {
  readonly constructionId: number;
  readonly objectId: number;
  readonly objectName: string;
  readonly targetX?: number;
  readonly targetY?: number;
}

/** 推进之前就要到期消失的对象和路口记录；推进以后在状态里查不到它们。 */
export interface PreTickExpiringSnapshot {
  readonly targets: ReadonlyMap<number, ExpiringTargetInfo>;
  readonly vacatingBuildingIds: ReadonlySet<number>;
  /** 按工程编号记下的、到期后让路口换类型的工程占的格子。 */
  readonly conversionTiles: ReadonlyMap<number, readonly number[]>;
  /** 按工程编号记下的长工期（>10 分钟）待完工工程信息。 */
  readonly longBuildsByConstructionId: ReadonlyMap<number, LongBuildMailInfo>;
}

const EMPTY_CONVERSION_TILES: ReadonlyMap<number, readonly number[]> = new Map();
const EMPTY_LONG_BUILDS: ReadonlyMap<number, LongBuildMailInfo> = new Map();

/** 一帧累计的改动。 */
export interface TickChanges extends BuildingChanges {
  readonly newFlashes: CompletionFlashItem[];
  readonly notices: CityNoticeItem[];
}

interface TickEventContext extends TickChanges {
  readonly preTick: PreTickExpiringSnapshot;
  readonly simNowMs: number;
  readonly clearedZoneTiles: number[];
  derivedFieldsStale: boolean;
  roadDemolished: boolean;
}

/** 线路在地面上看得见的格子：公交是站所在的路面，地铁是站的占地。 */
function collectTransitLineTiles(state: CitySimState, lineId: number): number[] {
  const line = state.transitLines.get(lineId);
  if (!line) return [];
  if (line.mode === 'bus') return [...line.stops];
  return line.stops.flatMap((stop) => {
    const station = state.facilities.get(state.facilityGrid[stop] ?? 0);
    return station ? collectTilesForRect(station) : [];
  });
}

/** 对象占的格子；查不到对象时为空。 */
export function collectObjectTiles(state: CitySimState, objectId: number): number[] {
  const track = getRoadSegment(state, objectId) ?? state.rails.get(objectId);
  if (track) return [...track.tiles];
  const rect = state.facilities.get(objectId) ?? state.buildings.get(objectId);
  return rect ? collectTilesForRect(rect) : collectTransitLineTiles(state, objectId);
}

function classifyExpiringObject(
  state: CitySimState,
  objectId: number,
): ExpiringObjectKind | undefined {
  if (getRoadSegment(state, objectId)) return 'road';
  if (state.facilities.has(objectId)) return 'facility';
  if (state.buildings.has(objectId)) return 'building';
  if (state.rails.has(objectId)) return 'rail';
  return state.transitLines.has(objectId) ? 'transit_line' : undefined;
}

function inspectExpiringObject(
  state: CitySimState,
  objectId: number,
  config: BalanceConfig,
): ExpiringTargetInfo | undefined {
  const kind = classifyExpiringObject(state, objectId);
  if (!kind) return undefined;
  const facility = state.facilities.get(objectId);
  return {
    kind,
    tiles: collectObjectTiles(state, objectId),
    // 地铁站跟着线路一起拆，不逐站提示
    ...(facility && !isMetroStationFacility(facility)
      ? {
          facilityName: resolveCityFacilityName(facility, config),
          facilityImpact: estimateFacilityDemolishImpact(state, facility, config),
        }
      : {}),
  };
}

function pickMidTileCoord(
  tiles: readonly number[],
): { targetX: number; targetY: number } | undefined {
  const midTile = tiles[Math.floor(tiles.length / 2)];
  if (midTile === undefined) return undefined;
  return {
    targetX: tileXOf(midTile, SIM_MAP_SIZE),
    targetY: tileYOf(midTile, SIM_MAP_SIZE),
  };
}

function pickRectCenterCoord(rect: {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
}): { targetX: number; targetY: number } {
  return {
    targetX: Math.min(SIM_MAP_SIZE - 1, rect.anchorX + Math.floor(rect.width / 2)),
    targetY: Math.min(SIM_MAP_SIZE - 1, rect.anchorY + Math.floor(rect.depth / 2)),
  };
}

const BUILDING_TYPE_LABELS: Readonly<Record<SyncBuilding['type'], string>> = {
  residential: '住宅建筑',
  commercial: '商业建筑',
  industrial: '工业建筑',
  agricultural: '农业建筑',
};

function resolveRoadDisplayName(grade: string, elevated: boolean): string {
  if (grade === 'highway') return elevated ? '高架高速' : '高速公路';
  if (grade === 'four_lane') return '四车道';
  return '两车道';
}

function resolveLongBuildInfo(
  state: CitySimState,
  constructionId: number,
  objectId: number,
  conversionTiles: ReadonlyMap<number, readonly number[]>,
  config: BalanceConfig,
): LongBuildMailInfo {
  const facility = state.facilities.get(objectId);
  if (facility) {
    return {
      constructionId,
      objectId,
      objectName: resolveCityFacilityName(facility, config),
      ...pickRectCenterCoord(facility),
    };
  }
  const building = state.buildings.get(objectId);
  if (building) {
    return {
      constructionId,
      objectId,
      objectName: BUILDING_TYPE_LABELS[building.type],
      ...pickRectCenterCoord(building),
    };
  }
  const road = getRoadSegment(state, objectId);
  if (road) {
    return {
      constructionId,
      objectId,
      objectName: resolveRoadDisplayName(road.grade, road.elevated),
      ...pickMidTileCoord(road.tiles),
    };
  }
  const rail = state.rails.get(objectId) ?? state.pendingRails.get(objectId);
  if (rail) {
    return {
      constructionId,
      objectId,
      objectName: '铁路',
      ...pickMidTileCoord(rail.tiles),
    };
  }
  const line = state.transitLines.get(objectId);
  if (line) {
    return {
      constructionId,
      objectId,
      objectName: line.mode === 'metro' ? '地铁线路' : '公交线路',
      ...pickMidTileCoord(line.stops),
    };
  }
  const conv = conversionTiles.get(constructionId);
  return {
    constructionId,
    objectId,
    objectName: conv ? '路口改造' : '城市工程',
    ...(conv ? pickMidTileCoord(conv) : {}),
  };
}

interface ConstructionPreTickAcc {
  readonly targets: Map<number, ExpiringTargetInfo>;
  readonly hasIntersectionWorks: boolean;
  conversionTiles: Map<number, number[]> | null;
  longBuildsByConstructionId: Map<number, LongBuildMailInfo> | null;
}

function inspectDueNonDemolishConstruction(
  state: CitySimState,
  c: {
    readonly id: number;
    readonly objectId: number;
    readonly startedAt: number;
    readonly finishAt: number;
  },
  config: BalanceConfig,
  acc: ConstructionPreTickAcc,
): void {
  if (acc.hasIntersectionWorks && !classifyExpiringObject(state, c.objectId)) {
    const tiles = collectIntersectionWorkTiles(state, c.id);
    if (tiles.length > 0) {
      acc.conversionTiles ??= new Map<number, number[]>();
      acc.conversionTiles.set(c.id, tiles);
    }
  }
  if (c.finishAt - c.startedAt > LONG_BUILD_MAIL_THRESHOLD_MS) {
    acc.longBuildsByConstructionId ??= new Map<number, LongBuildMailInfo>();
    acc.longBuildsByConstructionId.set(
      c.id,
      resolveLongBuildInfo(
        state,
        c.id,
        c.objectId,
        acc.conversionTiles ?? EMPTY_CONVERSION_TILES,
        config,
      ),
    );
  }
}

function scanDueConstructions(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig,
): ConstructionPreTickAcc {
  const acc: ConstructionPreTickAcc = {
    targets: new Map<number, ExpiringTargetInfo>(),
    hasIntersectionWorks: state.intersectionWorks.size > 0,
    conversionTiles: null,
    longBuildsByConstructionId: null,
  };
  for (const c of state.constructions.values()) {
    if (c.kind === 'demolish') {
      if (c.undoUntil >= simNowMs) continue;
      const info = inspectExpiringObject(state, c.objectId, config);
      if (info) acc.targets.set(c.objectId, info);
      continue;
    }
    if (c.finishAt <= simNowMs) {
      inspectDueNonDemolishConstruction(state, c, config, acc);
    }
  }
  return acc;
}

/** 推进之前记下这一帧会到期消失的对象、换路口工程与长工期完工工程。 */
export function snapshotExpiringTargets(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig,
): PreTickExpiringSnapshot {
  const acc = scanDueConstructions(state, simNowMs, config);
  const addBuilding = (b: SyncBuilding | undefined): void => {
    if (b) acc.targets.set(b.id, { kind: 'building', tiles: collectTilesForRect(b) });
  };
  for (const pending of state.pendingZoneDemolitions.values()) {
    if (pending.undoUntil >= simNowMs) continue;
    for (const id of pending.buildingIds) addBuilding(state.buildings.get(id));
  }
  const { vacating } = getNonActiveBuildingsCache(state);
  const vacateMs = config.time.constructionSec.expropriateOrDisconnectVacate * 1_000;
  for (const b of vacating) {
    if (b.statusSince + vacateMs <= simNowMs) addBuilding(b);
  }
  return {
    targets: acc.targets,
    vacatingBuildingIds: new Set(vacating.map(({ id }) => id)),
    conversionTiles: acc.conversionTiles ?? EMPTY_CONVERSION_TILES,
    longBuildsByConstructionId: acc.longBuildsByConstructionId ?? EMPTY_LONG_BUILDS,
  };
}

function formatFacilityDemolishNoticeMessage(
  facilityName: string,
  impact?: FacilityDemolishImpact,
): string {
  const bldCount = impact?.affectedBuildingCount ?? 0;
  const zoneCount = impact?.affectedZoneTileCount ?? 0;
  const affected = [
    ...(bldCount > 0 ? [`楼宇 ${String(bldCount)} 栋`] : []),
    ...(zoneCount > 0 ? [`分区 ${String(zoneCount)} 格`] : []),
  ];
  return affected.length > 0
    ? `已拆除${facilityName}，受影响${affected.join(' · ')}`
    : `已拆除${facilityName}`;
}

function pushDemolitionNotice(
  target: TickChangeTarget,
  facilityId: number,
  { facilityName, facilityImpact }: ExpiringTargetInfo,
  ctx: TickEventContext,
): void {
  if (!facilityName) return;
  const item: CityNoticeItem = {
    id: target.nextNoticeId,
    kind: 'facility_demolished',
    message: formatFacilityDemolishNoticeMessage(facilityName, facilityImpact),
    facilityId,
    facilityName,
    affectedBuildingCount: facilityImpact?.affectedBuildingCount ?? 0,
    affectedZoneTileCount: facilityImpact?.affectedZoneTileCount ?? 0,
    createdAtMs: ctx.simNowMs,
  };
  target.nextNoticeId += 1;
  ctx.notices.push(item);
  target.noticeStore.set([...target.noticeStore.get(), item].slice(-MAX_NOTICES));
}

function flashCompletedTiles(
  target: TickChangeTarget,
  objectId: number,
  tiles: readonly number[],
  ctx: TickEventContext,
): void {
  ctx.dirtyTiles.push(...tiles);
  ctx.newFlashes.push(
    ...startFlash(target.flashes, objectId, tiles, {
      startedAtMs: ctx.simNowMs,
      durationMs: COMPLETION_FLASH_DURATION_MS,
    }),
  );
}

function handleCompleted(target: TickChangeTarget, objectId: number, ctx: TickEventContext): void {
  const { state, config } = target;
  recordCompletion(state, objectId, ctx.buf, config);
  if (state.facilities.has(objectId) || getRoadSegment(state, objectId)) {
    ctx.derivedFieldsStale = true;
  }
  const building = state.buildings.get(objectId);
  if (building) {
    trackBuilding(target, building, projectBufferedEmployedJobs(state, ctx.buf, building, config));
  }
  flashCompletedTiles(target, objectId, collectObjectTiles(state, objectId), ctx);
}

function maybeRecordLongBuildMail(
  target: TickChangeTarget,
  info: LongBuildMailInfo | undefined,
  simNowMs: number,
): void {
  if (!info) return;
  const added = appendUniqueLocalMail(
    target.state,
    createBuildCompleteLocalMail({
      constructionId: info.constructionId,
      objectName: info.objectName,
      targetX: info.targetX,
      targetY: info.targetY,
      createdAt: simNowMs,
    }),
  );
  if (added) target.onLocalMailsChanged?.();
}

/**
 * 换好的路口只存在本地存档里，没有对象要上报。换成环岛时占地里的树清掉、多出绿岛，
 * 所以整块占地重画，环境也要重算。
 */
function handleConstructionCompleted(
  target: TickChangeTarget,
  { constructionId, objectId }: TickEvent<'construction_completed'>,
  ctx: TickEventContext,
): void {
  maybeRecordLongBuildMail(
    target,
    ctx.preTick.longBuildsByConstructionId.get(constructionId),
    ctx.simNowMs,
  );
  const convertedTiles = ctx.preTick.conversionTiles.get(constructionId);
  if (convertedTiles) {
    ctx.derivedFieldsStale = true;
    flashCompletedTiles(target, objectId, convertedTiles, ctx);
  } else {
    handleCompleted(target, objectId, ctx);
  }
}

function handleBuildingRemoved(
  target: TickChangeTarget,
  buildingId: number,
  ctx: TickEventContext,
): void {
  ctx.dirtyTiles.push(...(ctx.preTick.targets.get(buildingId)?.tiles ?? []));
  pushUniqueBuildingRemove(ctx.buf, buildingId);
  target.knownBuildings.delete(buildingId);
}

function handleZoneDemolition(
  target: TickChangeTarget,
  ev: TickEvent<'zone_demolition_finalized'>,
  ctx: TickEventContext,
): void {
  for (const id of ev.removedBuildingIds) handleBuildingRemoved(target, id, ctx);
  if (ev.clearedZoneTiles.length === 0) return;
  ctx.dirtyTiles.push(...ev.clearedZoneTiles);
  ctx.clearedZoneTiles.push(...ev.clearedZoneTiles);
  target.zoneVersion += 1;
}

function handleDemolitionFinalized(
  target: TickChangeTarget,
  objectId: number,
  ctx: TickEventContext,
): void {
  const info = ctx.preTick.targets.get(objectId);
  if (!info) return;
  ctx.dirtyTiles.push(...info.tiles);
  if (info.kind === 'building') target.knownBuildings.delete(objectId);
  if (info.kind === 'facility' || info.kind === 'road') ctx.derivedFieldsStale = true;
  pushDemolitionNotice(target, objectId, info, ctx);
  if (recordDemolitionRemoval(info.kind, objectId, ctx.buf)) ctx.roadDemolished = true;
}

/**
 * 整理后重画消失的段和合成的段。消失的段在状态里已经查不到，
 * 它的格子从上一帧画出来的列表里取：没画过的段也就不需要重画。
 */
function handleLinesTidied(
  target: TickChangeTarget,
  ev: TickEvent<'lines_tidied'>,
  ctx: TickEventContext,
): void {
  recordLinesTidied(ev, ctx.buf);
  const removedIds = new Set([...ev.roadsRemove, ...ev.railsRemove]);
  const drawn = target.cachedStatic;
  const removed = [...(drawn?.roadsBase ?? []), ...(drawn?.transport.rails ?? [])].filter(
    ({ id }) => removedIds.has(id),
  );
  for (const { tiles } of [...removed, ...ev.roadsUpsert, ...ev.railsUpsert]) {
    ctx.dirtyTiles.push(...tiles);
  }
  ctx.derivedFieldsStale = true;
}

function handleTransitLinesChanged(
  target: TickChangeTarget,
  ev: TickEvent<'transit_lines_changed'>,
  ctx: TickEventContext,
): void {
  recordTransitLinesChanged(target.state, ev, ctx.buf);
  for (const id of ev.activatedStationIds) {
    ctx.dirtyTiles.push(...collectObjectTiles(target.state, id));
  }
  const removedIds = new Set(ev.removedStationIds);
  for (const station of target.cachedStatic?.facilitiesBase ?? []) {
    if (removedIds.has(station.id)) ctx.dirtyTiles.push(...collectTilesForRect(station));
  }
  if (ev.activatedStationIds.length + ev.removedStationIds.length > 0) {
    ctx.derivedFieldsStale = true;
  }
}

function handleTickEvent(
  target: TickChangeTarget,
  ev: SimSchedulerEvent,
  ctx: TickEventContext,
): void {
  switch (ev.type) {
    case 'construction_completed':
      handleConstructionCompleted(target, ev, ctx);
      break;
    case 'building_completed':
      handleCompleted(target, ev.objectId, ctx);
      break;
    case 'demolition_finalized':
      handleDemolitionFinalized(target, ev.objectId, ctx);
      break;
    case 'vacating_removed':
      handleBuildingRemoved(target, ev.objectId, ctx);
      break;
    case 'zone_demolition_finalized':
      handleZoneDemolition(target, ev, ctx);
      break;
    case 'lines_tidied':
      handleLinesTidied(target, ev, ctx);
      break;
    case 'transit_lines_changed':
      handleTransitLinesChanged(target, ev, ctx);
      break;
    // 还没完工的路口一直是红绿灯，取消时地面不变；退的钱由 `listConversionCancelInputs` 上报
    case 'conversion_cancelled':
    case 'road_graph_rebuilt':
      break;
  }
}

/** 拆路以后开始清退的楼。 */
function collectNewlyVacatingBuildings(target: TickChangeTarget, ctx: TickEventContext): void {
  for (const b of getNonActiveBuildingsCache(target.state).vacating) {
    if (ctx.preTick.vacatingBuildingIds.has(b.id)) continue;
    reportBuilding(target, b, ctx.buf);
    ctx.dirtyTiles.push(...collectTilesForRect(b));
  }
}

/** 处理一帧里的全部事件，把结果记进 `changes`。 */
export function applyTickEvents(
  target: TickChangeTarget,
  events: readonly SimSchedulerEvent[],
  preTick: PreTickExpiringSnapshot,
  simNowMs: number,
  changes: TickChanges,
): void {
  const ctx: TickEventContext = {
    ...changes,
    preTick,
    simNowMs,
    clearedZoneTiles: [],
    derivedFieldsStale: false,
    roadDemolished: false,
  };
  for (const ev of events) handleTickEvent(target, ev, ctx);
  if (ctx.clearedZoneTiles.length > 0) {
    changes.buf.zonePatches.push(...buildDeltaZonePatches(target.state, ctx.clearedZoneTiles));
  }
  if (ctx.roadDemolished) collectNewlyVacatingBuildings(target, ctx);
  if (ctx.derivedFieldsStale) {
    refreshFacilityDerivedFields(target.state, target.terrain, target.config);
  }
}

/** 设施、道路或路口变化后，立即重算服务覆盖、水电和环境。 */
export function refreshFacilityDerivedFields(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): void {
  ensureServiceCoverageFresh(state, config);
  ensureUtilitiesFresh(state, config);
  ensureEnvDynamicFresh(state, terrain, config);
}
