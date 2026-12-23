/**
 * 服务端核对公交线和地铁线：等级、条数、编号、走向和停靠的站，以及挖新格子的造价和完工时刻。
 *
 * 改线完工前，已核数据里一直是原来的走向，新走向等完工上报时再收下；这样取消改线不用另存原样，
 * 维护费也自然按还在运营的走向算。改线的钱在动工时按新走向比原走向多出来的格子收。
 */

import type {
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { isSamePath } from './line-path';
import { getMetroStationRect, isSelfCrossing } from './metro-track';
import { computeRoadBaseDurationSec } from './road-geometry';
import { isObjectOperational } from './sync-costs';
import { getPaidTrackCost } from './sync-transit-construction';
import {
  addCostById,
  computeMinFinishAt,
  deleteConstructionsForObject,
  MS_PER_SEC,
  resolveVerifiedStartedAt,
} from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import { tileIndexOf } from './terrain-view';
import { isMetroStationFacility, listRectTiles, TRANSIT_MODE_RULES } from './transit-lines';

/** 核对一批线路改动所需的城市状态；道路、铁轨和设施都是本批改动生效以后的。 */
export interface LineApplyParams {
  readonly linesMap: Map<number, SyncTransitLine>;
  readonly roadsMap: ReadonlyMap<number, SyncRoadSegment>;
  readonly railsMap: ReadonlyMap<number, SyncRailSegment>;
  readonly objectsMap: ReadonlyMap<number, SyncFacilityObject>;
  readonly constructionsMap: Map<number, SyncConstruction>;
  readonly changes: SyncChanges;
  readonly cityLevel: number;
  readonly windowStart: number;
  readonly serverNow: number;
  readonly objectSpeedupSec: ReadonlyMap<number, number>;
  readonly isBaselineRebuild: boolean;
  readonly config: BalanceConfig;
}

/** 一批线路改动的造价，按线路编号分开。 */
export interface LineApplyResult {
  readonly costFloor: number;
  readonly buildCostById: Map<number, number>;
  readonly upgradeCostById: Map<number, number>;
  /** 本批动工的改线要新挖的格数。 */
  readonly newTileCountById: Map<number, number>;
}

interface LineBatchContext extends LineApplyParams {
  /** 地铁站的锚点格。 */
  readonly stationStops: ReadonlySet<number>;
  /** 一格上有没有公交能走的普通道路。 */
  readonly isNormalRoad: (tile: number) => boolean;
  /** 本批刚动工的改线。 */
  readonly newlyEditedLineIds: ReadonlySet<number>;
  readonly buildCostById: Map<number, number>;
  readonly upgradeCostById: Map<number, number>;
  readonly newTileCountById: Map<number, number>;
  readonly clips: ClipCollector;
}

/** 有地铁站的格子；线路的 `stops` 记的就是站的锚点格。 */
export function collectStationStops(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
): Set<number> {
  const stops = new Set<number>();
  for (const facility of objectsMap.values()) {
    if (isMetroStationFacility(facility))
      stops.add(tileIndexOf(facility.anchorX, facility.anchorY));
  }
  return stops;
}

/** 查普通道路占的格子；大多数批次没有公交线要核对，第一次查时才统计全城。 */
function createNormalRoadLookup(
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
): (tile: number) => boolean {
  let normalTiles: ReadonlySet<number> | undefined;
  return (tile) => {
    normalTiles ??= new Set(
      [...roadsMap.values()]
        .filter(({ grade }) => grade !== 'highway')
        .flatMap(({ tiles }) => tiles),
    );
    return normalTiles.has(tile);
  };
}

function createLineBatchContext(params: LineApplyParams, clips: ClipCollector): LineBatchContext {
  const { changes, constructionsMap, roadsMap, objectsMap } = params;
  const newEdits = changes.constructionsUpsert.filter(
    ({ id, kind }) => kind === 'upgrade' && !constructionsMap.has(id),
  );
  return {
    ...params,
    stationStops: collectStationStops(objectsMap),
    isNormalRoad: createNormalRoadLookup(roadsMap),
    newlyEditedLineIds: new Set(newEdits.map(({ objectId }) => objectId)),
    buildCostById: new Map(),
    upgradeCostById: new Map(),
    newTileCountById: new Map(),
    clips,
  };
}

/** 走向里原来没有的格数，重复经过的只算一次。 */
function countNewTiles(line: SyncTransitLine, prev: SyncTransitLine | undefined): number {
  const priorTiles = new Set(prev?.path);
  return [...new Set(line.path)].filter((tile) => !priorTiles.has(tile)).length;
}

function hasValidEnds(line: SyncTransitLine): boolean {
  const first = line.path[0];
  const last = line.path.at(-1);
  if (line.mode === 'metro') return line.loop === (line.path.length > 1 && first === last);
  return first === line.stops[0] && last === (line.loop ? line.stops[0] : line.stops.at(-1));
}

function isBusRouteValid(line: SyncTransitLine, ctx: LineBatchContext): boolean {
  if (line.suspended) return true;
  return hasValidEnds(line) && line.path.every(ctx.isNormalRoad);
}

function isMetroTrackValid(
  line: SyncTransitLine,
  prev: SyncTransitLine | undefined,
  ctx: LineBatchContext,
): boolean {
  const pathTiles = new Set(line.path);
  const passesStops = line.stops.every((stop) =>
    listRectTiles(getMetroStationRect(stop, ctx.config)).some((tile) => pathTiles.has(tile)),
  );
  const hasStations = line.suspended || line.stops.every((stop) => ctx.stationStops.has(stop));
  if (!passesStops || !hasStations) return false;
  if (prev && isSamePath(prev.path, line.path)) return true;
  return hasValidEnds(line) && !isSelfCrossing(line.path, line.loop);
}

/** 新线的等级、条数和编号；编号和别的路、铁轨或设施重了会让工程认错对象，也不收。 */
function canAddLine(line: SyncTransitLine, ctx: LineBatchContext): boolean {
  const { unlockLevel, maxLines } = TRANSIT_MODE_RULES[line.mode];
  const sameMode = [...ctx.linesMap.values()].filter(({ mode }) => mode === line.mode);
  return (
    ctx.cityLevel >= unlockLevel &&
    sameMode.length < maxLines &&
    sameMode.every((other) => other.number !== line.number) &&
    !isIdTaken(line.id, ctx)
  );
}

function isIdTaken(
  id: number,
  { objectsMap, roadsMap, railsMap }: Pick<LineApplyParams, 'objectsMap' | 'roadsMap' | 'railsMap'>,
): boolean {
  return objectsMap.has(id) || roadsMap.has(id) || railsMap.has(id);
}

function isLineAllowed(
  line: SyncTransitLine,
  prev: SyncTransitLine | undefined,
  ctx: LineBatchContext,
): boolean {
  const identityOk = prev
    ? prev.mode === line.mode && prev.number === line.number
    : canAddLine(line, ctx);
  if (!identityOk) return false;
  return line.mode === 'bus' ? isBusRouteValid(line, ctx) : isMetroTrackValid(line, prev, ctx);
}

/** 站都在的地铁线不能报暂停，免得躲维护费。 */
function correctSuspended(line: SyncTransitLine, ctx: LineBatchContext): SyncTransitLine {
  if (line.mode === 'bus' || !line.suspended) return line;
  if (!line.stops.every((stop) => ctx.stationStops.has(stop))) return line;
  ctx.clips.add('TRANSIT_LINE_REJECTED');
  return { ...line, suspended: false };
}

function getSpeedupMs(lineId: number, ctx: LineBatchContext): number {
  return (ctx.objectSpeedupSec.get(lineId) ?? 0) * MS_PER_SEC;
}

/** 按挖的格数核算动工和完工时刻；公交线不花钱也不挖路，时刻照收。 */
function resolveLineTimes(
  line: SyncTransitLine,
  prevStartedAt: number | undefined,
  newTileCount: number,
  ctx: LineBatchContext,
): { readonly startedAt: number; readonly finishAt: number; readonly isFinished: boolean } {
  const startedAt = resolveVerifiedStartedAt(
    line.startedAt,
    prevStartedAt,
    ctx.windowStart,
    ctx.serverNow,
    ctx.clips,
  );
  if (line.mode === 'bus') {
    return { startedAt, finishAt: Math.max(line.finishAt, startedAt), isFinished: true };
  }
  const durationMs =
    computeRoadBaseDurationSec('highway', false, newTileCount, ctx.config) * MS_PER_SEC;
  const minFinishAt = computeMinFinishAt(startedAt, durationMs, getSpeedupMs(line.id, ctx));
  if (line.finishAt < minFinishAt) ctx.clips.add('FINISH_AT_CLAMPED');
  return {
    startedAt,
    finishAt: Math.max(line.finishAt, startedAt + durationMs),
    isFinished: ctx.isBaselineRebuild || minFinishAt <= ctx.serverNow,
  };
}

function priceTiles(line: SyncTransitLine, tileCount: number, ctx: LineBatchContext): number {
  return line.mode === 'metro'
    ? tileCount * ctx.config.money.transportInfra.metroLine.buildCost
    : 0;
}

function startNewLine(line: SyncTransitLine, ctx: LineBatchContext): SyncTransitLine {
  const newTileCount = countNewTiles(line, undefined);
  addCostById(ctx.buildCostById, line.id, priceTiles(line, newTileCount, ctx));
  const { startedAt, finishAt, isFinished } = resolveLineTimes(line, undefined, newTileCount, ctx);
  const isPremature = isObjectOperational(line.status) && !isFinished;
  if (isPremature) ctx.clips.add('PREMATURE_COMPLETION');
  return { ...line, startedAt, finishAt, status: isPremature ? 'constructing' : line.status };
}

/** 还没完工的新线：只能改停靠的站，走向和完工时刻以动工时核过的为准。 */
function updateUnbuiltLine(
  line: SyncTransitLine,
  prev: SyncTransitLine,
  ctx: LineBatchContext,
): SyncTransitLine {
  if (!isSamePath(line.path, prev.path)) {
    ctx.clips.add('TRANSIT_LINE_REJECTED');
    return prev;
  }
  if (isObjectOperational(line.status)) ctx.clips.add('PREMATURE_COMPLETION');
  return { ...prev, stops: line.stops, suspended: line.suspended };
}

function listPendingEdits(lineId: number, ctx: LineBatchContext): SyncConstruction[] {
  return [...ctx.constructionsMap.values()]
    .filter((c) => c.objectId === lineId && c.kind === 'upgrade')
    .sort((a, b) => a.startedAt - b.startedAt);
}

/** 改线比原走向多挖的格子里，还没有付过钱的部分。 */
function chargeEdit(
  line: SyncTransitLine,
  prev: SyncTransitLine,
  newTileCount: number,
  ctx: LineBatchContext,
): void {
  const paid = listPendingEdits(prev.id, ctx).reduce(
    (sum, c) => sum + getPaidTrackCost(c, ctx.objectsMap, ctx.config),
    0,
  );
  const cost = Math.max(0, priceTiles(line, newTileCount, ctx) - paid);
  addCostById(ctx.upgradeCostById, prev.id, cost);
  ctx.newTileCountById.set(prev.id, newTileCount);
}

/**
 * 改线动工：收钱，走向先留着原来的。
 *
 * 没有工程记着这笔钱时直接换成新走向，免得完工上报时再收一遍。
 */
function startEdit(
  line: SyncTransitLine,
  prev: SyncTransitLine,
  ctx: LineBatchContext,
): SyncTransitLine {
  const hasNewWork = ctx.newlyEditedLineIds.has(line.id);
  if (prev.status === 'upgrading' && !hasNewWork) return prev;
  const newTileCount = countNewTiles(line, prev);
  const { startedAt, finishAt } = resolveLineTimes(line, undefined, newTileCount, ctx);
  chargeEdit(line, prev, newTileCount, ctx);
  const route = hasNewWork ? prev : line;
  return { ...route, status: 'upgrading', startedAt, finishAt };
}

/** 换上新走向：改线完工，或者整个改线都发生在两次同步之间。 */
function finishEdit(
  line: SyncTransitLine,
  prev: SyncTransitLine,
  ctx: LineBatchContext,
): SyncTransitLine {
  const newTileCount = countNewTiles(line, prev);
  const isPending = prev.status === 'upgrading';
  const pendingEdits = listPendingEdits(prev.id, ctx);
  const inheritedStart = isPending ? (pendingEdits[0]?.startedAt ?? prev.startedAt) : undefined;
  const times = resolveLineTimes(line, inheritedStart, newTileCount, ctx);
  const { startedAt, finishAt } = times;
  if (!times.isFinished) {
    ctx.clips.add('PREMATURE_COMPLETION');
    if (isPending) return prev;
    chargeEdit(line, prev, newTileCount, ctx);
    return { ...line, status: 'upgrading', startedAt, finishAt };
  }
  chargeEdit(line, prev, newTileCount, ctx);
  for (const c of pendingEdits) {
    if (ctx.serverNow > c.undoUntil) ctx.constructionsMap.delete(c.id);
  }
  return { ...line, startedAt, finishAt };
}

/** 走向没变：只更新停靠的站、暂停和拆除状态。 */
function updateSameRoute(
  line: SyncTransitLine,
  prev: SyncTransitLine,
  ctx: LineBatchContext,
): SyncTransitLine {
  const isStoredNewRoute =
    prev.status === 'upgrading' && listPendingEdits(prev.id, ctx).length === 0;
  if (
    isStoredNewRoute &&
    prev.mode === 'metro' &&
    prev.finishAt - getSpeedupMs(prev.id, ctx) > ctx.serverNow
  ) {
    ctx.clips.add('PREMATURE_COMPLETION');
    return prev;
  }
  const { stops, loop, suspended, path } = line;
  const status = line.status === 'demolishing' ? 'demolishing' : 'active';
  return { ...prev, stops, loop, suspended, path, status };
}

function isBuilt(prev: SyncTransitLine, ctx: LineBatchContext): boolean {
  return (
    prev.status !== 'constructing' ||
    prev.mode === 'bus' ||
    prev.finishAt - getSpeedupMs(prev.id, ctx) <= ctx.serverNow
  );
}

function updateLine(
  line: SyncTransitLine,
  prev: SyncTransitLine,
  ctx: LineBatchContext,
): SyncTransitLine {
  if (!isBuilt(prev, ctx)) return updateUnbuiltLine(line, prev, ctx);
  const base: SyncTransitLine =
    prev.status === 'constructing' ? { ...prev, status: 'active' } : prev;
  if (line.status === 'upgrading') return startEdit(line, base, ctx);
  if (line.mode === 'bus' || isSamePath(line.path, base.path)) {
    return updateSameRoute(line, base, ctx);
  }
  if (line.status === 'constructing') {
    ctx.clips.add('TRANSIT_LINE_REJECTED');
    return prev;
  }
  return finishEdit(line, base, ctx);
}

function removeLines(ctx: LineBatchContext): void {
  const takenIds = [...ctx.linesMap.keys()].filter((id) => isIdTaken(id, ctx));
  if (takenIds.length > 0) ctx.clips.add('TRANSIT_LINE_REJECTED');
  for (const id of takenIds) ctx.linesMap.delete(id);
  for (const id of ctx.changes.transitLinesRemove ?? []) {
    if (ctx.linesMap.delete(id)) deleteConstructionsForObject(ctx.constructionsMap, id);
  }
}

/** 核对并写入一批线路改动；旧版客户端没有线路字段时，已核线路保持不变。 */
export function applyLineChanges(params: LineApplyParams, clips: ClipCollector): LineApplyResult {
  const ctx = createLineBatchContext(params, clips);
  removeLines(ctx);
  for (const reported of params.changes.transitLinesUpsert ?? []) {
    const prev = params.linesMap.get(reported.id);
    if (!isLineAllowed(reported, prev, ctx)) {
      clips.add('TRANSIT_LINE_REJECTED');
      continue;
    }
    const line = correctSuspended(reported, ctx);
    params.linesMap.set(line.id, prev ? updateLine(line, prev, ctx) : startNewLine(line, ctx));
  }
  const { buildCostById, upgradeCostById, newTileCountById } = ctx;
  let costFloor = 0;
  for (const cost of [...buildCostById.values(), ...upgradeCostById.values()]) costFloor += cost;
  return { costFloor, buildCostById, upgradeCostById, newTileCountById };
}

/** 本批全部改动写入以后收尾：缺站的地铁线停运，到了完工时刻的新线开通。 */
export function settleVerifiedLines(
  linesMap: Map<number, SyncTransitLine>,
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  serverNow: number,
): void {
  if (linesMap.size === 0) return;
  const stationStops = collectStationStops(objectsMap);
  for (const [id, line] of linesMap) {
    const suspended =
      line.mode === 'metro' ? line.stops.some((stop) => !stationStops.has(stop)) : line.suspended;
    const isDone = line.status === 'constructing' && line.finishAt <= serverNow;
    linesMap.set(id, { ...line, suspended, status: isDone ? 'active' : line.status });
  }
}
