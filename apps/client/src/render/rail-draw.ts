/** 画铁轨、平交道口和跨线桥，以及缩小时预画图上铁轨的颜色。 */

import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { RailCrossingSite, StepDirection } from '../game/rail-crossing-sites';
import type { ReadonlyRailRenderItem } from '../game/transport-view';
import type { WorldPoint } from './map-camera';
import {
  measurePath,
  offsetPath,
  samplePath,
  tilesToWorldPath,
  tileWorldOf,
  tracePath,
} from './path-geometry';
import { drawDashedIsoDiamond } from './road-draw-built';
import { chunkIndexOfTile, tileCenterToWorld } from './road-projection';

const RAIL_COLOR = {
  ballast: 0x8c8171,
  ballastEdge: 0x6d6455,
  sleeper: 0x4f3f30,
  steel: 0xdfe5ea,
  crossingBoard: 0x6a5a48,
  stopLine: 0xf4f6f8,
  signPost: 0x3a4149,
  signWhite: 0xffffff,
  signRed: 0xd2473a,
  bridgeWall: 0x77828d,
  bridgeRail: 0xe6edf4,
  bridgeShadow: 0x162b3a,
  highwayDeck: 0x323a42,
  highwayMedian: 0xe89b28,
  constructing: 0xf2c94c,
  demolishing: 0xd2473a,
  baked: 0x7a6248,
} as const;

/** 道床、枕木和两根钢轨的宽度（世界像素）。 */
const BALLAST_WIDTH = 7;
const SLEEPER_LENGTH = 5.6;
const SLEEPER_SPACING = 4;
const RAIL_GAUGE_HALF = 1.5;
/** 跨线桥中间抬多高，桥身多厚。 */
const OVERPASS_LIFT = 7;
const OVERPASS_WALL = 4;
const HIGHWAY_DECK_WIDTH = 14;

/** 铁轨工程的状态：在建或正在拆。 */
export type RailWorkStatus = 'constructing' | 'demolishing';

/** 画枕木和钢轨。 */
function drawTrackDetail(g: Graphics, points: readonly WorldPoint[], alpha = 1): void {
  const path = measurePath(points);
  for (let at = SLEEPER_SPACING / 2; at < path.length; at += SLEEPER_SPACING) {
    const { x, y, angle } = samplePath(path, at);
    const nx = (-Math.sin(angle) * SLEEPER_LENGTH) / 2;
    const ny = (Math.cos(angle) * SLEEPER_LENGTH) / 2;
    g.moveTo(x - nx, y - ny).lineTo(x + nx, y + ny);
  }
  g.stroke({ color: RAIL_COLOR.sleeper, width: 1.3, alpha });
  for (const side of [-RAIL_GAUGE_HALF, RAIL_GAUGE_HALF]) tracePath(g, offsetPath(points, side));
  g.stroke({ color: RAIL_COLOR.steel, width: 0.8, alpha });
}

/** 画一段带道床的铁轨。 */
export function drawTrack(g: Graphics, points: readonly WorldPoint[]): void {
  tracePath(g, points);
  g.stroke({ color: RAIL_COLOR.ballastEdge, width: BALLAST_WIDTH + 1.6, cap: 'round' });
  tracePath(g, points);
  g.stroke({ color: RAIL_COLOR.ballast, width: BALLAST_WIDTH, cap: 'round' });
  drawTrackDetail(g, points);
}

function midpoint(a: WorldPoint, b: WorldPoint): WorldPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** 一条铁轨在某个分块里的部分；跨分块的那一步由两边各画一半。 */
export function drawRailInChunk(
  g: Graphics,
  terrain: TerrainData,
  rail: ReadonlyRailRenderItem,
  chunkIdx: number,
  work: RailWorkStatus | undefined,
): void {
  const points = tilesToWorldPath(terrain, rail.tiles);
  rail.tiles.forEach((tile, i) => {
    const point = points[i];
    if (!point || chunkIndexOfTile(tile) !== chunkIdx) return;
    const before = points[i - 1];
    const after = points[i + 1];
    drawTrack(g, [
      ...(before ? [midpoint(before, point)] : []),
      point,
      ...(after ? [midpoint(point, after)] : []),
    ]);
    if (work) drawDashedIsoDiamond(g, point.x, point.y, RAIL_COLOR[work], 0.9);
  });
}

/** 相交点的世界坐标；带半格时取两格之间。 */
function siteCenterOf(terrain: TerrainData, x: number, y: number): WorldPoint {
  return midpoint(
    tileCenterToWorld(terrain, Math.floor(x), Math.floor(y)),
    tileCenterToWorld(terrain, Math.ceil(x), Math.ceil(y)),
  );
}

/** 从相交点沿一个方向走一格的世界位移；按两边地面的高差算，坡上的道口因此贴着坡面。 */
function groundStepOf(
  terrain: TerrainData,
  { x, y }: RailCrossingSite,
  { dx, dy }: StepDirection,
): WorldPoint {
  const from = siteCenterOf(terrain, x - dx, y - dy);
  const to = siteCenterOf(terrain, x + dx, y + dy);
  return { x: (to.x - from.x) / 2, y: (to.y - from.y) / 2 };
}

function along(center: WorldPoint, ...moves: readonly (readonly [WorldPoint, number])[]) {
  return moves.reduce<WorldPoint>(
    (at, [step, t]) => ({ x: at.x + step.x * t, y: at.y + step.y * t }),
    center,
  );
}

/** 道口旁的红白叉标。 */
function drawCrossingSign(g: Graphics, { x, y }: WorldPoint): void {
  g.rect(x - 0.6, y - 9, 1.2, 9).fill({ color: RAIL_COLOR.signPost });
  g.moveTo(x - 3, y - 11).lineTo(x + 3, y - 7);
  g.moveTo(x + 3, y - 11).lineTo(x - 3, y - 7);
  g.stroke({ color: RAIL_COLOR.signWhite, width: 1.8 });
  g.circle(x, y - 5, 1.2).fill({ color: RAIL_COLOR.signRed });
}

function drawLevelCrossing(
  g: Graphics,
  center: WorldPoint,
  railStep: WorldPoint,
  roadStep: WorldPoint,
): void {
  const corners = [
    along(center, [roadStep, -0.24], [railStep, -0.32]),
    along(center, [roadStep, 0.24], [railStep, -0.32]),
    along(center, [roadStep, 0.24], [railStep, 0.32]),
    along(center, [roadStep, -0.24], [railStep, 0.32]),
  ];
  g.poly(corners.flatMap(({ x, y }) => [x, y])).fill({ color: RAIL_COLOR.crossingBoard });
  const track = [along(center, [railStep, -0.5]), along(center, [railStep, 0.5])];
  for (const side of [-RAIL_GAUGE_HALF, RAIL_GAUGE_HALF]) tracePath(g, offsetPath(track, side));
  g.stroke({ color: RAIL_COLOR.steel, width: 0.9 });
  for (const side of [-0.4, 0.4]) {
    tracePath(g, [
      along(center, [roadStep, side], [railStep, -0.24]),
      along(center, [roadStep, side], [railStep, 0.24]),
    ]);
  }
  g.stroke({ color: RAIL_COLOR.stopLine, width: 1.1 });
  drawCrossingSign(g, along(center, [roadStep, -0.42], [railStep, -0.42]));
  drawCrossingSign(g, along(center, [roadStep, 0.42], [railStep, 0.42]));
}

/** 一方从另一方上面跨过去：两头接地面，中间抬起，下面留影子。 */
function drawOverpass(
  g: Graphics,
  center: WorldPoint,
  step: WorldPoint,
  carries: 'rail' | 'highway',
): void {
  const width = carries === 'rail' ? BALLAST_WIDTH + 2 : HIGHWAY_DECK_WIDTH;
  const lifted = (t: number): WorldPoint => {
    const { x, y } = along(center, [step, t]);
    return { x, y: y - OVERPASS_LIFT };
  };
  const start = along(center, [step, -1]);
  const end = along(center, [step, 1]);
  const deck = [start, lifted(-0.45), lifted(0.45), end];
  tracePath(g, [along(center, [step, -0.6]), along(center, [step, 0.6])]);
  g.stroke({ color: RAIL_COLOR.bridgeShadow, width, alpha: 0.34 });
  tracePath(
    g,
    deck.map(({ x, y }) => ({ x, y: y + OVERPASS_WALL })),
  );
  g.stroke({ color: RAIL_COLOR.bridgeWall, width, join: 'round' });
  tracePath(g, deck);
  const deckColor = carries === 'rail' ? RAIL_COLOR.ballast : RAIL_COLOR.highwayDeck;
  g.stroke({ color: deckColor, width, join: 'round' });
  for (const side of [-width / 2, width / 2]) tracePath(g, offsetPath(deck, side));
  g.stroke({ color: RAIL_COLOR.bridgeRail, width: 1.1 });
  if (carries === 'rail') {
    drawTrackDetail(g, deck);
    return;
  }
  tracePath(g, deck);
  g.stroke({ color: RAIL_COLOR.highwayMedian, width: 1.8 });
}

/** 画一处铁轨和道路相交；地面道路和铁轨都画完以后再画。 */
export function drawRailCrossing(g: Graphics, terrain: TerrainData, site: RailCrossingSite): void {
  const center = siteCenterOf(terrain, site.x, site.y);
  const railStep = groundStepOf(terrain, site, site.railDir);
  const roadStep = groundStepOf(terrain, site, site.roadDir);
  if (site.kind === 'level') drawLevelCrossing(g, center, railStep, roadStep);
  else if (site.kind === 'rail_over') drawOverpass(g, center, railStep, 'rail');
  else drawOverpass(g, center, roadStep, 'highway');
}

/** 铁路虚影上的道口图标：青底白叉。 */
export function drawCrossingBadge(g: Graphics, terrain: TerrainData, tile: number): void {
  const { x, y } = tileWorldOf(terrain, tile, 12);
  g.circle(x, y, 7).fill({ color: 0x1f7f92 }).stroke({ color: 0xffffff, width: 1.6 });
  g.moveTo(x - 3.4, y - 3).lineTo(x + 3.4, y + 3);
  g.moveTo(x + 3.4, y - 3).lineTo(x - 3.4, y + 3);
  g.stroke({ color: 0xffffff, width: 1.8 });
}

/** 铁轨工程的状态，按铁轨编号。 */
export function indexRailWorks(
  snapshot: Pick<ReadonlyRoadRenderSnapshot, 'constructions'>,
): Map<number, RailWorkStatus> {
  return new Map(
    snapshot.constructions.map(({ objectId, kind }) => [
      objectId,
      kind === 'demolish' ? 'demolishing' : 'constructing',
    ]),
  );
}

/** 在道路颜色之外加上铁轨；道口上显示道路。 */
export function withBakedRailColors(
  snapshot: ReadonlyRoadRenderSnapshot,
  roadColorOf: (tileIndex: number) => number,
): (tileIndex: number) => number {
  const { rails } = snapshot.transport.lists;
  if (rails.length === 0) return roadColorOf;
  const railTiles = new Set(rails.flatMap(({ tiles }) => tiles));
  return (tileIndex) => {
    const roadColor = roadColorOf(tileIndex);
    return roadColor < 0 && railTiles.has(tileIndex) ? RAIL_COLOR.baked : roadColor;
  };
}
