/** 路口在地图上的提示：环岛要占的 5×5 格，和修路时每个路口冒出来的类型图标。 */

import type {
  IntersectionConversionPreview,
  IntersectionKind,
  PlannedIntersectionItem,
  RoadPlanPreview,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { WorldPoint } from './map-camera';
import { tileCoordOf, tileWorldOf } from './path-geometry';
import { traceIsoDiamond } from './road-draw-built';
import type { RoadLayerPreviewInput } from './road-overlay-draw';
import { tileCenterToWorld, tileElevationPx } from './road-projection';
import { surfaceToWorld } from './road-surface-draw';
import { traceRoundaboutFootprint } from './roundabout-geometry';

/** 占地铺在草地上的颜色：放得下是浅黄，放不下是灰褐。 */
const FOOTPRINT_STYLE = {
  fits: { color: 0xfff3a6, alpha: 0.5 },
  blocked: { color: 0xb5784a, alpha: 0.55 },
} as const;

const BADGE_COLOR = {
  face: 0xfff6df,
  rim: 0xe9c46a,
  ink: 0x1b2a35,
  road: 0x4f5a66,
  island: 0x57a65b,
  red: 0xe74c3c,
  amber: 0xf2c230,
  green: 0x3fa75a,
  mutedFace: 0xc9ccc6,
  mutedInk: 0x8b918f,
  mutedRim: 0xa9aea9,
  cross: 0xd2473a,
} as const;

/** 图标的圆心离路口多高，和半径，都是世界像素。 */
export const JUNCTION_BADGE_LIFT = 14;
const BADGE_RADIUS = 13;
/** 右下角的小图标画的是点一下会换成哪种。 */
const NEXT_BADGE_OFFSET = { x: 11, y: 9 } as const;
const NEXT_BADGE_RADIUS = 7.5;

/** 环岛要占的地。 */
interface JunctionFootprint {
  readonly center: number;
  /** 放不下时逐格画：地可能不平，也可能有一部分在城外。 */
  readonly blockedTiles?: readonly number[];
}

/** 选中的路口能换成环岛时亮出占地；修路时亮出这次选成环岛的占地。 */
export function listJunctionFootprints(
  plan: RoadPlanPreview | null,
  conversion: IntersectionConversionPreview | null,
): JunctionFootprint[] {
  const planned = (plan?.intersections ?? [])
    .filter(({ isKindChoosable, kind }) => isKindChoosable && kind === 'roundabout')
    .map(({ tileIndex }) => ({ center: tileIndex }));
  if (conversion?.nextKind !== 'roundabout') return planned;
  const { tileIndex: center, footprintTiles, failure } = conversion;
  const isBlocked = failure?.errorCode === 'ROUNDABOUT_BLOCKED';
  return [...planned, { center, ...(isBlocked ? { blockedTiles: footprintTiles } : {}) }];
}

/** 把占地铺在地面上，路盖在它上面。 */
export function drawJunctionFootprints(
  g: Graphics,
  terrain: TerrainData,
  footprints: readonly JunctionFootprint[],
): void {
  for (const { center, blockedTiles } of footprints) {
    if (blockedTiles) {
      for (const tile of blockedTiles) {
        const { x, y } = tileWorldOf(terrain, tile);
        traceIsoDiamond(g, x, y);
      }
      g.fill(FOOTPRINT_STYLE.blocked);
      continue;
    }
    const { x, y } = tileCoordOf(center);
    const outline = traceRoundaboutFootprint({ x, y, z: tileElevationPx(terrain, x, y) });
    g.poly(outline.map(surfaceToWorld)).fill(FOOTPRINT_STYLE.fits);
  }
}

/** 要冒图标的路口；合并的几格里有一格被环岛占着就修不成，不冒。 */
export function listBadgedJunctions(
  preview: RoadLayerPreviewInput | null,
): readonly PlannedIntersectionItem[] {
  const blockedTiles = new Set(preview?.roundaboutBlockedTiles);
  return (preview?.roadPreview?.intersections ?? []).filter(
    ({ mergedTiles }) => !mergedTiles.some((tile) => blockedTiles.has(tile)),
  );
}

function drawSignalGlyph(g: Graphics, { x, y }: WorldPoint, scale: number, isMuted: boolean): void {
  const { ink, red, amber, green, mutedInk, mutedFace } = BADGE_COLOR;
  g.roundRect(x - 4 * scale, y - 8.5 * scale, 8 * scale, 17 * scale, 2.6 * scale).fill(
    isMuted ? mutedInk : ink,
  );
  const lamps = [red, amber, green];
  lamps.forEach((lamp, i) => {
    g.circle(x, y + (i - 1) * 5 * scale, 2 * scale).fill(isMuted ? mutedFace : lamp);
  });
}

function drawRingGlyph(g: Graphics, { x, y }: WorldPoint, scale: number, isMuted: boolean): void {
  const { road, island, mutedInk } = BADGE_COLOR;
  g.circle(x, y, 6.6 * scale).stroke({ color: isMuted ? mutedInk : road, width: 3.4 * scale });
  g.circle(x, y, 3.4 * scale).fill(isMuted ? mutedInk : island);
}

interface BadgeLook {
  readonly radius: number;
  readonly kind: IntersectionKind;
  readonly isMuted: boolean;
}

function drawBadge(g: Graphics, at: WorldPoint, { radius, kind, isMuted }: BadgeLook): void {
  g.circle(at.x, at.y, radius)
    .fill(isMuted ? BADGE_COLOR.mutedFace : BADGE_COLOR.face)
    .stroke({
      color: isMuted ? BADGE_COLOR.mutedRim : BADGE_COLOR.rim,
      width: radius * 0.16,
    });
  const drawGlyph = kind === 'roundabout' ? drawRingGlyph : drawSignalGlyph;
  drawGlyph(g, at, radius / BADGE_RADIUS, isMuted);
}

function drawCross(g: Graphics, { x, y }: WorldPoint): void {
  const reach = BADGE_RADIUS * 0.6;
  g.moveTo(x - reach, y - reach).lineTo(x + reach, y + reach);
  g.moveTo(x + reach, y - reach).lineTo(x - reach, y + reach);
  g.stroke({ color: BADGE_COLOR.cross, width: 2.6, cap: 'round' });
}

/** 一个路口的图标：大圆是现在选的类型；能换时右下角有另一种，放不下环岛时它是灰的。 */
function drawJunctionBadge(
  g: Graphics,
  terrain: TerrainData,
  { x, y, kind, valid, isKindChoosable, roundaboutSite }: PlannedIntersectionItem,
): void {
  const at = tileCenterToWorld(terrain, x, y, JUNCTION_BADGE_LIFT);
  drawBadge(g, at, { radius: BADGE_RADIUS, kind, isMuted: !valid });
  if (!valid) {
    drawCross(g, at);
    return;
  }
  if (!isKindChoosable) return;
  const nextKind = kind === 'signal' ? 'roundabout' : 'signal';
  drawBadge(
    g,
    { x: at.x + NEXT_BADGE_OFFSET.x, y: at.y + NEXT_BADGE_OFFSET.y },
    { radius: NEXT_BADGE_RADIUS, kind: nextKind, isMuted: !roundaboutSite.valid },
  );
}

/** 这次修路碰到的每个路口上方的类型图标（D3）。 */
export function drawJunctionBadges(
  g: Graphics,
  terrain: TerrainData,
  intersections: readonly PlannedIntersectionItem[],
): void {
  for (const item of intersections) drawJunctionBadge(g, terrain, item);
}
