/** 放设施和矩形刷子的草稿：车站、设施、分区、公园、垃圾用地和清森林。 */

import {
  previewClearForest,
  previewFacilityBrush,
  previewPlaceFacility,
  previewRailStation,
  previewZoneBrush,
  type TileRectInput,
} from '@city-link/sim';
import {
  isFacilityBrushTool,
  isFacilityPlaceTool,
  isRailStationTool,
  isZoneBuildTool,
  resolveFacilityPlaceToolSpec,
  toolToBrushZoneType,
  toolToFacilityBrushKind,
} from './build-catalog';
import { type BuildRuntime, clampCoord } from './build-runtime';

/** 分区画刷的输入；不是分区工具或还没框选时返回 null。 */
export function buildZoneBrushInput(rt: BuildRuntime) {
  if (!isZoneBuildTool(rt.activeTool) || !rt.zoneBrushRect) return null;
  const zone = toolToBrushZoneType(rt.activeTool);
  return {
    zone,
    densityCap: zone === 'agricultural' ? 'low' : rt.zoneDensityCap,
    rect: rt.zoneBrushRect,
  } as const;
}

/** 放设施的输入；不是设施工具或还没选位置时返回 null。 */
export function buildFacilityPlaceInput(rt: BuildRuntime) {
  const toolSpec = resolveFacilityPlaceToolSpec(rt.activeTool);
  if (!toolSpec || !rt.facilityPlaceAnchor) return null;
  return {
    ...toolSpec,
    anchorX: rt.facilityPlaceAnchor.x,
    anchorY: rt.facilityPlaceAnchor.y,
    cityClimate: rt.session.getClimate(),
  };
}

/** 公园和垃圾用地刷子的输入；不是刷子工具或还没框选时返回 null。 */
export function buildFacilityBrushInput(rt: BuildRuntime) {
  if (!isFacilityBrushTool(rt.activeTool) || !rt.facilityBrushRect) return null;
  return { kind: toolToFacilityBrushKind(rt.activeTool), rect: rt.facilityBrushRect };
}

function buildRailStationInput(rt: BuildRuntime) {
  const anchor = rt.facilityPlaceAnchor;
  if (!isRailStationTool(rt.activeTool) || !anchor) return null;
  const allowedBorderStationTiles = rt.borderConstraints?.allowedBorderStationTiles;
  const override =
    rt.activeTool === 'rail_freight_station'
      ? rt.borderConstraints?.stationPlacementOverride
      : null;
  return {
    kind: rt.activeTool,
    anchorX: override ? override.anchorX : anchor.x,
    anchorY: override ? override.anchorY : anchor.y,
    ...(override ? { orientation: override.orientation } : {}),
    ...(allowedBorderStationTiles ? { allowedBorderStationTiles } : {}),
  };
}

/** 重算设施、车站和各种刷子的虚影；没在用的一律清空。 */
export function recomputeAreaPreviews(rt: BuildRuntime): void {
  const state = rt.session.getState();
  const terrain = rt.session.getTerrainView();
  const config = rt.session.getConfig();

  const zoneInput = buildZoneBrushInput(rt);
  rt.zonePreview = zoneInput ? previewZoneBrush(state, terrain, zoneInput, config) : null;

  const placeInput = buildFacilityPlaceInput(rt);
  rt.facilityPlacePreview = placeInput
    ? previewPlaceFacility(state, terrain, placeInput, config)
    : null;

  const railStationInput = buildRailStationInput(rt);
  rt.railStationPreview = railStationInput
    ? previewRailStation(state, terrain, railStationInput, config)
    : null;

  const brushInput = buildFacilityBrushInput(rt);
  rt.facilityBrushPreview = brushInput
    ? previewFacilityBrush(state, terrain, brushInput, config)
    : null;

  rt.clearForestPreview =
    rt.activeTool === 'clear_forest' && rt.clearForestRect
      ? previewClearForest(state, terrain, rt.clearForestRect, config)
      : null;
}

type BrushRectKey = 'zoneBrushRect' | 'facilityBrushRect' | 'clearForestRect';

function resolveBrushRectKey(rt: BuildRuntime): BrushRectKey | null {
  if (isZoneBuildTool(rt.activeTool)) return 'zoneBrushRect';
  if (isFacilityBrushTool(rt.activeTool)) return 'facilityBrushRect';
  return rt.activeTool === 'clear_forest' ? 'clearForestRect' : null;
}

function isPlacementTool(rt: BuildRuntime): boolean {
  return isFacilityPlaceTool(rt.activeTool) || isRailStationTool(rt.activeTool);
}

/** 把设施或车站放到指定格子；预览写进草稿。 */
export function movePlacementAnchor(rt: BuildRuntime, tileX: number, tileY: number): void {
  if (!isPlacementTool(rt)) return;
  const x = clampCoord(tileX);
  const y = clampCoord(tileY);
  const current = rt.facilityPlaceAnchor;
  if (current?.x === x && current.y === y) return;
  rt.facilityPlaceAnchor = { x, y };
  recomputeAreaPreviews(rt);
  rt.publish();
}

function setBrushRect(rt: BuildRuntime, key: BrushRectKey, rect: TileRectInput): void {
  rt[key] = rect;
  recomputeAreaPreviews(rt);
  rt.publish();
}

/** 按下时开始放置或框选；不是这几类工具时什么也不做。 */
export function beginAreaStroke(rt: BuildRuntime, x: number, y: number): void {
  const key = resolveBrushRectKey(rt);
  if (!key && !isPlacementTool(rt)) return;
  rt.isDrawingStroke = true;
  if (key) setBrushRect(rt, key, { x0: x, y0: y, x1: x, y1: y });
  else movePlacementAnchor(rt, x, y);
}

/** 按住拖动时挪动设施或扩大框选。 */
export function updateAreaStroke(rt: BuildRuntime, x: number, y: number): void {
  const key = resolveBrushRectKey(rt);
  if (!key) {
    movePlacementAnchor(rt, x, y);
    return;
  }
  const rect = rt[key];
  if (!rect || (rect.x1 === x && rect.y1 === y)) return;
  setBrushRect(rt, key, { x0: rect.x0, y0: rect.y0, x1: x, y1: y });
}
