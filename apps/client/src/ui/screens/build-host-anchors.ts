/** 造价气泡指向虚影的哪一格，又要让开哪些路口图标。 */

import { type FacilityFootprintRect, SIM_MAP_SIZE, tileXOf, tileYOf } from '@city-link/sim';
import type { ReadonlyBuildStateSnapshot } from '../../game/build-controller';
import type { CityMapView } from '../../render/city-map-view';
import type { PreviewAnchor } from './price-bubble-view';

interface AnchorTile {
  readonly x: number;
  readonly y: number;
  readonly elevated?: boolean;
}

function toAnchorTile(tileIndex: number, elevated = false): AnchorTile {
  return {
    x: tileXOf(tileIndex, SIM_MAP_SIZE),
    y: tileYOf(tileIndex, SIM_MAP_SIZE),
    elevated,
  };
}

/** 占地的中心格，偶数宽时取靠左上的一格。 */
export function resolveRectCenterTile(
  rect: Pick<FacilityFootprintRect, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
): AnchorTile {
  return {
    x: rect.anchorX + Math.floor((rect.width - 1) / 2),
    y: rect.anchorY + Math.floor((rect.depth - 1) / 2),
  };
}

function resolveBrushCenter(rect: {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}): AnchorTile {
  return { x: Math.round((rect.x0 + rect.x1) / 2), y: Math.round((rect.y0 + rect.y1) / 2) };
}

/** 折线的中点；公交还没走通时指向最后放的站。 */
function findPathAnchor(snapshot: ReadonlyBuildStateSnapshot): AnchorTile | null {
  const { roadPreview, railPreview, metroPreview, busPreview } = snapshot;
  const path = (roadPreview ?? railPreview ?? metroPreview ?? busPreview)?.pathTiles;
  const tile = path?.[Math.floor(path.length / 2)] ?? busPreview?.stops.at(-1);
  return tile === undefined ? null : toAnchorTile(tile, roadPreview?.elevated);
}

function findZoneAnchor(snapshot: ReadonlyBuildStateSnapshot): AnchorTile | null {
  if (!snapshot.zoneBrushRect) return null;
  const tiles = snapshot.zonePreview?.tiles ?? [];
  if (tiles.length === 0) return resolveBrushCenter(snapshot.zoneBrushRect);
  const sum = tiles.reduce((acc, { x, y }) => ({ x: acc.x + x, y: acc.y + y }), { x: 0, y: 0 });
  return { x: Math.round(sum.x / tiles.length), y: Math.round(sum.y / tiles.length) };
}

function findFacilityAnchor(snapshot: ReadonlyBuildStateSnapshot): AnchorTile | null {
  const rect = snapshot.facilityPlacePreview?.rect ?? snapshot.railStationPreview?.rect;
  if (rect) return resolveRectCenterTile(rect);
  if (snapshot.facilityPlaceAnchor) return snapshot.facilityPlaceAnchor;
  return snapshot.facilityBrushRect ? resolveBrushCenter(snapshot.facilityBrushRect) : null;
}

/** 造价气泡指向的屏幕位置，和要让开的路口图标；没有虚影时为 null。 */
export function computePreviewAnchorScreen(
  mapView: CityMapView | null,
  snapshot: ReadonlyBuildStateSnapshot,
): PreviewAnchor | null {
  if (!mapView) return null;
  const tile =
    findPathAnchor(snapshot) ??
    findZoneAnchor(snapshot) ??
    findFacilityAnchor(snapshot) ??
    (snapshot.clearForestRect ? resolveBrushCenter(snapshot.clearForestRect) : null);
  if (!tile) return null;
  const keepClear = mapView
    .getPreviewIntersectionScreenMarkers()
    .map(({ screenX, screenY }) => ({ x: screenX, y: screenY }));
  return { ...mapView.tileToScreen(tile.x, tile.y, tile.elevated), keepClear };
}
