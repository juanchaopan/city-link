import type { BorderPortKind } from '@city-link/protocol';
import {
  type FacilityFootprintRect,
  getBorderTileCoord,
  isCellInBorderRanges,
  MAX_BORDER_CELL,
  MIN_BORDER_CELL,
  SIM_MAP_SIZE,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { BorderDragPreviewResult, BorderEdgeBlockIcon } from '../game/border-preview';
import type { BorderPortDisplayItem, BorderPortDisplayStatus } from '../game/border-selectors';
import type { WorldPoint } from './map-camera';
import { traceIsoDiamond } from './road-draw-built';
import { tileCenterToWorld } from './road-projection';

export const BORDER_PALETTE = {
  gold: 0xe9c46a,
  goldBright: 0xffe885,
  goldFill: 0xffd94a,
  goldStroke: 0xa8741c,
  orange: 0xf08c2e,
  orangeBright: 0xffb35c,
  green: 0x3fa75a,
  greenLight: 0x8de07c,
  greenDark: 0x1e6b34,
  gray: 0x7b8890,
  grayLight: 0xcfd6db,
  grayDark: 0x455058,
  navy: 0x1a3b48,
  navyDark: 0x102731,
  danger: 0xd2473a,
  dangerLight: 0xff7b70,
  sproutBg: 0x2f6e3f,
  sproutLeaf: 0x7ee068,
  sproutText: 0xb9f5a0,
  white: 0xffffff,
  ink: 0x2a1d0c,
  boatHull: 0x6b4423,
  boatSail: 0xfbf2da,
  flagPole: 0xffe8a3,
  flagRed: 0xe05d44,
  cyan: 0x2ec4b6,
} as const;

const PORT_RING_RADIUS = 16;
const DISALLOWED_ICON_STEP = 6;
const DASH_COUNT = 12;

/** 绘制通用绿色双叶嫩芽矢量图标（用于保护期标牌与 D3c 原因提示）。 */
export function drawBorderSproutIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.moveTo(cx, cy + 5 * s)
    .lineTo(cx, cy - 1 * s)
    .stroke({ color: BORDER_PALETTE.sproutLeaf, width: Math.max(1.4, 2 * s), cap: 'round' });
  g.ellipse(cx - 3.6 * s, cy - 2.6 * s, 3.6 * s, 2.2 * s).fill(BORDER_PALETTE.sproutLeaf);
  g.ellipse(cx + 3.6 * s, cy - 3.2 * s, 3.6 * s, 2.2 * s).fill(BORDER_PALETTE.sproutText);
}

/** 绘制跨地区口岸小旗矢量图标。 */
export function drawGatewayFlagIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.moveTo(cx - 4 * s, cy + 6 * s)
    .lineTo(cx - 4 * s, cy - 6 * s)
    .stroke({ color: BORDER_PALETTE.flagPole, width: Math.max(1.5, 2 * s), cap: 'round' });
  g.poly([cx - 3 * s, cy - 6 * s, cx + 6 * s, cy - 3 * s, cx - 3 * s, cy]).fill(
    BORDER_PALETTE.flagRed,
  );
}

/** 绘制河流进出边界处的小船矢量图标。 */
export function drawRiverBoatIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.circle(cx, cy, 11 * s)
    .fill({ color: BORDER_PALETTE.navy, alpha: 0.88 })
    .stroke({ color: BORDER_PALETTE.gold, width: 1.5 * s });
  // 船帆
  g.poly([cx, cy - 7 * s, cx + 5.5 * s, cy + 1 * s, cx, cy + 1 * s]).fill(BORDER_PALETTE.boatSail);
  g.poly([cx - 1 * s, cy - 5 * s, cx - 5 * s, cy + 1 * s, cx - 1 * s, cy + 1 * s]).fill(
    BORDER_PALETTE.white,
  );
  // 船身
  g.poly([
    cx - 7 * s,
    cy + 2 * s,
    cx + 7 * s,
    cy + 2 * s,
    cx + 4.5 * s,
    cy + 6 * s,
    cx - 4.5 * s,
    cy + 6 * s,
  ]).fill(BORDER_PALETTE.boatHull);
}

/** 绘制旧线头小图标（虚线小方框 + 内部线路符号）。 */
export function drawLegacyStubIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  const r = 7 * s;
  g.roundRect(cx - r, cy - r, r * 2, r * 2, 3 * s)
    .fill(BORDER_PALETTE.navyDark)
    .stroke({ color: BORDER_PALETTE.grayLight, width: 1.4 * s });
  g.moveTo(cx - 4 * s, cy)
    .lineTo(cx + 1 * s, cy)
    .stroke({ color: BORDER_PALETTE.goldBright, width: 2 * s, cap: 'round' });
  g.circle(cx + 3 * s, cy, 2 * s).fill(BORDER_PALETTE.goldBright);
}

/** 绘制断链矢量图标（红边白底双断环，用于 D3c / G2d 未连主片提示）。 */
export function drawBrokenLinkIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.circle(cx, cy, 11 * s)
    .fill(BORDER_PALETTE.white)
    .stroke({ color: BORDER_PALETTE.danger, width: 2.2 * s });
  g.roundRect(cx - 7 * s, cy - 3 * s, 5.5 * s, 6 * s, 2.5 * s).stroke({
    color: BORDER_PALETTE.danger,
    width: 1.8 * s,
  });
  g.roundRect(cx + 1.5 * s, cy - 3 * s, 5.5 * s, 6 * s, 2.5 * s).stroke({
    color: BORDER_PALETTE.danger,
    width: 1.8 * s,
  });
  g.moveTo(cx - 1.5 * s, cy - 4 * s)
    .lineTo(cx + 1.5 * s, cy + 4 * s)
    .stroke({ color: BORDER_PALETTE.danger, width: 1.6 * s, cap: 'round' });
}

/** 绘制时钟矢量图标（用于 D3c 冷却期提示）。 */
export function drawCooldownClockIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.circle(cx, cy, 6.5 * s)
    .fill(BORDER_PALETTE.navyDark)
    .stroke({ color: BORDER_PALETTE.goldBright, width: 1.5 * s });
  g.moveTo(cx, cy)
    .lineTo(cx, cy - 3.6 * s)
    .moveTo(cx, cy)
    .lineTo(cx + 2.8 * s, cy + 1.2 * s)
    .stroke({ color: BORDER_PALETTE.white, width: 1.4 * s, cap: 'round' });
}

/** 绘制禁止矢量图标（红圈白底斜杠，用于 D3b 不可接边界格）。 */
export function drawProhibitedIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.circle(cx, cy, 6.5 * s)
    .fill(BORDER_PALETTE.white)
    .stroke({ color: BORDER_PALETTE.danger, width: 1.8 * s });
  g.moveTo(cx - 4 * s, cy - 4 * s)
    .lineTo(cx + 4 * s, cy + 4 * s)
    .stroke({ color: BORDER_PALETTE.danger, width: 1.8 * s, cap: 'round' });
}

/** 绘制高速/铁路微图标（接口圆环内部中心符号）。 */
export function drawPortKindGlyph(
  g: Graphics,
  kind: BorderPortKind,
  cx: number,
  cy: number,
  scale = 1,
): void {
  const s = scale;
  if (kind === 'highway') {
    g.poly([
      cx - 5.5 * s,
      cy + 5.5 * s,
      cx - 2.5 * s,
      cy - 5.5 * s,
      cx + 2.5 * s,
      cy - 5.5 * s,
      cx + 5.5 * s,
      cy + 5.5 * s,
    ]).fill(BORDER_PALETTE.grayDark);
    g.moveTo(cx, cy - 4 * s)
      .lineTo(cx, cy - 1 * s)
      .moveTo(cx, cy + 1.2 * s)
      .lineTo(cx, cy + 4.4 * s)
      .stroke({ color: BORDER_PALETTE.goldBright, width: 1.4 * s, cap: 'round' });
    return;
  }
  g.roundRect(cx - 5 * s, cy - 6 * s, 10 * s, 10.5 * s, 2.5 * s).fill(BORDER_PALETTE.navy);
  g.roundRect(cx - 3.2 * s, cy - 4.2 * s, 6.4 * s, 4 * s, 1.2 * s).fill(BORDER_PALETTE.goldBright);
  g.circle(cx - 2.4 * s, cy + 2.4 * s, 1.1 * s).fill(BORDER_PALETTE.white);
  g.circle(cx + 2.4 * s, cy + 2.4 * s, 1.1 * s).fill(BORDER_PALETTE.white);
  g.moveTo(cx - 4.5 * s, cy + 6 * s)
    .lineTo(cx + 4.5 * s, cy + 6 * s)
    .stroke({ color: BORDER_PALETTE.grayDark, width: 1.5 * s, cap: 'round' });
}

function drawDashedCircle(
  g: Graphics,
  opts: {
    readonly cx: number;
    readonly cy: number;
    readonly radius: number;
    readonly color: number;
    readonly width: number;
  },
): void {
  const { cx, cy, radius, color, width } = opts;
  const step = (Math.PI * 2) / DASH_COUNT;
  for (let i = 0; i < DASH_COUNT; i += 1) {
    const start = i * step;
    const end = start + step * 0.58;
    g.moveTo(cx + radius * Math.cos(start), cy + radius * Math.sin(start))
      .arc(cx, cy, radius, start, end)
      .stroke({ color, width, cap: 'round' });
  }
}

/** 绘制进度环圆弧（用于 G1 / G2b 开工冻结状态）。 */
export function drawFreezeProgressRing(
  g: Graphics,
  cx: number,
  cy: number,
  radius: number,
  progress: number,
): void {
  const clamped = Math.max(0.05, Math.min(1, progress));
  g.circle(cx, cy, radius)
    .fill({ color: BORDER_PALETTE.navyDark, alpha: 0.92 })
    .stroke({ color: BORDER_PALETTE.grayLight, width: 2.2, alpha: 0.4 });
  const start = -Math.PI / 2;
  const end = start + Math.PI * 2 * clamped;
  g.moveTo(cx + (radius - 2) * Math.cos(start), cy + (radius - 2) * Math.sin(start))
    .arc(cx, cy, radius - 2, start, end)
    .stroke({ color: BORDER_PALETTE.greenLight, width: 2.8, cap: 'round' });
}

function drawPulsingRing(
  g: Graphics,
  cx: number,
  cy: number,
  ringColor: number,
  pulsePhase: number,
): void {
  const p = ((pulsePhase % 1) + 1) % 1;
  const outerR = PORT_RING_RADIUS + 4 + p * 14;
  const outerAlpha = Math.max(0.08, (1 - p) * 0.85);
  g.circle(cx, cy, outerR).stroke({ color: ringColor, width: 2.8, alpha: outerAlpha });
  const innerP = (p + 0.5) % 1;
  const innerR = PORT_RING_RADIUS + 3 + innerP * 12;
  g.circle(cx, cy, innerR).stroke({
    color: ringColor,
    width: 1.8,
    alpha: Math.max(0.06, (1 - innerP) * 0.55),
  });
}

function drawConnectedTransitDot(
  g: Graphics,
  cx: number,
  cy: number,
  kind: BorderPortKind,
  flowPhase: number,
): void {
  const offset = (((flowPhase % 1) + 1) % 1) * 2 - 1;
  const dx = offset * 9;
  const dotColor = kind === 'highway' ? BORDER_PALETTE.goldBright : BORDER_PALETTE.white;
  g.circle(cx + dx, cy - PORT_RING_RADIUS - 3, 2.6).fill(dotColor);
}

function drawPortCoreMedallion(
  g: Graphics,
  opts: {
    readonly cx: number;
    readonly cy: number;
    readonly kind: BorderPortKind;
    readonly borderColor: number;
    readonly dashed: boolean;
  },
): void {
  const { cx, cy, kind, borderColor, dashed } = opts;
  g.circle(cx, cy, PORT_RING_RADIUS - 2).fill({ color: BORDER_PALETTE.white, alpha: 0.94 });
  if (dashed) {
    drawDashedCircle(g, { cx, cy, radius: PORT_RING_RADIUS, color: borderColor, width: 3 });
  } else {
    g.circle(cx, cy, PORT_RING_RADIUS).stroke({ color: borderColor, width: 3.4 });
  }
  drawPortKindGlyph(g, kind, cx, cy, 0.95);
}

function drawBothUnmatchedRing(
  g: Graphics,
  cx: number,
  cy: number,
  kind: BorderPortKind,
  pulsePhase: number,
): void {
  drawPulsingRing(g, cx - 10, cy, BORDER_PALETTE.goldBright, pulsePhase);
  drawPortCoreMedallion(g, {
    cx: cx - 10,
    cy,
    kind,
    borderColor: BORDER_PALETTE.gold,
    dashed: false,
  });
  g.circle(cx + 12, cy, PORT_RING_RADIUS - 3)
    .fill({ color: BORDER_PALETTE.navyDark, alpha: 0.85 })
    .stroke({ color: BORDER_PALETTE.gold, width: 2.8 });
  g.circle(cx + 12, cy, PORT_RING_RADIUS + 2).stroke({
    color: BORDER_PALETTE.goldBright,
    width: 1.6,
    alpha: 0.55,
  });
}

function isOutgoingDashedStatus(status: BorderPortDisplayStatus): boolean {
  return (
    status === 'outgoing_waiting' ||
    status === 'outgoing_empty' ||
    status === 'outgoing_empty_legacy'
  );
}

function drawPortRingBody(
  g: Graphics,
  port: BorderPortDisplayItem,
  pulsePhase: number,
  flowPhase: number,
): void {
  const status = port.displayStatus;
  if (status === 'both_unmatched') {
    drawBothUnmatchedRing(g, 0, 0, port.kind, pulsePhase);
    return;
  }
  if (status === 'connected') {
    g.circle(0, 0, PORT_RING_RADIUS + 3).fill({ color: BORDER_PALETTE.greenLight, alpha: 0.28 });
    drawPortCoreMedallion(g, {
      cx: 0,
      cy: 0,
      kind: port.kind,
      borderColor: BORDER_PALETTE.green,
      dashed: false,
    });
    drawConnectedTransitDot(g, 0, 0, port.kind, flowPhase);
    return;
  }
  if (isOutgoingDashedStatus(status)) {
    drawPortCoreMedallion(g, {
      cx: 0,
      cy: 0,
      kind: port.kind,
      borderColor: BORDER_PALETTE.grayLight,
      dashed: true,
    });
    if (status === 'outgoing_empty_legacy') drawLegacyStubIcon(g, PORT_RING_RADIUS + 9, -6, 0.95);
    return;
  }
  drawIncomingPortRingBody(g, port, pulsePhase);
}

function drawIncomingPortRingBody(
  g: Graphics,
  port: BorderPortDisplayItem,
  pulsePhase: number,
): void {
  const status = port.displayStatus;
  if (status === 'incoming_running' || status === 'incoming_last_day') {
    const ringColor =
      status === 'incoming_last_day' ? BORDER_PALETTE.orange : BORDER_PALETTE.goldBright;
    drawPulsingRing(g, 0, 0, ringColor, pulsePhase);
    drawPortCoreMedallion(g, {
      cx: 0,
      cy: 0,
      kind: port.kind,
      borderColor: ringColor,
      dashed: false,
    });
    return;
  }
  g.circle(0, 0, PORT_RING_RADIUS + 3).stroke({
    color: BORDER_PALETTE.goldBright,
    width: status === 'incoming_frozen' ? 2.2 : 2,
    alpha: status === 'incoming_frozen' ? 0.8 : 0.72,
  });
  drawPortCoreMedallion(g, {
    cx: 0,
    cy: 0,
    kind: port.kind,
    borderColor: BORDER_PALETTE.gold,
    dashed: false,
  });
  if (status === 'incoming_frozen') {
    drawFreezeProgressRing(g, PORT_RING_RADIUS + 12, 0, 9.5, port.freezeProgress ?? 0.45);
  }
}

/** 按 9 种 G1 状态绘制单个边界接口圆环（含扩散光环、冻结进度环、接好闪光与 D3c 已有圈闪烁）。 */
export function drawBorderPortRing(
  g: Graphics,
  port: BorderPortDisplayItem,
  state: {
    readonly pulsePhase: number;
    readonly flowPhase: number;
    readonly connectedFlashAlpha: number;
    readonly existingFlashAlpha: number;
  },
): void {
  g.clear();
  drawPortRingBody(g, port, state.pulsePhase, state.flowPhase);
  if (state.connectedFlashAlpha > 0) {
    g.circle(0, 0, PORT_RING_RADIUS + 14)
      .fill({ color: BORDER_PALETTE.goldBright, alpha: state.connectedFlashAlpha * 0.45 })
      .stroke({ color: BORDER_PALETTE.white, width: 3, alpha: state.connectedFlashAlpha });
  }
  if (state.existingFlashAlpha > 0) {
    g.circle(0, 0, PORT_RING_RADIUS + 10).stroke({
      color: BORDER_PALETTE.goldBright,
      width: 4,
      alpha: state.existingFlashAlpha,
    });
  }
}

/** 单层复用 Graphics 绘制本城人口最多的主路网淡金光（G2 / G2d / D3c）。 */
export function drawMainRoadGoldGlow(
  g: Graphics,
  terrain: TerrainData,
  tiles: readonly number[],
): void {
  g.clear();
  if (tiles.length === 0) return;
  for (const tile of tiles) {
    const pt = tileCenterToWorld(terrain, tileXOf(tile, SIM_MAP_SIZE), tileYOf(tile, SIM_MAP_SIZE));
    traceIsoDiamond(g, pt.x, pt.y, 0.96);
  }
  g.fill({ color: BORDER_PALETTE.goldFill, alpha: 0.28 }).stroke({
    color: BORDER_PALETTE.goldBright,
    width: 2.2,
    alpha: 0.85,
  });
}

function drawBatchEdgeCells(g: Graphics, points: readonly WorldPoint[], allowed: boolean): void {
  if (points.length === 0) return;
  for (const pt of points) {
    traceIsoDiamond(g, pt.x, pt.y, 0.94);
  }
  if (allowed) {
    g.fill({ color: BORDER_PALETTE.goldFill, alpha: 0.42 }).stroke({
      color: BORDER_PALETTE.goldBright,
      width: 2,
      alpha: 0.95,
    });
  } else {
    g.fill({ color: BORDER_PALETTE.gray, alpha: 0.42 }).stroke({
      color: BORDER_PALETTE.grayDark,
      width: 1.2,
      alpha: 0.65,
    });
  }
}

function drawDisconnectedMarkerIfNeeded(
  g: Graphics,
  terrain: TerrainData,
  preview: BorderDragPreviewResult,
  tipTileIndex?: number | null,
): void {
  if (!preview.showDisconnectedLinkIcon) return;
  const anchorTile = preview.touchedBorderEntry?.tileIndex ?? tipTileIndex ?? null;
  if (anchorTile === null) return;
  const pt = tileCenterToWorld(
    terrain,
    tileXOf(anchorTile, SIM_MAP_SIZE),
    tileYOf(anchorTile, SIM_MAP_SIZE),
  );
  drawBrokenLinkIcon(g, pt.x, pt.y - 10, 1.15);
}

/** D3b / D3c 绘制边界可接发亮格、不可接灰格与禁止图标，以及断链标记。 */
export function drawBorderDragWorldOverlay(
  g: Graphics,
  terrain: TerrainData,
  preview: BorderDragPreviewResult,
  tipTileIndex?: number | null,
): void {
  g.clear();
  const canHighlightAllowed = preview.isOnline && preview.edgeAllowed && preview.connectedToMainNet;
  const allowedPts: WorldPoint[] = [];
  const disallowedPts: WorldPoint[] = [];
  const blockedIcons: WorldPoint[] = [];

  for (let cell = MIN_BORDER_CELL; cell <= MAX_BORDER_CELL; cell += 1) {
    const coord = getBorderTileCoord(preview.edge, cell);
    const pt = tileCenterToWorld(terrain, coord.x, coord.y);
    const isAllowed = canHighlightAllowed && isCellInBorderRanges(cell, preview.allowedCellRanges);
    if (isAllowed) {
      allowedPts.push(pt);
    } else {
      disallowedPts.push(pt);
      if (canHighlightAllowed && cell % DISALLOWED_ICON_STEP === 0) {
        blockedIcons.push(pt);
      }
    }
  }
  drawBatchEdgeCells(g, disallowedPts, false);
  drawBatchEdgeCells(g, allowedPts, true);
  for (const pt of blockedIcons) {
    drawProhibitedIcon(g, pt.x, pt.y, 0.72);
  }
  drawDisconnectedMarkerIfNeeded(g, terrain, preview, tipTileIndex);
}

function drawStubFootprintGhost(
  g: Graphics,
  terrain: TerrainData,
  rect: FacilityFootprintRect,
  style: { readonly fillColor: number; readonly strokeColor: number; readonly fillAlpha: number },
): void {
  for (let dy = 0; dy < rect.depth; dy += 1) {
    for (let dx = 0; dx < rect.width; dx += 1) {
      const pt = tileCenterToWorld(terrain, rect.anchorX + dx, rect.anchorY + dy);
      traceIsoDiamond(g, pt.x, pt.y, 0.95);
    }
  }
  g.fill({ color: style.fillColor, alpha: style.fillAlpha }).stroke({
    color: style.strokeColor,
    width: 2.6,
    alpha: 1,
  });
}

/** G3 / D4b / G2d 绘制货运站可放高亮格、货运站/自动匝道虚影（断链图标由屏幕层置于最前）。 */
export function drawBorderConnectWorldOverlay(
  g: Graphics,
  terrain: TerrainData,
  input: {
    readonly railStubHighlightTiles?: readonly number[];
    readonly stubRampRect?: FacilityFootprintRect | null;
    readonly stubStationRect?: FacilityFootprintRect | null;
    readonly disconnectedTileIndex?: number | null;
  },
): void {
  g.clear();
  const tiles = input.railStubHighlightTiles ?? [];
  if (tiles.length > 0) {
    for (const tile of tiles) {
      const pt = tileCenterToWorld(
        terrain,
        tileXOf(tile, SIM_MAP_SIZE),
        tileYOf(tile, SIM_MAP_SIZE),
      );
      traceIsoDiamond(g, pt.x, pt.y, 0.94);
    }
    g.fill({ color: BORDER_PALETTE.goldFill, alpha: 0.34 }).stroke({
      color: BORDER_PALETTE.goldBright,
      width: 2.2,
      alpha: 0.95,
    });
  }

  if (input.stubRampRect) {
    drawStubFootprintGhost(g, terrain, input.stubRampRect, {
      fillColor: BORDER_PALETTE.goldFill,
      strokeColor: BORDER_PALETTE.goldBright,
      fillAlpha: 0.46,
    });
  }
  if (input.stubStationRect) {
    drawStubFootprintGhost(g, terrain, input.stubStationRect, {
      fillColor: BORDER_PALETTE.cyan,
      strokeColor: BORDER_PALETTE.white,
      fillAlpha: 0.48,
    });
    const cx = input.stubStationRect.anchorX + (input.stubStationRect.width - 1) / 2;
    const cy = input.stubStationRect.anchorY + (input.stubStationRect.depth - 1) / 2;
    const center = tileCenterToWorld(terrain, Math.round(cx), Math.round(cy));
    drawPortKindGlyph(g, 'rail', center.x, center.y - 2, 1.05);
  }
}

/** D3c 整边不可接时的原因提示文案。 */
export function resolveEdgeBlockBadgeSpec(
  icon: BorderEdgeBlockIcon,
  daysLeft?: number,
): { readonly label: string; readonly icon: BorderEdgeBlockIcon } | null {
  if (icon === 'sprout') {
    const suffix = daysLeft && daysLeft > 0 ? `剩 ${String(daysLeft)} 天` : '保护期';
    return { label: suffix, icon };
  }
  if (icon === 'cooldown_clock') {
    const suffix = daysLeft && daysLeft > 0 ? `${String(daysLeft)} 天` : '冷却中';
    return { label: suffix, icon };
  }
  if (icon === 'empty_slot') return { label: '空白不可修', icon };
  if (icon === 'flash_existing') return { label: '已有同种接口', icon };
  return null;
}
