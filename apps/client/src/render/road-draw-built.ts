import type { RoadGrade } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type {
  ReadonlyConstructionProgress,
  ReadonlyFacilityRenderItem,
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderItem,
} from '../game/city-sim-bridge';
import { MAP_SIZE, type WorldPoint } from './map-camera';
import {
  ELEVATED_VISUAL_OFFSET_Y,
  isTerrainRiverTile,
  makeIsoDiamondQuad,
  sampleTileHeightInfo,
  tileCenterToWorld,
} from './road-projection';

const ROAD_STYLE = {
  twoLaneFill: 0x4b535c,
  twoLaneEdge: 0x68727d,
  twoLaneLine: 0xf2f4f7,
  fourLaneFill: 0x3d454e,
  fourLaneYellow: 0xf2be3c,
  fourLaneWhite: 0xe8edf2,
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
  intersectionApron: 0x454e57,
  signalBody: 0x1e242b,
  signalRed: 0xe74c3c,
  signalYellow: 0xf2c94c,
  signalGreen: 0x3fa75a,
  roundaboutIsland: 0x52a658,
  roundaboutRing: 0xd8dee4,
  rampGold: 0xe9c46a,
  rampStroke: 0x9c650e,
  hazardYellow: 0xf2c94c,
  hazardBlack: 0x22262a,
  progressTrack: 0x13303d,
  progressArc: 0xffd94a,
  demolishRed: 0xd2473a,
} as const;

const SLOPE_WALL_DEPTH = 5;
const BRIDGE_WALL_DEPTH = 5;
const PROGRESS_RING_RADIUS = 7;
const MAP_TILE_COUNT = MAP_SIZE * MAP_SIZE;

/** 同层共线相邻端点衔接目标（消除换级/拆段衔接处的视觉断缝）。 */
export interface AbuttingRoadEndpointLink {
  readonly endpointIdx: number;
  readonly neighborTile: number;
}

interface RoadEndpointRecord {
  readonly roadId: number;
  readonly endpointIdx: number;
  readonly tile: number;
  readonly layer: number;
  readonly dx: number;
  readonly dy: number;
  readonly isSingle: boolean;
}

function roadRenderLayerOf(road: ReadonlyRoadRenderItem): number {
  if (road.grade !== 'highway') return 0;
  return road.elevated ? 2 : 1;
}

function pushEndpointRecord(
  byLayerTile: Map<number, RoadEndpointRecord[]>,
  rec: RoadEndpointRecord,
): void {
  const key = rec.layer * MAP_TILE_COUNT + rec.tile;
  const list = byLayerTile.get(key);
  if (list) list.push(rec);
  else byLayerTile.set(key, [rec]);
}

function addRoadSegmentEndpoints(
  road: ReadonlyRoadRenderItem,
  byLayerTile: Map<number, RoadEndpointRecord[]>,
  all: RoadEndpointRecord[],
): void {
  const cnt = road.tiles.length;
  if (cnt === 0) return;
  const layer = roadRenderLayerOf(road);
  const first = road.tiles[0] ?? 0;
  if (cnt === 1) {
    const rec: RoadEndpointRecord = {
      roadId: road.id,
      endpointIdx: 0,
      tile: first,
      layer,
      dx: 0,
      dy: 0,
      isSingle: true,
    };
    all.push(rec);
    pushEndpointRecord(byLayerTile, rec);
    return;
  }
  const second = road.tiles[1] ?? first;
  const last = road.tiles[cnt - 1] ?? first;
  const prevLast = road.tiles[cnt - 2] ?? last;
  const startRec: RoadEndpointRecord = {
    roadId: road.id,
    endpointIdx: 0,
    tile: first,
    layer,
    dx: (first % MAP_SIZE) - (second % MAP_SIZE),
    dy: Math.floor(first / MAP_SIZE) - Math.floor(second / MAP_SIZE),
    isSingle: false,
  };
  const endRec: RoadEndpointRecord = {
    roadId: road.id,
    endpointIdx: cnt - 1,
    tile: last,
    layer,
    dx: (last % MAP_SIZE) - (prevLast % MAP_SIZE),
    dy: Math.floor(last / MAP_SIZE) - Math.floor(prevLast / MAP_SIZE),
    isSingle: false,
  };
  all.push(startRec, endRec);
  pushEndpointRecord(byLayerTile, startRec);
  pushEndpointRecord(byLayerTile, endRec);
}

function collectRoadEndpoints(roads: readonly ReadonlyRoadRenderItem[]): {
  byLayerTile: Map<number, RoadEndpointRecord[]>;
  all: RoadEndpointRecord[];
} {
  const byLayerTile = new Map<number, RoadEndpointRecord[]>();
  const all: RoadEndpointRecord[] = [];
  for (const road of roads) {
    addRoadSegmentEndpoints(road, byLayerTile, all);
  }
  return { byLayerTile, all };
}

function appendUniqueAbuttingLink(
  out: Map<number, AbuttingRoadEndpointLink[]>,
  roadId: number,
  link: AbuttingRoadEndpointLink,
): void {
  let list = out.get(roadId);
  if (!list) {
    list = [];
    out.set(roadId, list);
  }
  if (
    !list.some(
      (item) => item.endpointIdx === link.endpointIdx && item.neighborTile === link.neighborTile,
    )
  ) {
    list.push(link);
  }
}

function linkEndpointWithAlignedNeighbors(
  epA: RoadEndpointRecord,
  neighbors: readonly RoadEndpointRecord[],
  out: Map<number, AbuttingRoadEndpointLink[]>,
): void {
  for (const epB of neighbors) {
    if (epB.roadId === epA.roadId) continue;
    if (!epB.isSingle && (epB.dx !== -epA.dx || epB.dy !== -epA.dy)) continue;
    appendUniqueAbuttingLink(out, epA.roadId, {
      endpointIdx: epA.endpointIdx,
      neighborTile: epB.tile,
    });
    appendUniqueAbuttingLink(out, epB.roadId, {
      endpointIdx: epB.endpointIdx,
      neighborTile: epA.tile,
    });
  }
}

/** 扫描快照内全部同层道路段，建立共线对准的 8 邻接端点衔接索引（绝不误连平行相邻道路）。 */
export function buildAbuttingRoadEndpointMap(
  roads: readonly ReadonlyRoadRenderItem[],
): Map<number, readonly AbuttingRoadEndpointLink[]> {
  const out = new Map<number, AbuttingRoadEndpointLink[]>();
  const { byLayerTile, all } = collectRoadEndpoints(roads);
  for (const epA of all) {
    if (epA.isSingle) continue;
    const nx = (epA.tile % MAP_SIZE) + epA.dx;
    const ny = Math.floor(epA.tile / MAP_SIZE) + epA.dy;
    if (nx < 0 || ny < 0 || nx >= MAP_SIZE || ny >= MAP_SIZE) continue;
    const neighbors = byLayerTile.get(epA.layer * MAP_TILE_COUNT + ny * MAP_SIZE + nx);
    if (neighbors) {
      linkEndpointWithAlignedNeighbors(epA, neighbors, out);
    }
  }
  return out;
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

/** 绘制斜坡挡墙/填方侧壁（在路基菱形下方画双面斜坡基座）。 */
function drawSlopeEmbankment(g: Graphics, cx: number, cy: number, scale: number): void {
  const q = makeIsoDiamondQuad(cx, cy, scale);
  g.moveTo(q.leftX, q.leftY);
  g.lineTo(q.bottomX, q.bottomY);
  g.lineTo(q.bottomX, q.bottomY + SLOPE_WALL_DEPTH);
  g.lineTo(q.leftX, q.leftY + SLOPE_WALL_DEPTH);
  g.closePath();
  g.fill({ color: ROAD_STYLE.slopeWallSun });

  g.moveTo(q.bottomX, q.bottomY);
  g.lineTo(q.rightX, q.rightY);
  g.lineTo(q.rightX, q.rightY + SLOPE_WALL_DEPTH);
  g.lineTo(q.bottomX, q.bottomY + SLOPE_WALL_DEPTH);
  g.closePath();
  g.fill({ color: ROAD_STYLE.slopeWallShade });
}

/** 绘制过河桥/跨线桥的水面阴影、桥身侧壁与双侧护栏。 */
function drawBridgeDeckUnderlay(
  g: Graphics,
  groundPt: WorldPoint,
  deckPt: WorldPoint,
  scale: number,
): void {
  traceIsoDiamond(g, groundPt.x, groundPt.y + 2, scale * 0.96);
  g.fill({ color: ROAD_STYLE.bridgeShadow, alpha: 0.32 });

  const q = makeIsoDiamondQuad(deckPt.x, deckPt.y, scale);
  g.moveTo(q.leftX, q.leftY);
  g.lineTo(q.bottomX, q.bottomY);
  g.lineTo(q.bottomX, q.bottomY + BRIDGE_WALL_DEPTH);
  g.lineTo(q.leftX, q.leftY + BRIDGE_WALL_DEPTH);
  g.closePath();
  g.fill({ color: ROAD_STYLE.bridgeWall });

  g.moveTo(q.bottomX, q.bottomY);
  g.lineTo(q.rightX, q.rightY);
  g.lineTo(q.rightX, q.rightY + BRIDGE_WALL_DEPTH);
  g.lineTo(q.bottomX, q.bottomY + BRIDGE_WALL_DEPTH);
  g.closePath();
  g.fill({ color: ROAD_STYLE.slopeWallShade });
}

/** 绘制高架高速桥墩与地面投影阴影。 */
function drawElevatedShadowAndPier(g: Graphics, groundPt: WorldPoint, deckPt: WorldPoint): void {
  traceIsoDiamond(g, groundPt.x + 2, groundPt.y + 2, 0.78);
  g.fill({ color: ROAD_STYLE.elevatedShadow, alpha: 0.34 });

  g.rect(groundPt.x - 2, deckPt.y + 4, 4, Math.max(2, groundPt.y - deckPt.y - 4));
  g.fill({ color: ROAD_STYLE.elevatedPier });
}

function roadWidthByGrade(grade: RoadGrade): number {
  if (grade === 'highway') return 14;
  return grade === 'four_lane' ? 10 : 6.5;
}

function roadDeckScaleByGrade(grade: RoadGrade): number {
  if (grade === 'highway') return 0.94;
  return grade === 'four_lane' ? 0.82 : 0.68;
}

function roadFillByGrade(grade: RoadGrade): number {
  if (grade === 'highway') return ROAD_STYLE.highwayFill;
  return grade === 'four_lane' ? ROAD_STYLE.fourLaneFill : ROAD_STYLE.twoLaneFill;
}

function drawRoadMarkings(
  g: Graphics,
  p0: WorldPoint,
  p1: WorldPoint,
  grade: RoadGrade,
  elevated: boolean,
): void {
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const len = Math.hypot(dx, dy);
  if (len < 0.5) return;
  const nx = -dy / len;
  const ny = dx / len;

  if (grade === 'two_lane') {
    g.moveTo(p0.x + dx * 0.2, p0.y + dy * 0.2);
    g.lineTo(p0.x + dx * 0.8, p0.y + dy * 0.8);
    g.stroke({ color: ROAD_STYLE.twoLaneLine, width: 1, alpha: 0.9 });
    return;
  }

  if (grade === 'four_lane') {
    for (const side of [-0.9, 0.9]) {
      g.moveTo(p0.x + nx * side, p0.y + ny * side);
      g.lineTo(p1.x + nx * side, p1.y + ny * side);
      g.stroke({ color: ROAD_STYLE.fourLaneYellow, width: 0.9 });
    }
    for (const side of [-3.2, 3.2]) {
      g.moveTo(p0.x + dx * 0.2 + nx * side, p0.y + dy * 0.2 + ny * side);
      g.lineTo(p0.x + dx * 0.8 + nx * side, p0.y + dy * 0.8 + ny * side);
      g.stroke({ color: ROAD_STYLE.fourLaneWhite, width: 0.7, alpha: 0.75 });
    }
    return;
  }

  // 高速公路：中央橙黄隔离带 + 双侧车道线 + 高架护栏高光边
  g.moveTo(p0.x, p0.y);
  g.lineTo(p1.x, p1.y);
  g.stroke({ color: ROAD_STYLE.highwayMedian, width: 1.8 });

  const edgeColor = elevated ? ROAD_STYLE.elevatedGuardrail : ROAD_STYLE.highwayLine;
  const edgeWidth = elevated ? 1.5 : 0.9;
  for (const side of [-5.8, 5.8]) {
    g.moveTo(p0.x + nx * side, p0.y + ny * side);
    g.lineTo(p1.x + nx * side, p1.y + ny * side);
    g.stroke({ color: edgeColor, width: edgeWidth, alpha: elevated ? 0.95 : 0.7 });
  }
}

/** 在指定分块 Graphics 中绘制工地黄黑斜纹。 */
function drawConstructionHazardTile(g: Graphics, pt: WorldPoint, scale: number): void {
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
  g.stroke({ color: ROAD_STYLE.roundaboutRing, width: 1.2, alpha: 0.5 });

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

/** 判断某格是否为跨线桥（普通路与地面高速交叉处）。 */
function isOverpassTile(
  road: ReadonlyRoadRenderItem,
  tile: number,
  groundNormalSet: ReadonlySet<number>,
  groundHighwaySet: ReadonlySet<number>,
): boolean {
  if (road.elevated) return false;
  if (road.grade === 'highway') return groundNormalSet.has(tile);
  return groundHighwaySet.has(tile);
}

function drawRoadTileBase(ctx: {
  readonly g: Graphics;
  readonly terrain: TerrainData;
  readonly road: ReadonlyRoadRenderItem;
  readonly tile: number;
  readonly groundPt: WorldPoint;
  readonly deckPt: WorldPoint;
  readonly isBridgeLike: boolean;
  readonly scale: number;
  readonly fillColor: number;
}): void {
  const { g, terrain, road, tile, groundPt, deckPt, isBridgeLike, scale, fillColor } = ctx;
  const hInfo = sampleTileHeightInfo(terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE));
  if (road.elevated) {
    drawElevatedShadowAndPier(g, groundPt, deckPt);
  } else if (isBridgeLike) {
    drawBridgeDeckUnderlay(g, groundPt, deckPt, scale);
  } else if (!hInfo.isFlat) {
    drawSlopeEmbankment(g, deckPt.x, deckPt.y, scale);
  }
  traceIsoDiamond(g, deckPt.x, deckPt.y, scale * 0.92);
  g.fill({ color: fillColor });
  if (isBridgeLike) {
    traceIsoDiamond(g, deckPt.x, deckPt.y, scale * 0.94);
    g.stroke({ color: ROAD_STYLE.bridgeRail, width: 1.1, alpha: 0.9 });
  }
}

function resolveRoadTileDeckPoint(
  terrain: TerrainData,
  road: ReadonlyRoadRenderItem,
  tile: number,
  groundNormalSet: ReadonlySet<number>,
  groundHighwaySet: ReadonlySet<number>,
): { groundPt: WorldPoint; deckPt: WorldPoint; isBridgeLike: boolean } {
  const groundPt = tileCenterToWorld(terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE), 0);
  const isBridgeLike =
    isTerrainRiverTile(terrain, tile) ||
    isOverpassTile(road, tile, groundNormalSet, groundHighwaySet);
  const lift = road.elevated ? ELEVATED_VISUAL_OFFSET_Y : isBridgeLike ? 4 : 0;
  const deckPt = lift > 0 ? { x: groundPt.x, y: groundPt.y - lift } : groundPt;
  return { groundPt, deckPt, isBridgeLike };
}

/** 将一条已建/在建/拆除中道路段在目标分块内的部分绘制到分块 Graphics。 */
export function drawBuiltRoadSegmentInChunk(ctx: {
  readonly g: Graphics;
  readonly terrain: TerrainData;
  readonly road: ReadonlyRoadRenderItem;
  readonly chunkTiles: ReadonlySet<number>;
  readonly groundNormalSet: ReadonlySet<number>;
  readonly groundHighwaySet: ReadonlySet<number>;
  readonly abuttingLinks?: readonly AbuttingRoadEndpointLink[];
}): void {
  const { g, terrain, road, chunkTiles, groundNormalSet, groundHighwaySet, abuttingLinks } = ctx;
  const scale = roadDeckScaleByGrade(road.grade);
  const width = roadWidthByGrade(road.grade);
  const fillColor = roadFillByGrade(road.grade);
  const isSite = road.status === 'constructing' || road.status === 'upgrading';
  const isDemolishing = road.status === 'demolishing';

  const points: WorldPoint[] = [];
  for (const tile of road.tiles) {
    const { groundPt, deckPt, isBridgeLike } = resolveRoadTileDeckPoint(
      terrain,
      road,
      tile,
      groundNormalSet,
      groundHighwaySet,
    );
    points.push(deckPt);

    if (chunkTiles.has(tile)) {
      drawRoadTileBase({
        g,
        terrain,
        road,
        tile,
        groundPt,
        deckPt,
        isBridgeLike,
        scale,
        fillColor,
      });
    }
  }

  drawBuiltRoadLinks({
    g,
    terrain,
    road,
    points,
    chunkTiles,
    groundNormalSet,
    groundHighwaySet,
    abuttingLinks,
    width,
    fillColor,
  });
  drawBuiltRoadStatusOverlay({ g, road, points, chunkTiles, scale, isSite, isDemolishing });
}

function drawRoadStrokeSpan(
  g: Graphics,
  p0: WorldPoint,
  p1: WorldPoint,
  road: ReadonlyRoadRenderItem,
  style: { width: number; fillColor: number },
): void {
  g.moveTo(p0.x, p0.y);
  g.lineTo(p1.x, p1.y);
  g.stroke({ color: style.fillColor, width: style.width, cap: 'round', join: 'round' });
  drawRoadMarkings(g, p0, p1, road.grade, road.elevated);
}

function drawAbuttingRoadLinkStubs(ctx: {
  readonly g: Graphics;
  readonly terrain: TerrainData;
  readonly road: ReadonlyRoadRenderItem;
  readonly points: readonly WorldPoint[];
  readonly chunkTiles: ReadonlySet<number>;
  readonly groundNormalSet: ReadonlySet<number>;
  readonly groundHighwaySet: ReadonlySet<number>;
  readonly abuttingLinks: readonly AbuttingRoadEndpointLink[];
  readonly style: { width: number; fillColor: number };
}): void {
  const {
    g,
    terrain,
    road,
    points,
    chunkTiles,
    groundNormalSet,
    groundHighwaySet,
    abuttingLinks,
    style,
  } = ctx;
  for (const link of abuttingLinks) {
    const t0 = road.tiles[link.endpointIdx] ?? -1;
    const p0 = points[link.endpointIdx];
    if (!p0 || !chunkTiles.has(t0)) continue;
    const { deckPt: pNeighbor } = resolveRoadTileDeckPoint(
      terrain,
      road,
      link.neighborTile,
      groundNormalSet,
      groundHighwaySet,
    );
    const pMid: WorldPoint = { x: (p0.x + pNeighbor.x) * 0.5, y: (p0.y + pNeighbor.y) * 0.5 };
    drawRoadStrokeSpan(g, p0, pMid, road, style);
  }
}

function drawBuiltRoadLinks(ctx: {
  readonly g: Graphics;
  readonly terrain: TerrainData;
  readonly road: ReadonlyRoadRenderItem;
  readonly points: readonly WorldPoint[];
  readonly chunkTiles: ReadonlySet<number>;
  readonly groundNormalSet: ReadonlySet<number>;
  readonly groundHighwaySet: ReadonlySet<number>;
  readonly abuttingLinks?: readonly AbuttingRoadEndpointLink[];
  readonly width: number;
  readonly fillColor: number;
}): void {
  const { g, road, points, chunkTiles, abuttingLinks, width, fillColor } = ctx;
  const style = { width, fillColor };
  for (let i = 0; i + 1 < points.length; i += 1) {
    const t0 = road.tiles[i] ?? -1;
    const t1 = road.tiles[i + 1] ?? -1;
    if (!chunkTiles.has(t0) && !chunkTiles.has(t1)) continue;
    const p0 = points[i];
    const p1 = points[i + 1];
    if (!p0 || !p1) continue;
    drawRoadStrokeSpan(g, p0, p1, road, style);
  }
  if (abuttingLinks && abuttingLinks.length > 0) {
    drawAbuttingRoadLinkStubs({ ...ctx, abuttingLinks, style });
  }
}

function drawBuiltRoadStatusOverlay(ctx: {
  readonly g: Graphics;
  readonly road: ReadonlyRoadRenderItem;
  readonly points: readonly WorldPoint[];
  readonly chunkTiles: ReadonlySet<number>;
  readonly scale: number;
  readonly isSite: boolean;
  readonly isDemolishing: boolean;
}): void {
  const { g, road, points, chunkTiles, scale, isSite, isDemolishing } = ctx;
  if (!isSite && !isDemolishing) return;
  for (let i = 0; i < points.length; i += 1) {
    const tile = road.tiles[i] ?? -1;
    const pt = points[i];
    if (!pt || !chunkTiles.has(tile)) continue;
    if (isSite) drawConstructionHazardTile(g, pt, scale * 0.85);
    if (isDemolishing) drawDashedIsoDiamond(g, pt.x, pt.y, ROAD_STYLE.demolishRed, 0.96);
  }
}

/** 绘制已建路口：平地交叉铺装 + 红绿灯标或环岛绿化岛心。 */
export function drawBuiltIntersection(
  g: Graphics,
  terrain: TerrainData,
  inter: ReadonlyIntersectionRenderItem,
): void {
  const pt = tileCenterToWorld(terrain, inter.x, inter.y, 0);
  traceIsoDiamond(g, pt.x, pt.y, 0.9);
  g.fill({ color: ROAD_STYLE.intersectionApron });

  if (inter.kind === 'roundabout') {
    g.circle(pt.x, pt.y, 5.2);
    g.fill({ color: ROAD_STYLE.roundaboutIsland });
    g.stroke({ color: ROAD_STYLE.roundaboutRing, width: 1.5 });
    return;
  }

  // 红绿灯信号标
  g.roundRect(pt.x - 2.5, pt.y - 8, 5, 9, 1.5);
  g.fill({ color: ROAD_STYLE.signalBody });
  g.circle(pt.x, pt.y - 6, 1.1).fill({ color: ROAD_STYLE.signalRed });
  g.circle(pt.x, pt.y - 3.5, 1.1).fill({ color: ROAD_STYLE.signalYellow });
  g.circle(pt.x, pt.y - 1, 1.1).fill({ color: ROAD_STYLE.signalGreen });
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
  const ry = rx * 0.5;

  if (fac.subtype === 'ramp') {
    g.ellipse(center.x, center.y, rx * 0.65, ry * 0.65);
    g.fill({ color: ROAD_STYLE.highwayFill, alpha: 0.72 });
    g.stroke({ color: ROAD_STYLE.rampGold, width: 2.2 });
  } else if (fac.subtype === 'interchange') {
    g.ellipse(center.x, center.y, rx * 0.85, ry * 0.85);
    g.fill({ color: ROAD_STYLE.highwayFill, alpha: 0.78 });
    g.stroke({ color: ROAD_STYLE.rampGold, width: 2.6 });
    for (const [ox, oy] of [
      [-rx * 0.35, 0],
      [rx * 0.35, 0],
      [0, -ry * 0.35],
      [0, ry * 0.35],
    ] as const) {
      g.circle(center.x + ox, center.y + oy, Math.max(4, ry * 0.28));
      g.stroke({ color: ROAD_STYLE.rampGold, width: 1.5, alpha: 0.85 });
    }
  } else {
    traceIsoDiamond(g, center.x, center.y, Math.max(1, fac.width * 0.6));
    g.fill({ color: ROAD_STYLE.rampGold, alpha: 0.4 });
    g.stroke({ color: ROAD_STYLE.rampStroke, width: 1.5 });
  }

  if (fac.status === 'constructing' || fac.status === 'upgrading') {
    drawConstructionHazardTile(g, center, 1.1);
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
