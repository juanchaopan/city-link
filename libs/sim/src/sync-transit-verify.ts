/**
 * 服务端核对公交线和地铁线：等级、条数、编号、走向和停靠的站，以及挖新格子的造价和完工时刻。
 *
 * 改线完工前，已核数据里一直是原来的走向，新走向等完工上报时再收下；这样取消改线不用另存原样，
 * 维护费也自然按还在运营的走向算。改线的钱在动工时按新走向比原走向多出来的格子收；新走向一收下，
 * 工程付过的钱就用掉了，不能再退。
 */

import type {
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { isSamePath } from './line-path';
import { getMetroStationRect, isSelfCrossing } from './metro-track';
import { computeRoadBaseDurationSec } from './road-geometry';
import { isObjectOperational } from './sync-costs';
import { countPaidTrackTiles, listStationsFundedBy } from './sync-transit-construction';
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

/** 核对一批线路改动所需的城市状态；道路和设施都是本批改动生效以后的。 */
export interface LineApplyParams {
  readonly linesMap: Map<number, SyncTransitLine>;
  readonly roadsMap: ReadonlyMap<number, SyncRoadSegment>;
  readonly objectsMap: ReadonlyMap<number, SyncFacilityObject>;
  readonly constructionsMap: Map<number, SyncConstruction>;
  readonly changes: SyncChanges;
  readonly cityLevel: number;
  readonly windowStart: number;
  readonly serverNow: number;
  readonly adSpeedups: Readonly<Record<number, number>>;
  readonly objectSpeedupSec: ReadonlyMap<number, number>;
  readonly isBaselineRebuild: boolean;
  readonly config: BalanceConfig;
}

/** 线路要等的在建站全部建好的时刻；这些站由别的工程出钱。 */
export interface StationWait {
  /** 算上看广告缩短的时间。 */
  readonly earliestAt: number;
  readonly latestAt: number;
}

/** 一批线路改动的造价；按线路编号分开的部分还没用在走向上，等着分给工程。 */
export interface LineApplyResult {
  readonly costFloor: number;
  readonly buildCostById: Map<number, number>;
  readonly upgradeCostById: Map<number, number>;
  /** 本批动工的改线要新挖的格数。 */
  readonly newTileCountById: Map<number, number>;
  /** 本批动工的线要等的在建站；改线按新走向算，已核数据里还查不到它。 */
  readonly stationWaitById: Map<number, StationWait>;
}

/** 按锚点格查地铁站；线路的 `stops` 记的就是锚点格。 */
type StationLookup = ReadonlyMap<number, SyncFacilityObject>;

interface LineBatchContext extends LineApplyParams {
  readonly stations: StationLookup;
  /** 一格上有没有公交能走的普通道路。 */
  readonly isNormalRoad: (tile: number) => boolean;
  /** 本批刚动工的改线。 */
  readonly newlyEditedLineIds: ReadonlySet<number>;
  readonly buildCostById: Map<number, number>;
  readonly upgradeCostById: Map<number, number>;
  /** 已经用在新走向上的改线造价，工程分不到。 */
  readonly spentEditCost: { value: number };
  readonly newTileCountById: Map<number, number>;
  readonly stationWaitById: Map<number, StationWait>;
  readonly clips: ClipCollector;
}

function indexStationsByStop(objectsMap: ReadonlyMap<number, SyncFacilityObject>): StationLookup {
  return new Map(
    [...objectsMap.values()]
      .filter(isMetroStationFacility)
      .map((station) => [tileIndexOf(station.anchorX, station.anchorY), station]),
  );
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
    stations: indexStationsByStop(objectsMap),
    isNormalRoad: createNormalRoadLookup(roadsMap),
    newlyEditedLineIds: new Set(newEdits.map(({ objectId }) => objectId)),
    buildCostById: new Map(),
    upgradeCostById: new Map(),
    spentEditCost: { value: 0 },
    newTileCountById: new Map(),
    stationWaitById: new Map(),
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
  const hasStations = line.suspended || line.stops.every((stop) => ctx.stations.has(stop));
  if (!passesStops || !hasStations) return false;
  if (prev && isSamePath(prev.path, line.path)) return true;
  return hasValidEnds(line) && !isSelfCrossing(line.path, line.loop);
}

/** 新线的等级、条数和线路号。 */
function canAddLine(line: SyncTransitLine, ctx: LineBatchContext): boolean {
  const { unlockLevel, maxLines } = TRANSIT_MODE_RULES[line.mode];
  const sameMode = [...ctx.linesMap.values()].filter(({ mode }) => mode === line.mode);
  return (
    ctx.cityLevel >= unlockLevel &&
    sameMode.length < maxLines &&
    sameMode.every((other) => other.number !== line.number)
  );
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

/** 站都建好了的地铁线不能报暂停，免得躲维护费。 */
function correctSuspended(line: SyncTransitLine, ctx: LineBatchContext): SyncTransitLine {
  if (line.mode === 'bus' || !line.suspended) return line;
  const isStationReady = (stop: number): boolean => {
    const station = ctx.stations.get(stop);
    return station !== undefined && station.status !== 'constructing';
  };
  if (!line.stops.every(isStationReady)) return line;
  ctx.clips.add('TRANSIT_LINE_REJECTED');
  return { ...line, suspended: false };
}

function getSpeedupMs(objectId: number, ctx: LineBatchContext): number {
  return (ctx.objectSpeedupSec.get(objectId) ?? 0) * MS_PER_SEC;
}

function getTrackDurationMs(tileCount: number, config: BalanceConfig): number {
  return computeRoadBaseDurationSec('highway', false, tileCount, config) * MS_PER_SEC;
}

function listWorksOf(lineId: number, works: Iterable<SyncConstruction>): SyncConstruction[] {
  return [...works].filter(({ objectId }) => objectId === lineId);
}

/** 线路自己的工程出钱建的站；它们跟着这个工程一起完工，不用另外等。 */
function collectOwnStationIds(
  lineWorks: readonly SyncConstruction[],
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
): Set<number> {
  return new Set(
    lineWorks.flatMap((c) => listStationsFundedBy(c.id, objectsMap)).map(({ id }) => id),
  );
}

/** 线路要等的在建站；已经通车、因为缺站暂停的线不用等，站建好会自己恢复。 */
function resolveStationWait(line: SyncTransitLine, ctx: LineBatchContext): StationWait | undefined {
  if (line.suspended && isObjectOperational(line.status)) return undefined;
  const building = line.stops
    .flatMap((stop) => ctx.stations.get(stop) ?? [])
    .filter(({ status }) => status === 'constructing');
  if (building.length === 0) return undefined;
  const works = [...ctx.constructionsMap.values(), ...ctx.changes.constructionsUpsert];
  const ownIds = collectOwnStationIds(listWorksOf(line.id, works), ctx.objectsMap);
  const awaited = building.filter(({ id }) => !ownIds.has(id));
  if (awaited.length === 0) return undefined;
  return {
    earliestAt: Math.max(...awaited.map(({ id, finishAt }) => finishAt - getSpeedupMs(id, ctx))),
    latestAt: Math.max(...awaited.map(({ finishAt }) => finishAt)),
  };
}

/** 按挖的格数和要等的站核算动工和完工时刻；公交线不花钱也不挖路，时刻照收。 */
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
  const wait = resolveStationWait(line, ctx);
  if (wait) ctx.stationWaitById.set(line.id, wait);
  const durationMs = getTrackDurationMs(newTileCount, ctx.config);
  const minFinishAt = Math.max(
    computeMinFinishAt(startedAt, durationMs, getSpeedupMs(line.id, ctx)),
    wait?.earliestAt ?? 0,
  );
  if (line.finishAt < minFinishAt) ctx.clips.add('FINISH_AT_CLAMPED');
  return {
    startedAt,
    finishAt: Math.max(line.finishAt, startedAt + durationMs, wait?.latestAt ?? 0),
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

/** 一条线还没了结的改线工程，先动工的在前。 */
function listPendingEdits(lineId: number, ctx: LineBatchContext): SyncConstruction[] {
  return listWorksOf(lineId, ctx.constructionsMap.values())
    .filter(({ kind }) => kind === 'upgrade')
    .sort((a, b) => a.startedAt - b.startedAt);
}

/** 新挖的格子里，改线工程还没有付过钱的格数。 */
function countUnpaidTiles(
  newTileCount: number,
  pendingEdits: readonly SyncConstruction[],
  ctx: LineBatchContext,
): number {
  const paidTiles = pendingEdits.reduce(
    (sum, c) => sum + countPaidTrackTiles(c, ctx.objectsMap, ctx.config),
    0,
  );
  return Math.max(0, newTileCount - paidTiles);
}

/** 收下新走向：这次补的钱和改线工程付过的钱都用掉了，过了撤销窗口的工程一起删掉。 */
function spendEdits(cost: number, lineId: number, ctx: LineBatchContext): void {
  ctx.spentEditCost.value += cost;
  for (const c of listPendingEdits(lineId, ctx)) {
    if (ctx.serverNow > c.undoUntil) ctx.constructionsMap.delete(c.id);
    else ctx.constructionsMap.set(c.id, { ...c, paid: 0 });
  }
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
  const unpaidTiles = countUnpaidTiles(newTileCount, listPendingEdits(prev.id, ctx), ctx);
  const cost = priceTiles(line, unpaidTiles, ctx);
  ctx.newTileCountById.set(prev.id, newTileCount);
  if (hasNewWork) {
    addCostById(ctx.upgradeCostById, prev.id, cost);
    return { ...prev, status: 'upgrading', startedAt, finishAt };
  }
  spendEdits(cost, prev.id, ctx);
  return { ...line, status: 'upgrading', startedAt, finishAt };
}

/** 换上新走向时还差多少格没付钱，以及从什么时候起挖多少格。 */
interface EditProgress {
  readonly unpaidTiles: number;
  /** 改线工程已经付清新走向；它最后一次动工的时刻接着用。 */
  readonly paidUpSince: number | undefined;
  readonly diggingTiles: number;
  /** 每个改线工程各自挖完付过钱的格子，全部挖完的时刻。 */
  readonly readyAt: number;
}

function getEditReadyAt(
  c: SyncConstruction,
  { objectsMap, adSpeedups, config }: LineBatchContext,
): number {
  const speedupSec = Object.hasOwn(adSpeedups, c.id) ? (adSpeedups[c.id] ?? 0) : 0;
  const durationMs = getTrackDurationMs(countPaidTrackTiles(c, objectsMap, config), config);
  return computeMinFinishAt(c.startedAt, durationMs, speedupSec * MS_PER_SEC);
}

/** 比工程付过钱的格子多挖的部分从这次上报起动工，不能沿用原来工程的动工时刻。 */
function resolveEditProgress(
  newTileCount: number,
  prev: SyncTransitLine,
  ctx: LineBatchContext,
): EditProgress {
  const pendingEdits = prev.status === 'upgrading' ? listPendingEdits(prev.id, ctx) : [];
  const lastEdit = pendingEdits.at(-1);
  const unpaidTiles = countUnpaidTiles(newTileCount, pendingEdits, ctx);
  const readyAt = Math.max(0, ...pendingEdits.map((c) => getEditReadyAt(c, ctx)));
  if (!lastEdit || unpaidTiles > 0) {
    return { unpaidTiles, paidUpSince: undefined, diggingTiles: unpaidTiles, readyAt };
  }
  const diggingTiles = countPaidTrackTiles(lastEdit, ctx.objectsMap, ctx.config);
  return { unpaidTiles, paidUpSince: lastEdit.startedAt, diggingTiles, readyAt };
}

/** 换上新走向：改线完工，或者整个改线都发生在两次同步之间。 */
function finishEdit(
  line: SyncTransitLine,
  prev: SyncTransitLine,
  ctx: LineBatchContext,
): SyncTransitLine {
  const newTileCount = countNewTiles(line, prev);
  const progress = resolveEditProgress(newTileCount, prev, ctx);
  const { unpaidTiles, paidUpSince, diggingTiles, readyAt } = progress;
  const { startedAt, finishAt, isFinished } = resolveLineTimes(
    line,
    paidUpSince,
    diggingTiles,
    ctx,
  );
  const isDone = ctx.isBaselineRebuild || (isFinished && readyAt <= ctx.serverNow);
  if (!isDone) ctx.clips.add('PREMATURE_COMPLETION');
  if (!isDone && paidUpSince !== undefined) return prev;
  ctx.newTileCountById.set(prev.id, newTileCount);
  spendEdits(priceTiles(line, unpaidTiles, ctx), prev.id, ctx);
  if (isDone) return { ...line, startedAt, finishAt };
  return { ...line, status: 'upgrading', startedAt, finishAt: Math.max(finishAt, readyAt) };
}

/** 新走向已经收下、钱也用掉了，只差挖完。 */
function isStillDigging(prev: SyncTransitLine, ctx: LineBatchContext): boolean {
  if (prev.status !== 'upgrading' || prev.mode !== 'metro') return false;
  const hasUnspentEdit = listPendingEdits(prev.id, ctx).some(({ paid }) => paid > 0);
  return !hasUnspentEdit && prev.finishAt - getSpeedupMs(prev.id, ctx) > ctx.serverNow;
}

/** 走向没变：只更新停靠的站、暂停和拆除状态。 */
function updateSameRoute(
  line: SyncTransitLine,
  prev: SyncTransitLine,
  ctx: LineBatchContext,
): SyncTransitLine {
  if (isStillDigging(prev, ctx)) {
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

/** 核对并写入一批线路改动；旧版客户端没有线路字段时，已核线路保持不变。 */
export function applyLineChanges(params: LineApplyParams, clips: ClipCollector): LineApplyResult {
  const ctx = createLineBatchContext(params, clips);
  for (const id of params.changes.transitLinesRemove ?? []) {
    if (ctx.linesMap.delete(id)) deleteConstructionsForObject(ctx.constructionsMap, id);
  }
  for (const reported of params.changes.transitLinesUpsert ?? []) {
    const prev = params.linesMap.get(reported.id);
    if (!isLineAllowed(reported, prev, ctx)) {
      clips.add('TRANSIT_LINE_REJECTED');
      continue;
    }
    const line = correctSuspended(reported, ctx);
    params.linesMap.set(line.id, prev ? updateLine(line, prev, ctx) : startNewLine(line, ctx));
  }
  const { buildCostById, upgradeCostById, newTileCountById, stationWaitById } = ctx;
  let costFloor = ctx.spentEditCost.value;
  for (const cost of [...buildCostById.values(), ...upgradeCostById.values()]) costFloor += cost;
  return { costFloor, buildCostById, upgradeCostById, newTileCountById, stationWaitById };
}

/** 一批改动全部写入以后的已核数据。 */
export interface SettleLinesContext {
  readonly objectsMap: ReadonlyMap<number, SyncFacilityObject>;
  readonly constructionsMap: ReadonlyMap<number, SyncConstruction>;
  readonly serverNow: number;
}

/**
 * 通车的线有没有停靠还在建的站。
 *
 * 改线中存的可能是还没核完的新走向：没有工程，或者站由这次改线自己建。它不能靠自己的新站
 * 算成暂停，否则漏报工程就能躲掉维护费。
 */
function isWaitingForStation(
  line: SyncTransitLine,
  stops: readonly SyncFacilityObject[],
  { objectsMap, constructionsMap, serverNow }: SettleLinesContext,
): boolean {
  if (line.status === 'constructing') return false;
  const building = stops.filter(
    ({ status, finishAt }) => status === 'constructing' && finishAt > serverNow,
  );
  if (building.length === 0) return false;
  const works = listWorksOf(line.id, constructionsMap.values());
  if (line.status === 'upgrading' && works.length === 0) return false;
  const ownIds = collectOwnStationIds(works, objectsMap);
  return building.some(({ id }) => !ownIds.has(id));
}

/** 本批全部改动写入以后收尾：到了完工时刻的新线开通；地铁线缺站或站还在建时停运，建好就恢复。 */
export function settleVerifiedLines(
  linesMap: Map<number, SyncTransitLine>,
  ctx: SettleLinesContext,
): void {
  if (linesMap.size === 0) return;
  const stations = indexStationsByStop(ctx.objectsMap);
  for (const [id, line] of linesMap) {
    const isDone = line.status === 'constructing' && line.finishAt <= ctx.serverNow;
    const settled: SyncTransitLine = isDone ? { ...line, status: 'active' } : line;
    if (line.mode === 'bus') {
      linesMap.set(id, settled);
      continue;
    }
    const stops = line.stops.flatMap((stop) => stations.get(stop) ?? []);
    const suspended = stops.length < line.stops.length || isWaitingForStation(settled, stops, ctx);
    linesMap.set(id, { ...settled, suspended });
  }
}
