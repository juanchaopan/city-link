/** 画高速公路、匝道和立交，以及各图层共用的菱形、工地条纹、拆除虚线和进度环。 */

import type { ObjectStatus } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type {
  ReadonlyConstructionProgress,
  ReadonlyFacilityRenderItem,
  ReadonlyRoadRenderItem,
} from '../game/city-sim-bridge';
import { MAP_SIZE, type WorldPoint } from './map-camera';
import type { RoadEndpointLink } from './road-endpoint-links';
import {
  chunkIndexOfTile,
  ELEVATED_VISUAL_OFFSET_Y,
  isTerrainRiverTile,
  makeIsoDiamondQuad,
  sampleTileHeightInfo,
  tileCenterToWorld,
} from './road-projection';

const ROAD_STYLE = {
  highwayFill: 0x323a42,
  highwayMedian: 0xe89b28,
  highwayLine: 0xf0f4f8,
  elevatedShadow: 0x0e1821,
  elevatedPier: 0x7c8792,
  elevatedGuardrail: 0xdde6f0,
  slopeWallSun: 0x998c74,
  slopeWallShade: 0x6f6350,
  bridgeWall: 0x8b96a1,
  bridgeRail: 0xe6edf4,
  bridgeShadow: 0x162b3a,
  rampGold: 0xe9c46a,
  rampStroke: 0x9c650e,
  hazardYellow: 0xf2c94c,
  hazardBlack: 0x22262a,
  progressTrack: 0x13303d,
  progressRim: 0xd8dee4,
  progressArc: 0xffd94a,
  demolishRed: 0xd2473a,
} as const;

/** 高速公路的路面占一格菱形的比例、路面线宽和两侧边线离中心的距离（世界像素）。 */
const HIGHWAY_SCALE = 0.94;
const HIGHWAY_WIDTH = 14;
const HIGHWAY_EDGE_OFFSET = 5.8;
const HIGHWAY_BRIDGE_LIFT = 4;
const SLOPE_WALL_DEPTH = 5;
const BRIDGE_WALL_DEPTH = 5;
const PROGRESS_RING_RADIUS = 7;
/** 工地条纹比路面窄一圈。 */
const HAZARD_INSET = 0.85;

/** 画高速公路要查的东西。 */
export interface HighwayDrawContext {
  readonly g: Graphics;
  readonly terrain: TerrainData;
  readonly chunkIdx: number;
  /** 有地面普通路的格子，地面高速从上面跨过去。 */
  readonly groundNormalTiles: ReadonlySet<number>;
  readonly endpointLinks: ReadonlyMap<number, readonly RoadEndpointLink[]>;
}

/** 一格高速的地面和路面位置。 */
interface HighwayTile {
  readonly tile: number;
  readonly groundPt: WorldPoint;
  readonly deckPt: WorldPoint;
  readonly isBridgeLike: boolean;
}

/** 绘制通用等距菱形路径并填充/描边。 */
export function traceIsoDiamond(g: Graphics, cx: number, cy: number, scale = 1): void {
  const q = makeIsoDiamondQuad(cx, cy, scale);
  g.moveTo(q.topX, q.topY);
  g.lineTo(q.rightX, q.rightY);
  g.lineTo(q.bottomX, q.bottomY);
  g.lineTo(q.leftX, q.leftY);
  g.closePath();
}

/** 菱形朝镜头的左右两个侧面。 */
function drawDiamondSides(
  g: Graphics,
  { x, y }: WorldPoint,
  depth: number,
  colors: { readonly left: number; readonly right: number },
): void {
  const q = makeIsoDiamondQuad(x, y, HIGHWAY_SCALE);
  g.moveTo(q.leftX, q.leftY);
  g.lineTo(q.bottomX, q.bottomY);
  g.lineTo(q.bottomX, q.bottomY + depth);
  g.lineTo(q.leftX, q.leftY + depth);
  g.closePath();
  g.fill({ color: colors.left });

  g.moveTo(q.bottomX, q.bottomY);
  g.lineTo(q.rightX, q.rightY);
  g.lineTo(q.rightX, q.rightY + depth);
  g.lineTo(q.bottomX, q.bottomY + depth);
  g.closePath();
  g.fill({ color: colors.right });
}

/** 过河桥和跨线桥：下面的影子和桥身侧面。 */
function drawBridgeUnderlay(g: Graphics, { groundPt, deckPt }: HighwayTile): void {
  traceIsoDiamond(g, groundPt.x, groundPt.y + 2, HIGHWAY_SCALE * 0.96);
  g.fill({ color: ROAD_STYLE.bridgeShadow, alpha: 0.32 });
  drawDiamondSides(g, deckPt, BRIDGE_WALL_DEPTH, {
    left: ROAD_STYLE.bridgeWall,
    right: ROAD_STYLE.slopeWallShade,
  });
}

/** 高架的桥墩与地面上的影子。 */
function drawElevatedUnderlay(g: Graphics, { groundPt, deckPt }: HighwayTile): void {
  traceIsoDiamond(g, groundPt.x + 2, groundPt.y + 2, 0.78);
  g.fill({ color: ROAD_STYLE.elevatedShadow, alpha: 0.34 });

  g.rect(groundPt.x - 2, deckPt.y + 4, 4, Math.max(2, groundPt.y - deckPt.y - 4));
  g.fill({ color: ROAD_STYLE.elevatedPier });
}

function resolveHighwayTile(
  { terrain, groundNormalTiles }: HighwayDrawContext,
  { elevated }: ReadonlyRoadRenderItem,
  tile: number,
): HighwayTile {
  const groundPt = tileCenterToWorld(terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE), 0);
  const isBridgeLike =
    isTerrainRiverTile(terrain, tile) || (!elevated && groundNormalTiles.has(tile));
  const bridgeLift = isBridgeLike ? HIGHWAY_BRIDGE_LIFT : 0;
  const lift = elevated ? ELEVATED_VISUAL_OFFSET_Y : bridgeLift;
  return { tile, groundPt, deckPt: { x: groundPt.x, y: groundPt.y - lift }, isBridgeLike };
}

function drawHighwayTile(
  { g, terrain }: HighwayDrawContext,
  { elevated }: ReadonlyRoadRenderItem,
  highwayTile: HighwayTile,
): void {
  const { tile, deckPt, isBridgeLike } = highwayTile;
  const { isFlat } = sampleTileHeightInfo(terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE));
  if (elevated) {
    drawElevatedUnderlay(g, highwayTile);
  } else if (isBridgeLike) {
    drawBridgeUnderlay(g, highwayTile);
  } else if (!isFlat) {
    drawDiamondSides(g, deckPt, SLOPE_WALL_DEPTH, {
      left: ROAD_STYLE.slopeWallSun,
      right: ROAD_STYLE.slopeWallShade,
    });
  }
  traceIsoDiamond(g, deckPt.x, deckPt.y, HIGHWAY_SCALE * 0.92);
  g.fill({ color: ROAD_STYLE.highwayFill });
  if (isBridgeLike) {
    traceIsoDiamond(g, deckPt.x, deckPt.y, HIGHWAY_SCALE * 0.94);
    g.stroke({ color: ROAD_STYLE.bridgeRail, width: 1.1, alpha: 0.9 });
  }
}

/** 中央橙黄隔离带和两侧边线；高架的边线是护栏，更粗更亮。 */
function drawHighwayMarkings(g: Graphics, p0: WorldPoint, p1: WorldPoint, elevated: boolean): void {
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const len = Math.hypot(dx, dy);
  if (len < 0.5) return;
  g.moveTo(p0.x, p0.y);
  g.lineTo(p1.x, p1.y);
  g.stroke({ color: ROAD_STYLE.highwayMedian, width: 1.8 });

  const style = elevated
    ? { color: ROAD_STYLE.elevatedGuardrail, width: 1.5, alpha: 0.95 }
    : { color: ROAD_STYLE.highwayLine, width: 0.9, alpha: 0.7 };
  for (const side of [-HIGHWAY_EDGE_OFFSET, HIGHWAY_EDGE_OFFSET]) {
    const [nx, ny] = [(-dy / len) * side, (dx / len) * side];
    g.moveTo(p0.x + nx, p0.y + ny);
    g.lineTo(p1.x + nx, p1.y + ny);
    g.stroke(style);
  }
}

function drawHighwaySpan(g: Graphics, p0: WorldPoint, p1: WorldPoint, elevated: boolean): void {
  g.moveTo(p0.x, p0.y);
  g.lineTo(p1.x, p1.y);
  g.stroke({
    color: ROAD_STYLE.highwayFill,
    width: HIGHWAY_WIDTH,
    cap: 'round',
    join: 'round',
  });
  drawHighwayMarkings(g, p0, p1, elevated);
}

/** 将一条高速公路在目标分块内的部分画出来；跨分块的一步两边都画。 */
export function drawHighwayInChunk(ctx: HighwayDrawContext, road: ReadonlyRoadRenderItem): void {
  const { g, chunkIdx, endpointLinks } = ctx;
  const isInChunk = (tile: number | undefined): boolean =>
    tile !== undefined && chunkIndexOfTile(tile) === chunkIdx;
  const points = road.tiles.map((tile) => resolveHighwayTile(ctx, road, tile));
  for (const point of points) {
    if (isInChunk(point.tile)) drawHighwayTile(ctx, road, point);
  }
  points.forEach((point, i) => {
    const next = points[i + 1];
    if (next && (isInChunk(point.tile) || isInChunk(next.tile))) {
      drawHighwaySpan(g, point.deckPt, next.deckPt, road.elevated);
    }
  });
  for (const { endpointIdx, neighborTile } of endpointLinks.get(road.id) ?? []) {
    const end = points[endpointIdx];
    if (!end || !isInChunk(end.tile)) continue;
    const { deckPt } = resolveHighwayTile(ctx, road, neighborTile);
    const middle = { x: (end.deckPt.x + deckPt.x) / 2, y: (end.deckPt.y + deckPt.y) / 2 };
    drawHighwaySpan(g, end.deckPt, middle, road.elevated);
  }
  for (const { tile, deckPt } of points) {
    if (isInChunk(tile)) drawRoadWorkTile(g, deckPt, road.status, HIGHWAY_SCALE);
  }
}

/** 在建和换等级的路面盖黄黑斜纹，拆除中的围一圈红虚线，正常的不画；`scale` 是路面占菱形的比例。 */
export function drawRoadWorkTile(
  g: Graphics,
  at: WorldPoint,
  status: ObjectStatus,
  scale: number,
): void {
  if (status === 'constructing' || status === 'upgrading') {
    drawConstructionHazard(g, at, scale * HAZARD_INSET);
  } else if (status === 'demolishing') {
    drawDashedIsoDiamond(g, at.x, at.y, ROAD_STYLE.demolishRed, 0.96);
  }
}

/** 工地的黄黑斜纹。 */
function drawConstructionHazard(g: Graphics, pt: WorldPoint, scale: number): void {
  traceIsoDiamond(g, pt.x, pt.y, scale);
  g.fill({ color: ROAD_STYLE.hazardYellow, alpha: 0.78 });
  const hw = 10 * scale;
  const hh = 5 * scale;
  for (const offset of [-4, 0, 4]) {
    g.moveTo(pt.x - hw * 0.6 + offset, pt.y - hh * 0.4);
    g.lineTo(pt.x + hw * 0.6 + offset, pt.y + hh * 0.4);
    g.stroke({ color: ROAD_STYLE.hazardBlack, width: 2 });
  }
}

/** 绘制工地进度圆环（D7 / D8）。 */
export function drawProgressRing(g: Graphics, cx: number, cy: number, progress: number): void {
  const clamped = Math.max(0, Math.min(1, progress));
  g.circle(cx, cy, PROGRESS_RING_RADIUS);
  g.fill({ color: ROAD_STYLE.progressTrack, alpha: 0.85 });
  g.stroke({ color: ROAD_STYLE.progressRim, width: 1.2, alpha: 0.5 });

  if (clamped > 0.01) {
    const startAngle = -Math.PI / 2;
    const endAngle = startAngle + clamped * Math.PI * 2;
    g.moveTo(cx, cy - PROGRESS_RING_RADIUS + 1.5);
    g.arc(cx, cy, PROGRESS_RING_RADIUS - 1.5, startAngle, endAngle);
    g.stroke({ color: ROAD_STYLE.progressArc, width: 2.2 });
  }
}

/** 绘制虚线等距菱形框（拆除中 / 征收高亮用）。 */
export function drawDashedIsoDiamond(
  g: Graphics,
  cx: number,
  cy: number,
  color: number,
  scale = 0.96,
): void {
  const q = makeIsoDiamondQuad(cx, cy, scale);
  const edges: readonly [number, number, number, number][] = [
    [q.topX, q.topY, q.rightX, q.rightY],
    [q.rightX, q.rightY, q.bottomX, q.bottomY],
    [q.bottomX, q.bottomY, q.leftX, q.leftY],
    [q.leftX, q.leftY, q.topX, q.topY],
  ];
  for (const [x0, y0, x1, y1] of edges) {
    for (const seg of [
      [0.05, 0.42],
      [0.58, 0.95],
    ] as const) {
      g.moveTo(x0 + (x1 - x0) * seg[0], y0 + (y1 - y0) * seg[0]);
      g.lineTo(x0 + (x1 - x0) * seg[1], y0 + (y1 - y0) * seg[1]);
      g.stroke({ color, width: 1.6, alpha: 0.95 });
    }
  }
}

function drawRamp(g: Graphics, { x, y }: WorldPoint, rx: number): void {
  g.ellipse(x, y, rx * 0.65, rx * 0.325);
  g.fill({ color: ROAD_STYLE.highwayFill, alpha: 0.72 });
  g.stroke({ color: ROAD_STYLE.rampGold, width: 2.2 });
}

function drawInterchange(g: Graphics, { x, y }: WorldPoint, rx: number): void {
  const ry = rx * 0.5;
  g.ellipse(x, y, rx * 0.85, ry * 0.85);
  g.fill({ color: ROAD_STYLE.highwayFill, alpha: 0.78 });
  g.stroke({ color: ROAD_STYLE.rampGold, width: 2.6 });
  for (const [ox, oy] of [
    [-rx * 0.35, 0],
    [rx * 0.35, 0],
    [0, -ry * 0.35],
    [0, ry * 0.35],
  ] as const) {
    g.circle(x + ox, y + oy, Math.max(4, ry * 0.28));
    g.stroke({ color: ROAD_STYLE.rampGold, width: 1.5, alpha: 0.85 });
  }
}

/** 绘制已建匝道或立交设施（含金色弧线引道、喇叭/苜蓿叶轮廓与工地态）。 */
export function drawBuiltFacility(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
): void {
  const centerX = fac.anchorX + (fac.width - 1) / 2;
  const centerY = fac.anchorY + (fac.depth - 1) / 2;
  const center = tileCenterToWorld(terrain, Math.round(centerX), Math.round(centerY), 0);
  const rx = Math.max(10, (fac.width + fac.depth) * 4.5);

  if (fac.subtype === 'ramp') {
    drawRamp(g, center, rx);
  } else if (fac.subtype === 'interchange') {
    drawInterchange(g, center, rx);
  } else {
    traceIsoDiamond(g, center.x, center.y, Math.max(1, fac.width * 0.6));
    g.fill({ color: ROAD_STYLE.rampGold, alpha: 0.4 });
    g.stroke({ color: ROAD_STYLE.rampStroke, width: 1.5 });
  }

  if (fac.status === 'constructing' || fac.status === 'upgrading') {
    drawConstructionHazard(g, center, 1.1);
  } else if (fac.status === 'demolishing') {
    drawDashedIsoDiamond(g, center.x, center.y, ROAD_STYLE.demolishRed, 1.2);
  }
}

/** 计算一条工地（道路或设施）中心世界坐标用于绘制进度环。 */
export function resolveConstructionCenterWorld(
  terrain: TerrainData,
  construction: ReadonlyConstructionProgress,
  roadsById: ReadonlyMap<number, ReadonlyRoadRenderItem>,
  facilitiesById: ReadonlyMap<number, ReadonlyFacilityRenderItem>,
): WorldPoint | null {
  const road = roadsById.get(construction.objectId);
  if (road && road.tiles.length > 0) {
    const midTile = road.tiles[Math.floor(road.tiles.length / 2)] ?? 0;
    const lift = road.elevated ? ELEVATED_VISUAL_OFFSET_Y : 0;
    return tileCenterToWorld(terrain, midTile % MAP_SIZE, Math.floor(midTile / MAP_SIZE), lift);
  }
  const fac = facilitiesById.get(construction.objectId);
  if (fac) {
    return tileCenterToWorld(
      terrain,
      fac.anchorX + Math.floor(fac.width / 2),
      fac.anchorY + Math.floor(fac.depth / 2),
      0,
    );
  }
  return null;
}
