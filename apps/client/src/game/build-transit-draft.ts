/** 公交线和地铁线的草稿：点站、成环、改线，以及被拒绝时的提示（D13、D14、E9）。 */

import {
  type BusLinePreview,
  type FacilityFootprintRect,
  type GridPoint,
  type MetroLinePreview,
  previewBusLine,
  previewMetroLine,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import { type BuildRuntime, clampCoord, clearDraftState, type TransitDraft } from './build-runtime';
import type {
  StartLineEditResult,
  TransitDraftView,
  TransitTapRejection,
  TransitTapResult,
} from './build-types';
import { getPathDirection } from './rail-crossing-sites';

/** 成环至少要三站：两站之间来回开不用成环。 */
const MIN_LOOP_STOPS = 3;

/** 只公开界面和绘制要读的部分，内容和草稿互不影响。 */
export function viewTransitDraft(rt: BuildRuntime): TransitDraftView | null {
  const draft = rt.transitDraft;
  if (!draft) return null;
  const loop = draft.mode === 'metro' ? rt.metroPreview?.loop === true : draft.loop;
  return { ...draft, stops: [...draft.stops], loop };
}

function createDraft(mode: TransitDraft['mode'], lineId: number | null): TransitDraft {
  return { mode, lineId, stops: [], loop: false, isEditing: true, rejection: null };
}

function lineIdInput(draft: TransitDraft): { readonly lineId?: number } {
  return draft.lineId === null ? {} : { lineId: draft.lineId };
}

function planBusStops(
  rt: BuildRuntime,
  draft: TransitDraft,
  stopTiles: readonly number[],
  loop: boolean,
): BusLinePreview {
  return previewBusLine(
    rt.session.getState(),
    rt.session.getTerrainView(),
    { ...lineIdInput(draft), stopTiles, loop },
    rt.session.getConfig(),
  );
}

/** 按当前的站重算公交线虚影。 */
export function recomputeBusPreview(rt: BuildRuntime): BusLinePreview | null {
  const draft = rt.transitDraft;
  rt.busPreview =
    draft?.mode === 'bus' && draft.stops.length > 0
      ? planBusStops(rt, draft, draft.stops, draft.loop)
      : null;
  return rt.busPreview;
}

/** 相邻两个拐点不在同一个八方向上时，补一个拐点：先走斜的，再走直的。 */
function alignWaypoints(waypoints: readonly GridPoint[]): GridPoint[] {
  return waypoints.flatMap((to, i) => {
    const from = waypoints[i - 1];
    if (!from) return [to];
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const diagonal = Math.min(Math.abs(dx), Math.abs(dy));
    if (diagonal === 0 || Math.abs(dx) === Math.abs(dy)) return [to];
    const bend = { x: from.x + Math.sign(dx) * diagonal, y: from.y + Math.sign(dy) * diagonal };
    return [bend, to];
  });
}

/** 工期按现在就动工算；确认时会重算一次，沿用的在建站剩多久以那时为准。 */
function planMetroStops(
  rt: BuildRuntime,
  draft: TransitDraft,
  stopTiles: readonly number[],
): MetroLinePreview {
  return previewMetroLine(
    rt.session.getState(),
    rt.session.getTerrainView(),
    {
      ...lineIdInput(draft),
      waypoints: alignWaypoints(rt.waypoints),
      stopTiles,
      nowMs: rt.nowMs(),
    },
    rt.session.getConfig(),
  );
}

/** 按当前折线和站重算地铁虚影；线挪走以后，不在线上的站一起去掉。 */
export function recomputeMetroPreview(rt: BuildRuntime): MetroLinePreview | null {
  const draft = rt.transitDraft;
  if (draft?.mode !== 'metro' || rt.waypoints.length === 0) {
    rt.metroPreview = null;
    return null;
  }
  let preview = planMetroStops(rt, draft, draft.stops);
  const strayTiles = new Set(
    preview.invalidStops
      .filter(({ errorCode }) => errorCode === 'NOT_ON_LINE')
      .map(({ tile }) => tile),
  );
  if (draft.stops.some((tile) => strayTiles.has(tile))) {
    draft.stops = draft.stops.filter((tile) => !strayTiles.has(tile));
    preview = planMetroStops(rt, draft, draft.stops);
  }
  rt.metroPreview = preview;
  return preview;
}

/** 重新画一条地铁走向；改线时保留原线路编号。 */
export function startMetroDraft(rt: BuildRuntime): void {
  rt.transitDraft = createDraft('metro', rt.transitDraft?.lineId ?? null);
}

function reject(
  rt: BuildRuntime,
  draft: TransitDraft,
  rejection: TransitTapRejection,
): TransitTapResult {
  draft.rejection = rejection;
  rt.publish();
  return { kind: 'rejected', rejection };
}

/** 这一格有没有路或匝道；路网有改动时先重建，查到的才是最新的。 */
function hasAnyRoad(rt: BuildRuntime, tile: number): boolean {
  const state = rt.session.getState();
  if (state.roadGraphDirty) rebuildRoadGridAndGraph(state, rt.session.getConfig());
  const isOnRamp =
    state.facilities.get(state.facilityGrid[tile] ?? 0)?.kind === 'transport_facility';
  return [state.groundRoadGrid, state.elevatedRoadGrid].some((grid) => grid[tile]) || isOnRamp;
}

/** 试着在末尾加一站；返回拒绝的原因，能加时返回 null。 */
function checkNewBusStop(
  rt: BuildRuntime,
  draft: TransitDraft,
  tile: number,
  startedAt: number,
): TransitTapRejection | null {
  const previousStop = draft.stops[draft.stops.length - 1];
  const plan = planBusStops(rt, draft, [...draft.stops, tile], draft.loop);
  const invalid = plan.invalidStops.find((stop) => stop.tile === tile);
  if (invalid) {
    return { reason: 'invalid_stop', tile, startedAt, stopErrorCode: invalid.errorCode };
  }
  if (previousStop !== undefined && plan.brokenLegs.some((leg) => leg >= draft.stops.length - 1)) {
    return { reason: 'no_route', tile: previousStop, startedAt };
  }
  if (plan.errorCodes.includes('TOO_MANY_STOPS')) {
    return { reason: 'too_many_stops', tile, startedAt };
  }
  return plan.errorCodes.includes('PATH_TOO_LONG')
    ? { reason: 'path_too_long', tile, startedAt }
    : null;
}

function tapPlacedBusStop(draft: TransitDraft, tile: number): TransitTapResult {
  if (tile === draft.stops[0] && draft.stops.length >= MIN_LOOP_STOPS) {
    draft.loop = !draft.loop;
    return { kind: draft.loop ? 'loop_closed' : 'loop_opened' };
  }
  draft.stops = draft.stops.filter((stop) => stop !== tile);
  if (draft.stops.length < MIN_LOOP_STOPS) draft.loop = false;
  return { kind: 'removed' };
}

function tapBusTile(rt: BuildRuntime, tile: number, nowMs: number): TransitTapResult {
  const draft = (rt.transitDraft ??= createDraft('bus', null));
  draft.rejection = null;
  let result: TransitTapResult;
  if (draft.stops.includes(tile)) {
    draft.isEditing = true;
    result = tapPlacedBusStop(draft, tile);
  } else if (!hasAnyRoad(rt, tile)) {
    draft.isEditing = false;
    result = { kind: 'editing_ended' };
  } else {
    draft.isEditing = true;
    const rejection = checkNewBusStop(rt, draft, tile, nowMs);
    if (rejection) return reject(rt, draft, rejection);
    draft.stops = [...draft.stops, tile];
    result = { kind: 'added' };
  }
  recomputeBusPreview(rt);
  rt.publish();
  return result;
}

function covers(rect: FacilityFootprintRect, tile: number): boolean {
  const x = tileXOf(tile, SIM_MAP_SIZE);
  const y = tileYOf(tile, SIM_MAP_SIZE);
  return (
    x >= rect.anchorX &&
    x < rect.anchorX + rect.width &&
    y >= rect.anchorY &&
    y < rect.anchorY + rect.depth
  );
}

/** 删掉玩家加的站；两端的站和交叉处自动加的站由走向决定，删不掉。 */
function removeMetroStop(draft: TransitDraft, rect: FacilityFootprintRect): TransitTapResult {
  const kept = draft.stops.filter((stop) => !covers(rect, stop));
  if (kept.length === draft.stops.length) return { kind: 'ignored' };
  draft.stops = kept;
  return { kind: 'removed' };
}

function tapMetroTile(rt: BuildRuntime, tile: number, nowMs: number): TransitTapResult {
  const draft = rt.transitDraft;
  const preview = rt.metroPreview;
  if (!draft || !preview) return { kind: 'ignored' };
  draft.rejection = null;
  const station = preview.stations.find(({ rect }) => covers(rect, tile));
  let result: TransitTapResult;
  if (station) {
    result = removeMetroStop(draft, station.rect);
  } else if (preview.pathTiles.includes(tile)) {
    const plan = planMetroStops(rt, draft, [...draft.stops, tile]);
    const invalid = plan.invalidStops.find((stop) => stop.tile === tile);
    if (invalid) {
      const { errorCode: stopErrorCode } = invalid;
      return reject(rt, draft, { reason: 'invalid_stop', tile, startedAt: nowMs, stopErrorCode });
    }
    if (plan.errorCodes.includes('TOO_MANY_STOPS')) {
      return reject(rt, draft, { reason: 'too_many_stops', tile, startedAt: nowMs });
    }
    draft.stops = [...draft.stops, tile];
    result = { kind: 'added' };
  } else {
    result = { kind: 'ignored' };
  }
  recomputeMetroPreview(rt);
  rt.publish();
  return result;
}

/** 编辑公交线或地铁线时点一格。 */
export function tapTransitTile(
  rt: BuildRuntime,
  tileX: number,
  tileY: number,
  nowMs: number,
): TransitTapResult {
  const tile = tileIndexOf(clampCoord(tileX), clampCoord(tileY), SIM_MAP_SIZE);
  if (rt.activeTool === 'bus_line') return tapBusTile(rt, tile, nowMs);
  if (rt.activeTool === 'metro_line') return tapMetroTile(rt, tile, nowMs);
  return { kind: 'ignored' };
}

/** 从逐格的走向取出两端和拐点。 */
function extractWaypoints(path: readonly number[]): GridPoint[] {
  return path.flatMap((tile, i) => {
    const before = i === 0 ? undefined : getPathDirection(path, i - 1);
    const after = i === path.length - 1 ? undefined : getPathDirection(path, i);
    const isStraight = before !== undefined && before.dx === after?.dx && before.dy === after.dy;
    return isStraight ? [] : [{ x: tileXOf(tile, SIM_MAP_SIZE), y: tileYOf(tile, SIM_MAP_SIZE) }];
  });
}

/** 带着原线路的站和走向进入编辑。 */
export function startTransitLineEdit(rt: BuildRuntime, lineId: number): StartLineEditResult {
  const line = rt.session.getState().transitLines.get(lineId);
  if (!line) return { ok: false, errorCode: 'LINE_NOT_FOUND' };
  if (line.status !== 'active') return { ok: false, errorCode: 'LINE_BUSY' };
  clearDraftState(rt);
  rt.mode = 'build';
  rt.activeTool = line.mode === 'bus' ? 'bus_line' : 'metro_line';
  const draft = createDraft(line.mode, lineId);
  rt.transitDraft = draft;
  if (line.mode === 'bus') {
    draft.stops = [...line.stops];
    draft.loop = line.loop;
    recomputeBusPreview(rt);
  } else {
    rt.waypoints = extractWaypoints(line.path);
    // 两端的站由走向自动带出，只留中间的；环线首尾是同一站
    draft.stops = line.stops.slice(1, line.loop ? undefined : -1);
    recomputeMetroPreview(rt);
  }
  rt.publish();
  return { ok: true };
}
