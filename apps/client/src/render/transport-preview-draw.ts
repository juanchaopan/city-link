/** 铁路、车站、公交线和地铁线没确认时的虚影（D11、D13、D14）。 */

import {
  type BusLinePreview,
  getTransitLineColorIndex,
  type MetroLinePreview,
  type RailPlanPreview,
  type RailStationPreview,
  type TransitLinePlan,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { PathPreviewHandle, TransitTapRejection } from '../game/build-controller';
import { computeBuildingFootprintQuad } from './building-draw';
import type { WorldPoint } from './map-camera';
import { tilesToWorldPath, tileWorldOf, traceDashedPath, tracePath } from './path-geometry';
import { drawCrossingBadge } from './rail-draw';
import { traceIsoDiamond } from './road-draw-built';
import { drawInvalidTileCross, drawPreviewHandles } from './road-overlay-draw';
import { drawStation } from './station-draw';
import {
  drawBrokenLinkIcon,
  drawBusStopSign,
  drawMetroStationDisc,
  drawProhibitedIcon,
  drawTransitRibbon,
  METRO_PATH_LIFT,
  metroTilesToWorldPath,
  transitLineColorOf,
} from './transit-draw';

const GHOST_COLOR = {
  rail: 0x1fa8b5,
  white: 0xffffff,
  shadow: 0x162b3a,
  invalid: 0x5b646e,
} as const;

/** 铁路虚影跨过地面高速时抬多高。 */
const OVERPASS_GHOST_LIFT = 8;

/** 铁路虚影上可以拖的把手，和被环岛占着、不能铺的格子。 */
export interface RailGhostMarks {
  readonly handles: readonly PathPreviewHandle[];
  readonly blockedTiles: ReadonlySet<number>;
}

/** 青色虚线的铁路；和路相交处出道口图标，跨高速处抬成桥，环岛占着的格盖成灰的。 */
export function drawRailGhost(
  g: Graphics,
  terrain: TerrainData,
  preview: RailPlanPreview,
  { handles, blockedTiles }: RailGhostMarks,
): void {
  const overpassTiles = new Set(
    preview.tiles.filter(({ isOverpass }) => isOverpass).map(({ tileIndex }) => tileIndex),
  );
  const liftOf = (tile: number): number => (overpassTiles.has(tile) ? OVERPASS_GHOST_LIFT : 0);
  for (const { tileIndex, valid } of preview.tiles) {
    if (blockedTiles.has(tileIndex)) continue;
    const ground = tileWorldOf(terrain, tileIndex);
    if (!valid) {
      drawInvalidTileCross(g, ground);
      continue;
    }
    const isBridge = overpassTiles.has(tileIndex);
    traceIsoDiamond(g, ground.x, ground.y, 0.9);
    g.fill({ color: isBridge ? GHOST_COLOR.shadow : GHOST_COLOR.rail, alpha: 0.3 });
  }
  const points = tilesToWorldPath(terrain, preview.pathTiles, liftOf);
  tracePath(g, points);
  g.stroke({ color: GHOST_COLOR.white, width: 9, alpha: 0.85, cap: 'round', join: 'round' });
  tracePath(g, points);
  g.stroke({ color: GHOST_COLOR.rail, width: 6, alpha: 0.55, cap: 'round', join: 'round' });
  traceDashedPath(g, points, 7, 4);
  g.stroke({ color: GHOST_COLOR.rail, width: 6 });
  for (const tile of blockedTiles) drawInvalidTileCross(g, tileWorldOf(terrain, tile));
  for (const tile of preview.levelCrossingTiles) drawCrossingBadge(g, terrain, tile);
  const handleStyle = { fill: GHOST_COLOR.white, stroke: GHOST_COLOR.rail, lift: 0 };
  drawPreviewHandles(g, terrain, handles, handleStyle);
}

function traceRect(
  g: Graphics,
  terrain: TerrainData,
  rect: Parameters<typeof computeBuildingFootprintQuad>[1],
): WorldPoint {
  const q = computeBuildingFootprintQuad(terrain, rect);
  g.poly([q.topX, q.topY, q.rightX, q.rightY, q.bottomX, q.bottomY, q.leftX, q.leftY]);
  return { x: q.centerX, y: q.centerY };
}

/** 白色底板上的车站；位置不对时底板变灰，中间画禁止图标。 */
export function drawRailStationGhost(
  g: Graphics,
  terrain: TerrainData,
  { rect, kind, valid }: RailStationPreview,
): void {
  if (valid) {
    drawStation(g, terrain, { ...rect, subtype: kind, status: 'active' });
    traceRect(g, terrain, rect);
    g.fill({ color: GHOST_COLOR.white, alpha: 0.32 });
    g.stroke({ color: GHOST_COLOR.rail, width: 2.4 });
    return;
  }
  const center = traceRect(g, terrain, rect);
  g.fill({ color: GHOST_COLOR.invalid, alpha: 0.6 });
  g.stroke({ color: GHOST_COLOR.white, width: 1.6 });
  drawProhibitedIcon(g, center);
}

function planColorOf({ mode, number }: TransitLinePlan): number {
  return transitLineColorOf({ mode, colorIndex: getTransitLineColorIndex(number) });
}

function drawInvalidStops(
  g: Graphics,
  terrain: TerrainData,
  plan: TransitLinePlan,
  lift = 0,
): void {
  for (const { tile } of plan.invalidStops) {
    drawProhibitedIcon(g, tileWorldOf(terrain, tile, lift));
  }
}

/** 公交线和站牌，`points` 是线沿路面走的折线；走不通的一站上方画断链。 */
export function drawBusGhost(
  g: Graphics,
  terrain: TerrainData,
  preview: BusLinePreview,
  points: readonly WorldPoint[],
): void {
  const color = planColorOf(preview);
  drawTransitRibbon(g, points, { mode: 'bus', color });
  for (const stop of preview.stops) drawBusStopSign(g, tileWorldOf(terrain, stop), color);
  for (const leg of preview.brokenLegs) {
    const stop = preview.stops[leg];
    if (stop !== undefined) drawBrokenLinkIcon(g, tileWorldOf(terrain, stop));
  }
  drawInvalidStops(g, terrain, preview);
}

/** 地下的地铁线、站的占地和圆盘；两端的站上盖着可以拖的把手。 */
export function drawMetroGhost(
  g: Graphics,
  terrain: TerrainData,
  preview: MetroLinePreview,
  handles: readonly PathPreviewHandle[],
): void {
  const color = planColorOf(preview);
  const centers = preview.stations.map(({ rect }) => {
    const center = traceRect(g, terrain, rect);
    g.fill({ color, alpha: 0.35 });
    g.stroke({ color: GHOST_COLOR.white, width: 1.4 });
    return center;
  });
  const points = metroTilesToWorldPath(terrain, preview.pathTiles);
  drawTransitRibbon(g, points, { mode: 'metro', color });
  preview.stations.forEach(({ facilityId }, i) => {
    const center = centers[i];
    if (!center) return;
    drawMetroStationDisc(g, center, { color, isInterchange: facilityId !== undefined });
  });
  const handleStyle = { fill: GHOST_COLOR.white, stroke: color, lift: METRO_PATH_LIFT };
  drawPreviewHandles(g, terrain, handles, handleStyle);
  drawInvalidStops(g, terrain, preview, METRO_PATH_LIFT);
}

/** 点击被拒绝时闪的图标：走不通画断链，其他画禁止。 */
export function drawTapRejection(
  g: Graphics,
  terrain: TerrainData,
  { reason, tile }: TransitTapRejection,
): void {
  const at = tileWorldOf(terrain, tile);
  if (reason === 'no_route') drawBrokenLinkIcon(g, at);
  else drawProhibitedIcon(g, at);
}
