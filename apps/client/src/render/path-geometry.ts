/** 沿格子走的折线：换算到世界坐标、平移、画虚线和按距离取点。 */

import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { ReadonlyRoadRenderItem } from '../game/city-sim-bridge';
import { MAP_SIZE, type WorldPoint } from './map-camera';
import { ELEVATED_VISUAL_OFFSET_Y, tileCenterToWorld } from './road-projection';

/** 一格的格子坐标。 */
export function tileCoordOf(tile: number): { readonly x: number; readonly y: number } {
  return { x: tile % MAP_SIZE, y: Math.floor(tile / MAP_SIZE) };
}

/** 一格中心的世界坐标。 */
export function tileWorldOf(terrain: TerrainData, tile: number, lift = 0): WorldPoint {
  const { x, y } = tileCoordOf(tile);
  return tileCenterToWorld(terrain, x, y, lift);
}

/** 一串格子中心连成的折线。 */
export function tilesToWorldPath(
  terrain: TerrainData,
  tiles: ArrayLike<number>,
  liftOf: (tile: number) => number = () => 0,
): WorldPoint[] {
  return Array.from(tiles, (tile) => tileWorldOf(terrain, tile, liftOf(tile)));
}

/** 查一格的路面抬高多少；只有高架、下面没有地面道路的格子抬高。 */
export function createRoadLiftLookup(
  roads: readonly ReadonlyRoadRenderItem[],
): (tile: number) => number {
  const groundTiles = new Set<number>();
  const elevatedTiles = new Set<number>();
  for (const { elevated, tiles } of roads) {
    const target = elevated ? elevatedTiles : groundTiles;
    for (const tile of tiles) target.add(tile);
  }
  return (tile) =>
    elevatedTiles.has(tile) && !groundTiles.has(tile) ? ELEVATED_VISUAL_OFFSET_Y : 0;
}

/** 一段路整段抬高多少：过半的格子在高架上就按高架算，和地面道路交叉的那几格不会塌下去。 */
export function resolveLinkLift(
  tiles: ArrayLike<number>,
  liftOf: (tile: number) => number,
): number {
  const lifts = Array.from(tiles, liftOf);
  const liftedCount = lifts.filter((lift) => lift > 0).length;
  return liftedCount * 2 > lifts.length ? ELEVATED_VISUAL_OFFSET_Y : 0;
}

/** 把折线加进当前路径，不描边。 */
export function tracePath(g: Graphics, points: readonly WorldPoint[]): void {
  points.forEach(({ x, y }, i) => {
    if (i === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  });
}

/** 折线往行进方向的右边平移；拐点取前后两段的平均方向。 */
export function offsetPath(points: readonly WorldPoint[], offset: number): WorldPoint[] {
  return points.map((point, i) => {
    const from = points[i - 1] ?? point;
    const to = points[i + 1] ?? point;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length === 0) return point;
    return { x: point.x - (dy / length) * offset, y: point.y + (dx / length) * offset };
  });
}

/** 折线上某处的位置和朝向。 */
export interface PathSample extends WorldPoint {
  /** 朝向（弧度）。 */
  readonly angle: number;
}

/** 量好长度、能按距离取点的折线。 */
export interface MeasuredPath {
  readonly points: readonly WorldPoint[];
  /** 从起点到各个点的距离。 */
  readonly distances: readonly number[];
  readonly length: number;
}

/** 量出折线上每个点离起点多远。 */
export function measurePath(points: readonly WorldPoint[]): MeasuredPath {
  let length = 0;
  const distances = points.map((point, i) => {
    const previous = points[i - 1];
    if (previous) length += Math.hypot(point.x - previous.x, point.y - previous.y);
    return length;
  });
  return { points, distances, length };
}

/** 取折线上离起点 `distance` 的位置，超出两端时停在端点。 */
export function samplePath(path: MeasuredPath, distance: number): PathSample {
  const { points, distances } = path;
  const lastIndex = Math.max(1, points.length - 1);
  let index = 1;
  while (index < lastIndex && (distances[index] ?? 0) < distance) index += 1;
  const from = points[index - 1] ?? { x: 0, y: 0 };
  const to = points[index] ?? from;
  const start = distances[index - 1] ?? 0;
  const span = (distances[index] ?? start) - start;
  const t = span > 0 ? Math.min(1, Math.max(0, (distance - start) / span)) : 0;
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    angle: Math.atan2(to.y - from.y, to.x - from.x),
  };
}

/** 把折线按“画一段、空一段”加进当前路径，不描边。 */
export function traceDashedPath(
  g: Graphics,
  points: readonly WorldPoint[],
  dash: number,
  gap: number,
): void {
  const path = measurePath(points);
  for (let start = 0; start < path.length; start += dash + gap) {
    const end = Math.min(path.length, start + dash);
    const a = samplePath(path, start);
    const b = samplePath(path, end);
    g.moveTo(a.x, a.y);
    path.points.forEach((point, i) => {
      const at = path.distances[i] ?? 0;
      if (at > start && at < end) g.lineTo(point.x, point.y);
    });
    g.lineTo(b.x, b.y);
  }
}
