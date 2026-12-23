import { type GridPoint, SIM_MAP_SIZE, tileXOf, tileYOf } from '@city-link/sim';
import type { ReadonlyBuildStateSnapshot } from '../../game/build-controller';
import type { ReadonlyRoadRenderSnapshot } from '../../game/city-sim-bridge';

function toGridPoint(tileIndex: number): GridPoint {
  return { x: tileXOf(tileIndex, SIM_MAP_SIZE), y: tileYOf(tileIndex, SIM_MAP_SIZE) };
}

function findDemolishTargetAnchor(
  preview: NonNullable<ReadonlyBuildStateSnapshot['demolishPreview']>,
  simSnap: Pick<ReadonlyRoadRenderSnapshot, 'buildings' | 'facilities'>,
  zonePreview?: ReadonlyBuildStateSnapshot['zoneDemolishPreview'],
): GridPoint | null {
  const sectionTiles = preview.roadSections?.[0]?.tiles ?? [];
  const midTile = sectionTiles[Math.floor(sectionTiles.length / 2)];
  if (midTile !== undefined) return toGridPoint(midTile);
  const firstBld = simSnap.buildings.find((item) => item.id === preview.buildingIds[0]);
  if (firstBld) return { x: firstBld.anchorX, y: firstBld.anchorY };
  const firstFac = simSnap.facilities.find((item) => item.id === preview.facilityIds[0]);
  if (firstFac) return { x: firstFac.anchorX, y: firstFac.anchorY };
  const firstZoneTile = zonePreview?.zoneTiles[0];
  return firstZoneTile === undefined ? null : toGridPoint(firstZoneTile);
}

/**
 * 拆除气泡指向的格子：选中的第一段路的中点，其次是第一栋楼、第一个设施、第一格分区，
 * 什么都没选中时用框选的中心。路按选中的那一段算，因为一整条路的中点可能远在屏幕外。
 */
export function computeDemolishAnchorTile(
  snapshot: Pick<
    ReadonlyBuildStateSnapshot,
    'demolishPreview' | 'demolishRect' | 'zoneDemolishPreview'
  >,
  simSnap: Pick<ReadonlyRoadRenderSnapshot, 'buildings' | 'facilities'>,
): GridPoint {
  const fromTarget = snapshot.demolishPreview
    ? findDemolishTargetAnchor(snapshot.demolishPreview, simSnap, snapshot.zoneDemolishPreview)
    : null;
  if (fromTarget) return fromTarget;
  if (snapshot.demolishRect) {
    const r = snapshot.demolishRect;
    return { x: Math.round((r.x0 + r.x1) / 2), y: Math.round((r.y0 + r.y1) / 2) };
  }
  return { x: Math.floor(SIM_MAP_SIZE / 2), y: Math.floor(SIM_MAP_SIZE / 2) };
}
