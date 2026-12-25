/** 标线：中心线、车道线、斑马线和停车线。每格只画自己那一段，别处的路怎么改都不会挪动这里的虚线。 */

import {
  buildStrip,
  measureSurfacePath,
  type PathRange,
  type SurfacePath,
  type SurfacePolygon,
} from './plane-geometry';
import type { RoadApproach, RoadPlan } from './road-approach';
import { pointAlong, traceThroughNode } from './road-center-line';
import type { RoadLeg, RoadNode } from './road-network';
import { DASH_PERIOD, ROAD_SECTION, type RoadKind, STOP_LINE_WIDTH } from './road-spec';

/** 两车道的中心虚线、四车道的中间双实线和同向车道之间的虚线：离路中心多远、多宽。 */
const CENTER_DASH_WIDTH = 0.022;
const DOUBLE_LINE_OFFSET = 0.02;
const DOUBLE_LINE_WIDTH = 0.016;
const LANE_DASH_OFFSET = 0.17;
const LANE_DASH_WIDTH = 0.018;
/** 被停车线截得比这还短的虚线不画，免得剩一个小点；实线多短都画，才接得上下一格。 */
const MIN_DASH_LENGTH = 0.04;
/** 停车线的两端离车道边和路中心各留一点。 */
const STOP_LINE_INSET = 0.015;

/** 要画标线的一段路中心线；虚线从 `start` 起按 `period` 的长度分段，每段中间一半是线。 */
interface MarkedStretch {
  readonly path: SurfacePath;
  readonly kind: RoadKind;
  readonly window: PathRange;
  readonly start: number;
  readonly period: number;
}

function around(center: number, width: number): PathRange {
  return [center - width / 2, center + width / 2];
}

function buildDashes(
  { path, window: [from, to], start, period }: MarkedStretch,
  lateral: PathRange,
): SurfacePolygon[] {
  const dashes: SurfacePolygon[] = [];
  const firstIndex = Math.floor((from - start) / period);
  for (let at = start + (firstIndex + 0.25) * period; at < to; at += period) {
    const range: PathRange = [Math.max(from, at), Math.min(to, at + period / 2)];
    if (range[1] - range[0] >= MIN_DASH_LENGTH) dashes.push(buildStrip(path, range, lateral));
  }
  return dashes;
}

function buildLaneLines(stretch: MarkedStretch): SurfacePolygon[] {
  const { path, kind, window } = stretch;
  if (window[1] <= window[0]) return [];
  if (kind === 'two_lane') return buildDashes(stretch, around(0, CENTER_DASH_WIDTH));
  return [-1, 1].flatMap((side) => [
    buildStrip(path, window, around(side * DOUBLE_LINE_OFFSET, DOUBLE_LINE_WIDTH)),
    ...buildDashes(stretch, around(side * LANE_DASH_OFFSET, LANE_DASH_WIDTH)),
  ]);
}

/** 整数个周期正好铺满一格，两头各留半个空，和相邻的格接起来间隔不变。 */
function fitPeriod(length: number): number {
  return length / Math.max(1, Math.round(length / DASH_PERIOD));
}

/** 从一格中心到腿的中点；路口和断头用这一段，虚线的分段和直路一样。 */
function markHalfLeg(leg: RoadLeg, window: PathRange): SurfacePolygon[] {
  const half = leg.length / 2;
  const path = measureSurfacePath([leg.from, pointAlong(leg, half)]);
  const period = fitPeriod(leg.length);
  return buildLaneLines({ path, kind: leg.kind, window, start: -half, period });
}

/** 直路和弯道的一格，从一条腿的中点到另一条腿的中点；两头等级不同时在中间换画法。 */
function markThroughNode(
  entry: RoadLeg,
  exit: RoadLeg,
  markStarts: RoadPlan['markStarts'],
): SurfacePolygon[] {
  const path = measureSurfacePath(traceThroughNode(entry, exit));
  const from = markStarts.get(entry) ?? 0;
  const to = path.length - (markStarts.get(exit) ?? 0);
  const stretch = { path, start: 0, period: fitPeriod(path.length) };
  if (entry.kind === exit.kind) {
    return buildLaneLines({ ...stretch, kind: entry.kind, window: [from, to] });
  }
  const middle = path.length / 2 + (entry.length - exit.length) / 4;
  return [
    ...buildLaneLines({ ...stretch, kind: entry.kind, window: [from, Math.min(to, middle)] }),
    ...buildLaneLines({ ...stretch, kind: exit.kind, window: [Math.max(from, middle), to] }),
  ];
}

/** 斑马线的白条横着排满车道，条和空一样宽；放不下斑马线的进路没有。 */
export function buildCrossing({ leg, path, crossing }: RoadApproach): SurfacePolygon[] {
  if (!crossing) return [];
  const { deckHalf, crossingBars } = ROAD_SECTION[leg.kind];
  const pitch = (deckHalf * 2) / crossingBars;
  return Array.from({ length: crossingBars }, (_, i) =>
    buildStrip(path, crossing, around(-deckHalf + pitch * (i + 0.5), pitch / 2)),
  );
}

/** 停车线只画在朝路口开的那一半。 */
export function buildStopLine({ leg, path, stop }: RoadApproach): SurfacePolygon {
  const { deckHalf } = ROAD_SECTION[leg.kind];
  return buildStrip(path, around(stop, STOP_LINE_WIDTH), [
    -deckHalf + STOP_LINE_INSET,
    -STOP_LINE_INSET,
  ]);
}

/** 路口里面没有标线，只有每条进路上的。 */
function markJunctionNode({ legs }: RoadNode, plan: RoadPlan): SurfacePolygon[] {
  return legs.flatMap((leg) => {
    const approach = plan.approaches.get(leg);
    if (!approach) return [];
    return [
      ...markHalfLeg(leg, [plan.markStarts.get(leg) ?? 0, leg.length / 2]),
      ...buildCrossing(approach),
      buildStopLine(approach),
    ];
  });
}

/** 一格上的全部标线；合并路口的连接段上没有。 */
export function buildNodeMarkings(node: RoadNode, plan: RoadPlan): SurfacePolygon[] {
  if (node.junction) return markJunctionNode(node, plan);
  const [entry, exit] = node.legs;
  if (!entry || plan.network.innerLegs.has(entry)) return [];
  if (exit) return markThroughNode(entry, exit, plan.markStarts);
  return markHalfLeg(entry, [0, entry.length / 2 - (plan.markStarts.get(entry) ?? 0)]);
}
