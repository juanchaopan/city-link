/** 沿格子画线的草稿：道路、铁路和地铁共用同一套拖动、把手和续画。 */

import {
  findRoundaboutCovering,
  type GridPoint,
  type IntersectionKind,
  previewRailPlan,
  previewRoadPlan,
  type RoadPlanPreview,
  SIM_MAP_SIZE,
  snapToEightDirections,
  tileIndexOf,
} from '@city-link/sim';
import { isPathBuildTool, isRoadBuildTool } from './build-catalog';
import { type BuildRuntime, clampCoord } from './build-runtime';
import { recomputeMetroPreview, startMetroDraft } from './build-transit-draft';
import type {
  PathPreview,
  PathPreviewHandle,
  TogglePreviewIntersectionResult,
} from './build-types';

/** 松手以后折线每个拐点上的把手。 */
export function buildPathHandles(rt: BuildRuntime): PathPreviewHandle[] {
  if (rt.isDrawingStroke || !isPathBuildTool(rt.activeTool)) return [];
  const lastIdx = rt.waypoints.length - 1;
  return rt.waypoints.map((pt, idx) => ({
    handleIdx: idx,
    role: idx === 0 ? 'start' : idx === lastIdx ? 'end' : 'joint',
    x: pt.x,
    y: pt.y,
    tileIndex: tileIndexOf(pt.x, pt.y, SIM_MAP_SIZE),
  }));
}

/** 按当前折线重算道路虚影。 */
export function recomputeRoadPreview(rt: BuildRuntime): RoadPlanPreview | null {
  const { activeTool: grade, waypoints } = rt;
  if (!isRoadBuildTool(grade) || waypoints.length === 0) {
    rt.roadPreview = null;
    return null;
  }
  rt.roadPreview = previewRoadPlan(
    rt.session.getState(),
    rt.session.getTerrainView(),
    {
      grade,
      elevated: grade === 'highway' && rt.highwayElevated,
      waypoints,
      intersectionOverrides: rt.previewIntersectionOverrides,
      interchangeTemplate: rt.interchangeTemplate,
    },
    rt.session.getConfig(),
  );
  return rt.roadPreview;
}

function recomputeRailPreview(rt: BuildRuntime): PathPreview | null {
  const { waypoints } = rt;
  const allowedBorderRailTiles = rt.borderConstraints?.allowedBorderRailTiles;
  rt.railPreview =
    waypoints.length > 0
      ? previewRailPlan(
          rt.session.getState(),
          rt.session.getTerrainView(),
          {
            waypoints,
            ...(allowedBorderRailTiles ? { allowedBorderRailTiles } : {}),
          },
          rt.session.getConfig(),
        )
      : null;
  return rt.railPreview;
}

/** 重算当前画线工具的虚影；不是画线工具时返回 null。 */
export function recomputePathPreview(rt: BuildRuntime): PathPreview | null {
  if (rt.activeTool === 'rail_track') return recomputeRailPreview(rt);
  if (rt.activeTool === 'metro_line') return recomputeMetroPreview(rt);
  return recomputeRoadPreview(rt);
}

/** 正在画的路或铁路穿过环岛占地时，落在占地里的格子；可以修时为空。 */
export function listRoundaboutBlockedTiles({
  roadPreview,
  railPreview,
  session,
}: BuildRuntime): number[] {
  const plan = roadPreview ?? railPreview;
  const isBlocked = plan?.errorCodes.some((code) => code === 'BLOCKED_BY_ROUNDABOUT');
  if (!plan || !isBlocked) return [];
  const state = session.getState();
  return plan.pathTiles.filter((tile) => findRoundaboutCovering(state, tile) !== undefined);
}

function getCurrentPreview(rt: BuildRuntime): PathPreview | null {
  return rt.roadPreview ?? rt.railPreview ?? rt.metroPreview;
}

function publishPath(rt: BuildRuntime): PathPreview | null {
  const preview = recomputePathPreview(rt);
  rt.publish();
  return preview;
}

/** 从一格开始画新的线。 */
export function beginPathStroke(rt: BuildRuntime, x: number, y: number): void {
  rt.isDrawingStroke = true;
  rt.waypoints = [{ x, y }];
  rt.previewIntersectionOverrides = {};
  if (rt.activeTool === 'metro_line') startMetroDraft(rt);
  publishPath(rt);
}

function isSamePoint(a: GridPoint | undefined, b: GridPoint): boolean {
  return a?.x === b.x && a.y === b.y;
}

/** 从固定的一头沿八方向对齐到手指下的格子。 */
function snapFrom(anchor: GridPoint, x: number, y: number): GridPoint {
  const { endX, endY } = snapToEightDirections(anchor.x, anchor.y, x, y, SIM_MAP_SIZE);
  return { x: endX, y: endY };
}

/** 按住拖动时移动线的末端。 */
export function updatePathStroke(rt: BuildRuntime, x: number, y: number): void {
  const [anchor] = rt.waypoints;
  if (!anchor) return;
  const end = snapFrom(anchor, x, y);
  const next = isSamePoint(anchor, end) ? [anchor] : [anchor, end];
  if (next.length === rt.waypoints.length && isSamePoint(rt.waypoints[next.length - 1], end)) {
    return;
  }
  rt.waypoints = next;
  publishPath(rt);
}

/** 地铁拖到另一头正上方就成环，不要求这一段对齐八方向；差的拐点由地铁草稿补上。 */
function isClosingLoop(rt: BuildRuntime, opposite: GridPoint | undefined, to: GridPoint): boolean {
  return rt.activeTool === 'metro_line' && rt.waypoints.length > 2 && isSamePoint(opposite, to);
}

function resolveHandleTarget(rt: BuildRuntime, handleIdx: number, to: GridPoint): GridPoint {
  const { waypoints } = rt;
  const lastIdx = waypoints.length - 1;
  const isEnd = handleIdx === 0 || handleIdx === lastIdx;
  const neighbor = waypoints[handleIdx === 0 ? 1 : handleIdx - 1];
  if (!isEnd || !neighbor) return to;
  const opposite = waypoints[handleIdx === 0 ? lastIdx : 0];
  return isClosingLoop(rt, opposite, to) ? to : snapFrom(neighbor, to.x, to.y);
}

/** 拖动一个把手；两端的把手沿八方向对齐到相邻的拐点。 */
export function dragPathHandle(
  rt: BuildRuntime,
  handleIdx: number,
  tileX: number,
  tileY: number,
): PathPreview | null {
  const current = rt.waypoints[handleIdx];
  if (!isPathBuildTool(rt.activeTool)) return null;
  if (!current) return getCurrentPreview(rt);
  const to = { x: clampCoord(tileX), y: clampCoord(tileY) };
  const target = resolveHandleTarget(rt, handleIdx, to);
  if (isSamePoint(current, target)) return getCurrentPreview(rt);
  rt.waypoints = rt.waypoints.map((pt, idx) => (idx === handleIdx ? target : pt));
  return publishPath(rt);
}

/** 从一头接着画一段。 */
export function appendPathSegment(
  rt: BuildRuntime,
  endpoint: 'start' | 'end',
  tileX: number,
  tileY: number,
): PathPreview | null {
  const { waypoints } = rt;
  const first = waypoints[0];
  const last = waypoints[waypoints.length - 1];
  if (!isPathBuildTool(rt.activeTool) || !first || !last) return null;
  const [anchor, opposite] = endpoint === 'start' ? [first, last] : [last, first];
  const to = { x: clampCoord(tileX), y: clampCoord(tileY) };
  const next = isClosingLoop(rt, opposite, to) ? to : snapFrom(anchor, to.x, to.y);
  if (isSamePoint(anchor, next)) return getCurrentPreview(rt);
  rt.waypoints = endpoint === 'start' ? [next, ...waypoints] : [...waypoints, next];
  rt.isDrawingStroke = false;
  return publishPath(rt);
}

/** 在道路虚影上把一个路口换成另一种；放不下环岛时不换，给出原因。 */
export function togglePreviewIntersection(
  rt: BuildRuntime,
  tileIndex: number,
): TogglePreviewIntersectionResult {
  const item = rt.roadPreview?.intersections.find((inter) => inter.mergedTiles.includes(tileIndex));
  if (!item?.isKindChoosable) return { kind: 'ignored' };
  const { reason } = item.roundaboutSite;
  if (reason) return { kind: 'blocked', siteReason: reason };
  const nextKind: IntersectionKind = item.kind === 'signal' ? 'roundabout' : 'signal';
  rt.previewIntersectionOverrides[item.tileIndex] = nextKind;
  publishPath(rt);
  return { kind: 'changed', nextKind };
}
