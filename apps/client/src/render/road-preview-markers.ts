/** 建造预览里可以点的标记：端点把手和新路口图标在屏幕上的位置，以及点中了哪一个。 */

import type { IntersectionKind } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { PathPreviewHandle } from '../game/build-controller';
import { JUNCTION_BADGE_LIFT, listBadgedJunctions } from './junction-overlay';
import type { MapCamera } from './map-camera';
import type { RoadLayerPreviewInput } from './road-overlay-draw';
import { ELEVATED_VISUAL_OFFSET_Y, tileCenterToWorld } from './road-projection';

export const DEFAULT_MARKER_HIT_RADIUS_PX = 22;

/** 端点把手的屏幕坐标命中项（D3、D11、D14）。 */
export interface PreviewHandleScreenMarker {
  readonly handle: PathPreviewHandle;
  readonly screenX: number;
  readonly screenY: number;
}

/** 预览期新路口图标的屏幕坐标命中项（D3）。 */
export interface PreviewIntersectionScreenMarker {
  readonly tileIndex: number;
  readonly kind: IntersectionKind;
  readonly valid: boolean;
  readonly screenX: number;
  readonly screenY: number;
}

export function listHandleMarkers(
  preview: RoadLayerPreviewInput | null,
  terrain: TerrainData,
  camera: MapCamera,
): PreviewHandleScreenMarker[] {
  if (!preview) return [];
  const lift = preview.roadPreview?.elevated ? ELEVATED_VISUAL_OFFSET_Y : 0;
  return preview.handles.map((handle) => {
    const world = tileCenterToWorld(terrain, handle.x, handle.y, lift);
    const screen = camera.worldToScreen(world.x, world.y);
    return { handle, screenX: screen.x, screenY: screen.y };
  });
}

export function listIntersectionMarkers(
  preview: RoadLayerPreviewInput | null,
  terrain: TerrainData,
  camera: MapCamera,
): PreviewIntersectionScreenMarker[] {
  return listBadgedJunctions(preview).map(({ tileIndex, kind, valid, x, y }) => {
    const world = tileCenterToWorld(terrain, x, y, JUNCTION_BADGE_LIFT);
    const screen = camera.worldToScreen(world.x, world.y);
    return { tileIndex, kind, valid, screenX: screen.x, screenY: screen.y };
  });
}

/** 找出离触点最近、又在命中半径以内的标记。 */
export function findNearestMarker<T extends { readonly screenX: number; readonly screenY: number }>(
  markers: readonly T[],
  screenX: number,
  screenY: number,
  hitRadiusPx: number,
): T | null {
  let best: T | null = null;
  let bestDist = hitRadiusPx;
  for (const marker of markers) {
    const dist = Math.hypot(screenX - marker.screenX, screenY - marker.screenY);
    if (dist <= bestDist) {
      bestDist = dist;
      best = marker;
    }
  }
  return best;
}
