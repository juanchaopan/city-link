import type { EdgeDirection } from '@city-link/protocol';
import type { FacilityFootprintRect } from '@city-link/sim';
import type { BorderDragPreviewResult } from '../game/border-preview';
import type { BorderEdgeSummary, BorderPortDisplayItem } from '../game/border-selectors';
import type { ScreenPoint } from './map-camera';

/** G1 金色扩散光环周期（毫秒），定格关键帧为 0.5 稳态外环。 */
export const BORDER_PULSE_PERIOD_MS = 1_600;
/** 接好后金色闪光时长（毫秒）。 */
export const BORDER_CONNECTED_FLASH_MS = 600;
/** D3c 已有同种接口圈高亮闪烁时长（毫秒）。 */
export const BORDER_EXISTING_FLASH_MS = 800;
/** G1 已接通接口过境车流/列车光点循环周期（毫秒）。 */
export const BORDER_TRANSIT_FLOW_PERIOD_MS = 2_400;
/** 边界接口最小点击区半径（直径 44px）。 */
export const BORDER_PORT_HIT_RADIUS_PX = 22;

/** D3b / D3c 拖动接近边界时的只读渲染输入。 */
export interface BorderDragOverlayState {
  readonly preview: BorderDragPreviewResult;
  readonly checkingEdge?: boolean;
  readonly tipTileIndex?: number | null;
  readonly neighborProtectionDaysLeft?: number;
}

/** G3 / D4b / G2d 接线头模式的只读高亮渲染输入。 */
export interface BorderConnectHighlightState {
  readonly railStubHighlightTiles?: readonly number[];
  readonly stubRampRect?: FacilityFootprintRect | null;
  readonly stubStationRect?: FacilityFootprintRect | null;
  readonly disconnectedTileIndex?: number | null;
}

/** 命中边界接口的屏幕拾取结果。 */
export interface BorderPortHitResult {
  readonly port: BorderPortDisplayItem;
  readonly edgeSummary: BorderEdgeSummary;
  readonly screenPos: ScreenPoint;
}

/** 边界渲染层统计（供单元测试与视觉验收核查）。 */
export interface BorderOverlayStats {
  readonly edgeBadgeCount: number;
  readonly portMarkerCount: number;
  readonly riverBoatCount: number;
  readonly mainRoadTileCount: number;
  readonly railStubHighlightTileCount: number;
  readonly hasDragOverlay: boolean;
  readonly activeConnectedFlashCount: number;
  readonly animationsEnabled: boolean;
  readonly pulsePhase: number;
}

/** 河流进出城市边界的中点位置。 */
export interface BorderRiverCrossing {
  readonly edge: EdgeDirection;
  readonly cell: number;
}
