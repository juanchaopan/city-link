/** 沿路画的线遇到环岛时怎么走：从进路并进环道，逆时针绕到出口，不从绿岛上穿过去。 */

import type { TerrainData } from '@city-link/terrain/codec';
import type { ReadonlyIntersectionRenderItem } from '../game/city-sim-bridge';
import type { WorldPoint } from './map-camera';
import { tileCoordOf, tileWorldOf } from './path-geometry';
import type { SurfacePoint } from './plane-geometry';
import { tileElevationPx } from './road-projection';
import { RING_SPEC } from './road-spec';
import { surfaceToWorld } from './road-surface-draw';
import { traceRingArc } from './roundabout-geometry';

const FULL_TURN = Math.PI * 2;
/** 进路只有八个方向，绕行的角度是这一份的整数倍。 */
const DIRECTION_COUNT = 8;
const DIRECTION_STEP = FULL_TURN / DIRECTION_COUNT;

/** 已经建成的环岛的中心格。 */
export type RingCenters = ReadonlySet<number>;

export const NO_RINGS: RingCenters = new Set();

export function collectRingCenters(
  intersections: readonly ReadonlyIntersectionRenderItem[],
): RingCenters {
  return new Set(
    intersections.filter(({ kind }) => kind === 'roundabout').map(({ tileIndex }) => tileIndex),
  );
}

function ringCenterPoint(terrain: TerrainData, center: number): SurfacePoint {
  const { x, y } = tileCoordOf(center);
  return { x, y, z: tileElevationPx(terrain, x, y) };
}

function angleFrom(center: number, tile: number): number {
  const from = tileCoordOf(center);
  const to = tileCoordOf(tile);
  return Math.atan2(to.y - from.y, to.x - from.x);
}

/** 从一条进路逆时针绕到另一条要转多大的角；原路折回时绕一整圈。 */
function sweepBetween(entry: number, exit: number): number {
  const steps = Math.round((entry - exit) / DIRECTION_STEP);
  const wrapped = (steps + DIRECTION_COUNT) % DIRECTION_COUNT;
  return (wrapped === 0 ? DIRECTION_COUNT : wrapped) * DIRECTION_STEP;
}

/** 环道的一整圈。 */
export function traceRingLap(terrain: TerrainData, center: number): WorldPoint[] {
  return traceRingArc(ringCenterPoint(terrain, center), 0, FULL_TURN).map(surfaceToWorld);
}

/** 线在环道上的一截；只有一头连着路时停在进路和环道相接的地方。 */
function traceThroughRing(
  terrain: TerrainData,
  center: number,
  before: number | undefined,
  after: number | undefined,
): WorldPoint[] {
  const entryTile = before ?? after;
  if (entryTile === undefined) return [];
  const entry = angleFrom(center, entryTile);
  const isCrossing = before !== undefined && after !== undefined;
  const sweep = isCrossing ? sweepBetween(entry, angleFrom(center, after)) : 0;
  const arc = traceRingArc(ringCenterPoint(terrain, center), entry, sweep).map(surfaceToWorld);
  return isCrossing ? arc : arc.slice(0, 1);
}

/** 这一格的中心落在旁边环岛的环道以内。 */
function isInsideRing(tile: number, neighbor: number | undefined, rings: RingCenters): boolean {
  if (neighbor === undefined || !rings.has(neighbor)) return false;
  const from = tileCoordOf(neighbor);
  const to = tileCoordOf(tile);
  return Math.hypot(to.x - from.x, to.y - from.y) < RING_SPEC.laneRadius;
}

/** 沿路面走的一串格子连成的折线，经过环岛的地方换成环道上的弧线。 */
export function tilesToRoadPath(
  terrain: TerrainData,
  tiles: ArrayLike<number>,
  liftOf: (tile: number) => number,
  rings: RingCenters,
): WorldPoint[] {
  const path = Array.from(tiles);
  return path.flatMap((tile, i) => {
    const before = path[i - 1];
    const after = path[i + 1];
    if (rings.has(tile)) return traceThroughRing(terrain, tile, before, after);
    if (isInsideRing(tile, before, rings) || isInsideRing(tile, after, rings)) return [];
    return [tileWorldOf(terrain, tile, liftOf(tile))];
  });
}
