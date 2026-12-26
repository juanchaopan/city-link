import type { BorderPortKind, EdgeDirection } from '@city-link/protocol';
import { getBorderTileCoord, SIM_MAP_SIZE, tileXOf, tileYOf } from '@city-link/sim';
import { decodeSurfaceWater, type TerrainData, WATER_RIVER } from '@city-link/terrain/codec';
import { Container, Graphics, Text } from 'pixi.js';
import type {
  BorderEdgeSummary,
  BorderPortDisplayItem,
  BorderPortDisplayStatus,
} from '../game/border-selectors';
import {
  BORDER_PALETTE,
  drawBorderConnectWorldOverlay,
  drawBorderDragWorldOverlay,
  drawBorderPortRing,
  drawBorderSproutIcon,
  drawBrokenLinkIcon,
  drawCooldownClockIcon,
  drawGatewayFlagIcon,
  drawMainRoadGoldGlow,
  drawProhibitedIcon,
  drawRiverBoatIcon,
  resolveEdgeBlockBadgeSpec,
} from './border-overlay-draw';
import {
  BORDER_CONNECTED_FLASH_MS,
  BORDER_EXISTING_FLASH_MS,
  BORDER_PORT_HIT_RADIUS_PX,
  BORDER_PULSE_PERIOD_MS,
  BORDER_TRANSIT_FLOW_PERIOD_MS,
  type BorderConnectHighlightState,
  type BorderDragOverlayState,
  type BorderOverlayStats,
  type BorderPortHitResult,
  type BorderRiverCrossing,
} from './border-overlay-types';
import {
  MAP_SIZE,
  type MapCamera,
  type ScreenPoint,
  tileToWorld,
  type WorldPoint,
} from './map-camera';
import { resolveAvatarLabel } from './neighbor-gray-map';
import { tileCenterToWorld } from './road-projection';

export type {
  BorderConnectHighlightState,
  BorderDragOverlayState,
  BorderOverlayStats,
  BorderPortHitResult,
  BorderRiverCrossing,
} from './border-overlay-types';

const RENDER_FONT = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';
const OFFSCREEN_MARGIN = 120;
const EDGE_MID_OUTWARD_OFFSET = 10;
const EDGE_BADGE_SCREEN_PAD_X = 8;
const DRAG_HINT_OFFSET_Y = 30;
const DEFAULT_FROZEN_PULSE_PHASE = 0.5;

function clampCenterX(x: number, nodeWidth: number, viewportWidth: number): number {
  const half = Math.ceil(nodeWidth / 2) + EDGE_BADGE_SCREEN_PAD_X;
  if (half * 2 >= viewportWidth) return Math.round(viewportWidth / 2);
  return Math.round(Math.max(half, Math.min(viewportWidth - half, x)));
}

interface AnchoredNode {
  readonly view: Container;
  readonly worldPos: WorldPoint;
  readonly cachedWidth?: number;
}

interface EdgeMidBadgeNode extends AnchoredNode {
  readonly edge: EdgeDirection;
  readonly key: string;
  readonly cachedWidth: number;
}

interface PortMarkerNode {
  readonly key: string;
  readonly port: BorderPortDisplayItem;
  readonly edgeSummary: BorderEdgeSummary;
  readonly worldPos: WorldPoint;
  readonly view: Container;
  readonly ringGraphics: Graphics;
  screenPos: ScreenPoint;
  visible: boolean;
  ringDirty: boolean;
}

interface RiverBoatNode extends AnchoredNode {
  readonly crossing: BorderRiverCrossing;
}

function isAnimatedPortStatus(status: BorderPortDisplayStatus): boolean {
  return (
    status === 'incoming_running' ||
    status === 'incoming_last_day' ||
    status === 'both_unmatched' ||
    status === 'connected'
  );
}

function edgeMidOutwardWorld(edge: EdgeDirection): WorldPoint {
  const half = MAP_SIZE / 2;
  if (edge === 'N') return tileToWorld(half, -EDGE_MID_OUTWARD_OFFSET, 0);
  if (edge === 'S') return tileToWorld(half, MAP_SIZE + EDGE_MID_OUTWARD_OFFSET, 0);
  if (edge === 'W') return tileToWorld(-EDGE_MID_OUTWARD_OFFSET, half, 0);
  return tileToWorld(MAP_SIZE + EDGE_MID_OUTWARD_OFFSET, half, 0);
}

function riverCrossingOutwardWorld(crossing: BorderRiverCrossing): WorldPoint {
  const { edge, cell } = crossing;
  const out = 4;
  if (edge === 'N') return tileToWorld(cell + 0.5, -out, 0);
  if (edge === 'S') return tileToWorld(cell + 0.5, MAP_SIZE + out, 0);
  if (edge === 'W') return tileToWorld(-out, cell + 0.5, 0);
  return tileToWorld(MAP_SIZE + out, cell + 0.5, 0);
}

function scanEdgeRiverRuns(terrain: TerrainData, edge: EdgeDirection): BorderRiverCrossing[] {
  const size = terrain.header.mapSize;
  const out: BorderRiverCrossing[] = [];
  let runStart = -1;
  const readIsRiver = (i: number): boolean => {
    const x = edge === 'W' ? 0 : edge === 'E' ? size - 1 : i;
    const y = edge === 'N' ? 0 : edge === 'S' ? size - 1 : i;
    const surface = terrain.surface[y * size + x] ?? 0;
    return decodeSurfaceWater(surface) === WATER_RIVER;
  };
  for (let i = 0; i <= size; i += 1) {
    const isRiver = i < size && readIsRiver(i);
    if (isRiver && runStart < 0) {
      runStart = i;
    } else if (!isRiver && runStart >= 0) {
      out.push({ edge, cell: Math.floor((runStart + i - 1) / 2) });
      runStart = -1;
    }
  }
  return out;
}

/** 扫描城市四边河流进出边界的中点（仅地形初始化时扫描一次；跨地区河同样画小船、不画口岸旗）。 */
export function scanBorderRiverCrossings(terrain: TerrainData): BorderRiverCrossing[] {
  const edges: readonly EdgeDirection[] = ['N', 'E', 'S', 'W'];
  const crossings: BorderRiverCrossing[] = [];
  for (const edge of edges) {
    crossings.push(...scanEdgeRiverRuns(terrain, edge));
  }
  return crossings;
}

function createTextNode(text: string, fill: number, fontSize: number, bold = true): Text {
  return new Text({
    text,
    style: {
      fontFamily: RENDER_FONT,
      fontSize,
      fontWeight: bold ? 'bold' : 'normal',
      fill,
      padding: 3,
    },
  });
}

function buildEmptyEdgeBadge(edge: EdgeDirection): Container {
  const root = new Container();
  root.label = `border-edge-badge-${edge}`;
  const label = createTextNode('空白', 0xdde6ea, 12);
  const w = Math.max(50, Math.ceil(label.width) + 20);
  const h = 24;
  root.addChild(
    new Graphics()
      .roundRect(-w / 2, -h / 2, w, h, h / 2)
      .fill({ color: 0x3b4d56, alpha: 0.92 })
      .stroke({ color: 0xa3b3bc, width: 1.4 }),
  );
  label.anchor.set(0.5, 0.5);
  root.addChild(label);
  return root;
}

function buildOccupiedEdgeBadge(summary: BorderEdgeSummary): Container {
  const root = new Container();
  root.label = `border-edge-badge-${summary.edge}`;
  const nameLabel = createTextNode(summary.displayName, BORDER_PALETTE.white, 13);
  const protLabel = summary.isProtected
    ? createTextNode(`剩 ${String(summary.protectionDaysLeft)} 天`, BORDER_PALETTE.sproutText, 11)
    : null;
  const avatarR = 13;
  const protW = protLabel ? Math.ceil(protLabel.width) + 24 : 0;
  const pillH = 26;
  const pillW = avatarR * 2 + Math.ceil(nameLabel.width) + 16 + protW;
  const leftX = -pillW / 2;

  const g = new Graphics()
    .roundRect(leftX + 8, -pillH / 2, pillW - 8, pillH, pillH / 2)
    .fill({ color: BORDER_PALETTE.navy, alpha: 0.94 })
    .stroke({ color: BORDER_PALETTE.gold, width: 1.6 });

  const avatar = resolveAvatarLabel(summary.neighborAvatarId ?? 1);
  g.circle(leftX + avatarR, 0, avatarR)
    .fill(avatar.color)
    .stroke({ color: BORDER_PALETTE.gold, width: 2 });
  root.addChild(g);

  const initial = createTextNode(avatar.initial, BORDER_PALETTE.navyDark, 12);
  initial.anchor.set(0.5, 0.5);
  initial.position.set(leftX + avatarR, 0);
  nameLabel.anchor.set(0, 0.5);
  nameLabel.position.set(leftX + avatarR * 2 + 6, 0);
  root.addChild(initial, nameLabel);

  if (protLabel) {
    const protX = nameLabel.x + Math.ceil(nameLabel.width) + 6;
    const protBg = new Graphics();
    protBg
      .roundRect(protX, -9, protW - 4, 18, 9)
      .fill({ color: BORDER_PALETTE.sproutBg, alpha: 0.95 });
    drawBorderSproutIcon(protBg, protX + 9, 0, 0.8);
    protLabel.anchor.set(0, 0.5);
    protLabel.position.set(protX + 17, 0);
    root.addChild(protBg, protLabel);
  }
  return root;
}

const PORT_SHORT_TAG_STYLES: Readonly<
  Partial<
    Record<
      BorderPortDisplayItem['displayStatus'],
      { readonly bg: number; readonly stroke: number; readonly text: number }
    >
  >
> = {
  incoming_running: {
    bg: BORDER_PALETTE.goldBright,
    stroke: BORDER_PALETTE.goldStroke,
    text: BORDER_PALETTE.ink,
  },
  incoming_last_day: {
    bg: BORDER_PALETTE.orange,
    stroke: BORDER_PALETTE.orangeBright,
    text: BORDER_PALETTE.ink,
  },
  incoming_waiting: {
    bg: BORDER_PALETTE.navyDark,
    stroke: BORDER_PALETTE.gold,
    text: BORDER_PALETTE.white,
  },
  outgoing_waiting: {
    bg: BORDER_PALETTE.navyDark,
    stroke: BORDER_PALETTE.gold,
    text: BORDER_PALETTE.white,
  },
};

function buildPortShortTag(port: BorderPortDisplayItem): Container | null {
  const style = PORT_SHORT_TAG_STYLES[port.displayStatus];
  if (!style) return null;
  const tag = new Container();
  tag.label = `border-port-tag-${port.pairId}-${port.kind}`;
  const label = createTextNode(port.shortBadgeText, style.text, 11);
  const w = Math.max(26, Math.ceil(label.width) + 14);
  const h = 20;
  tag.addChild(
    new Graphics()
      .roundRect(0, -h / 2, w, h, h / 2)
      .fill({ color: style.bg, alpha: 0.96 })
      .stroke({ color: style.stroke, width: 1.4 }),
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(w / 2, 0);
  tag.addChild(label);
  tag.position.set(20, 0);
  return tag;
}

function buildCrossRegionFlagTag(regionName: string): Container {
  const tag = new Container();
  tag.label = 'border-port-gateway-flag';
  const label = createTextNode(regionName, BORDER_PALETTE.white, 11);
  const w = Math.ceil(label.width) + 26;
  const h = 20;
  const g = new Graphics()
    .roundRect(0, -h / 2, w, h, h / 2)
    .fill({ color: BORDER_PALETTE.navy, alpha: 0.94 })
    .stroke({ color: BORDER_PALETTE.gold, width: 1.4 });
  drawGatewayFlagIcon(g, 11, 0, 0.85);
  label.anchor.set(0, 0.5);
  label.position.set(20, 0);
  tag.addChild(g, label);
  tag.position.set(-Math.round(w / 2), -29);
  return tag;
}

function buildPortMarkerNode(
  terrain: TerrainData,
  edgeSummary: BorderEdgeSummary,
  port: BorderPortDisplayItem,
  key: string,
): PortMarkerNode {
  const coord = getBorderTileCoord(port.edge, port.cell);
  const worldPos = tileCenterToWorld(terrain, coord.x, coord.y);
  const view = new Container();
  view.label = `border-port-marker-${port.pairId}-${port.kind}`;
  const ringGraphics = new Graphics();
  view.addChild(ringGraphics);

  const tag = buildPortShortTag(port);
  if (tag) view.addChild(tag);
  if (edgeSummary.isCrossRegion && edgeSummary.neighborRegionName) {
    view.addChild(buildCrossRegionFlagTag(edgeSummary.neighborRegionName));
  }

  return {
    key,
    port,
    edgeSummary,
    worldPos,
    view,
    ringGraphics,
    screenPos: { x: 0, y: 0 },
    visible: false,
    ringDirty: false,
  };
}

function buildEdgeKey(summary: BorderEdgeSummary): string {
  return [
    summary.edge,
    summary.status,
    summary.displayName,
    summary.neighborAvatarId ?? '',
    summary.protectionDaysLeft,
    summary.isCrossRegion,
    summary.neighborRegionName ?? '',
  ].join(':');
}

function buildPortKey(summary: BorderEdgeSummary, port: BorderPortDisplayItem): string {
  return [
    port.pairId,
    port.kind,
    port.cell,
    port.displayStatus,
    port.shortBadgeText,
    port.freezeProgress ?? '',
    summary.isCrossRegion,
    summary.neighborRegionName ?? '',
  ].join(':');
}

function buildEdgeBlockBadge(dragState: BorderDragOverlayState): Container | null {
  const { preview } = dragState;
  if (!preview.isOnline || preview.edgeAllowed) return null;
  const days =
    preview.edgeBlockIcon === 'sprout'
      ? dragState.neighborProtectionDaysLeft
      : preview.cooldownDaysLeft;
  const spec = resolveEdgeBlockBadgeSpec(preview.edgeBlockIcon, days);
  if (!spec) return null;

  const badge = new Container();
  badge.label = `border-edge-block-${spec.icon}`;
  const label = createTextNode(spec.label, BORDER_PALETTE.white, 12);
  const w = Math.ceil(label.width) + 34;
  const h = 26;
  const g = new Graphics()
    .roundRect(-w / 2, -h / 2, w, h, h / 2)
    .fill({ color: BORDER_PALETTE.navyDark, alpha: 0.94 })
    .stroke({ color: BORDER_PALETTE.gold, width: 1.6 });
  const iconX = -w / 2 + 14;
  if (spec.icon === 'sprout') drawBorderSproutIcon(g, iconX, 0, 1);
  else if (spec.icon === 'cooldown_clock') drawCooldownClockIcon(g, iconX, 0, 1);
  else drawProhibitedIcon(g, iconX, 0, 0.95);
  label.anchor.set(0, 0.5);
  label.position.set(iconX + 12, 0);
  badge.addChild(g, label);
  return badge;
}

function isScreenVisible(screen: ScreenPoint, width: number, height: number): boolean {
  return (
    screen.x >= -OFFSCREEN_MARGIN &&
    screen.x <= width + OFFSCREEN_MARGIN &&
    screen.y >= -OFFSCREEN_MARGIN &&
    screen.y <= height + OFFSCREEN_MARGIN
  );
}

/**
 * 地图四边邻居标牌、河流小船、跨地区口岸旗、9 种边界接口圆环以及 D3b/D3c/G2/G2d/G3/D4b 叠加高亮层。
 *
 * 只读 `game` 层的 `BorderEdgeSummary` 与预览结构，零每帧对象分配，支持 `animationsEnabled = false` 或固定关键帧定格。
 */
export class BorderOverlay {
  readonly worldLayer = new Container();
  readonly screenLayer = new Container();
  private readonly terrain: TerrainData;
  private readonly mainRoadGlow = new Graphics();
  private readonly dragWorldGraphics = new Graphics();
  private readonly connectWorldGraphics = new Graphics();
  private readonly edgeBadgeLayer = new Container();
  private readonly riverBoatLayer = new Container();
  private readonly portMarkerLayer = new Container();
  private readonly dragHintLayer = new Container();
  private readonly edgeBadges = new Map<EdgeDirection, EdgeMidBadgeNode>();
  private readonly portMarkers = new Map<string, PortMarkerNode>();
  private readonly riverBoats: RiverBoatNode[] = [];
  private readonly connectedFlashes = new Map<string, number>();
  private readonly expiredFlashKeys = new Set<string>();
  private readonly ringDrawState = {
    pulsePhase: 0,
    flowPhase: 0,
    connectedFlashAlpha: 0,
    existingFlashAlpha: 0,
  };
  private mainRoadTiles: readonly number[] = [];
  private dragState: BorderDragOverlayState | null = null;
  private connectState: BorderConnectHighlightState | null = null;
  private dragHintBadge: (AnchoredNode & { readonly cachedWidth: number }) | null = null;
  private connectBrokenLink: AnchoredNode | null = null;
  private animationsEnabled = true;
  private frozenTimeMs: number | null = null;
  private frozenPulsePhase: number | null = null;
  private elapsedMs = 0;
  private existingFlashElapsedMs = 0;
  private lastCamera: MapCamera | null = null;
  private destroyed = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.worldLayer.label = 'border-overlay-world';
    this.worldLayer.eventMode = 'none';
    this.mainRoadGlow.label = 'border-main-road-glow';
    this.dragWorldGraphics.label = 'border-drag-world';
    this.connectWorldGraphics.label = 'border-connect-world';
    this.worldLayer.addChild(this.mainRoadGlow, this.dragWorldGraphics, this.connectWorldGraphics);

    this.screenLayer.label = 'border-overlay-screen';
    this.screenLayer.eventMode = 'none';
    this.edgeBadgeLayer.label = 'border-edge-badges';
    this.riverBoatLayer.label = 'border-river-boats';
    this.portMarkerLayer.label = 'border-port-markers';
    this.dragHintLayer.label = 'border-drag-hints';
    this.screenLayer.addChild(
      this.riverBoatLayer,
      this.edgeBadgeLayer,
      this.portMarkerLayer,
      this.dragHintLayer,
    );

    this.initRiverBoats();
  }

  private initRiverBoats(): void {
    const crossings = scanBorderRiverCrossings(this.terrain);
    for (const crossing of crossings) {
      const view = new Container();
      view.label = `border-river-boat-${crossing.edge}-${String(crossing.cell)}`;
      const g = new Graphics();
      drawRiverBoatIcon(g, 0, 0, 1);
      view.addChild(g);
      this.riverBoatLayer.addChild(view);
      this.riverBoats.push({
        crossing,
        worldPos: riverCrossingOutwardWorld(crossing),
        view,
      });
    }
  }

  setEdgeSummaries(summaries: readonly BorderEdgeSummary[]): void {
    if (this.destroyed) return;
    const seenEdges = new Set<EdgeDirection>();
    const seenPorts = new Set<string>();

    for (const summary of summaries) {
      if (summary.status !== 'none') {
        seenEdges.add(summary.edge);
        this.upsertEdgeBadge(summary);
      }
      for (const port of summary.ports) {
        const key = `${port.pairId}:${port.kind}`;
        seenPorts.add(key);
        this.upsertPortMarker(summary, port, key);
      }
    }

    for (const [edge, node] of this.edgeBadges) {
      if (!seenEdges.has(edge)) {
        node.view.removeFromParent();
        node.view.destroy({ children: true });
        this.edgeBadges.delete(edge);
      }
    }
    for (const [key, node] of this.portMarkers) {
      if (!seenPorts.has(key)) {
        node.view.removeFromParent();
        node.view.destroy({ children: true });
        this.portMarkers.delete(key);
      }
    }

    this.redrawPortRings();
    if (this.lastCamera) this.updateScreenLayout(this.lastCamera);
  }

  private upsertEdgeBadge(summary: BorderEdgeSummary): void {
    const nextKey = buildEdgeKey(summary);
    const existing = this.edgeBadges.get(summary.edge);
    if (existing?.key === nextKey) return;
    if (existing) {
      existing.view.removeFromParent();
      existing.view.destroy({ children: true });
    }
    const view =
      summary.status === 'occupied'
        ? buildOccupiedEdgeBadge(summary)
        : buildEmptyEdgeBadge(summary.edge);
    this.edgeBadgeLayer.addChild(view);
    this.edgeBadges.set(summary.edge, {
      edge: summary.edge,
      key: nextKey,
      worldPos: edgeMidOutwardWorld(summary.edge),
      view,
      cachedWidth: view.width,
    });
  }

  private upsertPortMarker(
    summary: BorderEdgeSummary,
    port: BorderPortDisplayItem,
    key: string,
  ): void {
    const nextKey = buildPortKey(summary, port);
    const existing = this.portMarkers.get(key);
    if (existing?.key === nextKey) return;
    if (existing) {
      existing.view.removeFromParent();
      existing.view.destroy({ children: true });
    }
    const node = buildPortMarkerNode(this.terrain, summary, port, nextKey);
    this.portMarkerLayer.addChild(node.view);
    this.portMarkers.set(key, node);
  }

  setMainRoadHighlightTiles(tiles: readonly number[]): void {
    if (this.destroyed) return;
    this.mainRoadTiles = tiles;
    drawMainRoadGoldGlow(this.mainRoadGlow, this.terrain, tiles);
  }

  setDragOverlay(state: BorderDragOverlayState | null): void {
    if (this.destroyed) return;
    const wasFlashing = this.dragState?.preview.edgeBlockIcon === 'flash_existing';
    this.dragState = state;
    if (!state) {
      this.dragWorldGraphics.clear();
      this.clearDragHintBadge();
      this.redrawPortRings();
      return;
    }
    if (state.preview.edgeBlockIcon === 'flash_existing' && !wasFlashing) {
      this.existingFlashElapsedMs = 0;
    }
    drawBorderDragWorldOverlay(
      this.dragWorldGraphics,
      this.terrain,
      state.preview,
      state.tipTileIndex,
    );
    this.rebuildDragHintBadge(state);
    this.redrawPortRings();
    if (this.lastCamera) this.updateScreenLayout(this.lastCamera);
  }

  private clearDragHintBadge(): void {
    if (!this.dragHintBadge) return;
    this.dragHintBadge.view.removeFromParent();
    this.dragHintBadge.view.destroy({ children: true });
    this.dragHintBadge = null;
  }

  private rebuildDragHintBadge(state: BorderDragOverlayState): void {
    this.clearDragHintBadge();
    const view = buildEdgeBlockBadge(state);
    if (!view) return;
    this.dragHintLayer.addChild(view);
    this.dragHintBadge = {
      view,
      worldPos: edgeMidOutwardWorld(state.preview.edge),
      cachedWidth: view.width,
    };
  }

  private clearConnectBrokenLink(): void {
    if (!this.connectBrokenLink) return;
    this.connectBrokenLink.view.removeFromParent();
    this.connectBrokenLink.view.destroy({ children: true });
    this.connectBrokenLink = null;
  }

  private rebuildConnectBrokenLink(state: BorderConnectHighlightState): void {
    this.clearConnectBrokenLink();
    if (state.disconnectedTileIndex == null) return;
    const rect = state.stubStationRect ?? state.stubRampRect;
    const tx = rect
      ? rect.anchorX + Math.floor(rect.width / 2)
      : tileXOf(state.disconnectedTileIndex, SIM_MAP_SIZE);
    const ty = rect
      ? rect.anchorY + Math.floor(rect.depth / 2)
      : tileYOf(state.disconnectedTileIndex, SIM_MAP_SIZE);
    const worldPos = tileCenterToWorld(this.terrain, tx, ty);
    const view = new Container();
    view.label = 'border-connect-broken-link';
    const g = new Graphics();
    drawBrokenLinkIcon(g, 0, -18, 1.15);
    view.addChild(g);
    this.dragHintLayer.addChild(view);
    this.connectBrokenLink = { view, worldPos };
  }

  setConnectHighlight(state: BorderConnectHighlightState | null): void {
    if (this.destroyed) return;
    this.connectState = state;
    if (!state) {
      this.connectWorldGraphics.clear();
      this.clearConnectBrokenLink();
      return;
    }
    drawBorderConnectWorldOverlay(this.connectWorldGraphics, this.terrain, state);
    this.rebuildConnectBrokenLink(state);
    if (this.lastCamera) this.updateScreenLayout(this.lastCamera);
  }

  /** 触发某接口接好瞬间 600ms 金色闪光（定格/关闭动效时直接终态实线绿圈）。 */
  triggerConnectedFlash(pairId: string, kind: BorderPortKind): void {
    if (this.destroyed || !this.animationsEnabled || this.frozenTimeMs !== null) return;
    this.connectedFlashes.set(`${pairId}:${kind}`, BORDER_CONNECTED_FLASH_MS);
    this.redrawPortRings();
  }

  setAnimationsEnabled(enabled: boolean): void {
    if (this.destroyed) return;
    this.animationsEnabled = enabled;
    if (!enabled) this.connectedFlashes.clear();
    this.redrawPortRings();
  }

  /** 定格所有边界动效至指定时间或相位（视觉回归截屏专用）；传 null 恢复实时走动。 */
  setFrozenTime(timeMs: number | null, pulsePhase01?: number | null): void {
    if (this.destroyed) return;
    this.frozenTimeMs = timeMs;
    this.frozenPulsePhase =
      pulsePhase01 !== undefined
        ? pulsePhase01
        : timeMs !== null
          ? DEFAULT_FROZEN_PULSE_PHASE
          : null;
    if (timeMs !== null) this.connectedFlashes.clear();
    this.redrawPortRings();
  }

  private resolvePulsePhase(): number {
    if (this.frozenPulsePhase !== null) return this.frozenPulsePhase;
    if (!this.animationsEnabled || this.frozenTimeMs !== null) {
      return DEFAULT_FROZEN_PULSE_PHASE;
    }
    return (this.elapsedMs % BORDER_PULSE_PERIOD_MS) / BORDER_PULSE_PERIOD_MS;
  }

  private resolveFlowPhase(): number {
    if (!this.animationsEnabled || this.frozenTimeMs !== null) return 0.5;
    return (this.elapsedMs % BORDER_TRANSIT_FLOW_PERIOD_MS) / BORDER_TRANSIT_FLOW_PERIOD_MS;
  }

  private isExistingFlashTarget(port: BorderPortDisplayItem): boolean {
    const drag = this.dragState?.preview;
    return (
      drag?.edgeBlockIcon === 'flash_existing' && drag.edge === port.edge && drag.kind === port.kind
    );
  }

  private resolveExistingFlashAlpha(port: BorderPortDisplayItem): number {
    if (!this.isExistingFlashTarget(port)) return 0;
    if (!this.animationsEnabled || this.frozenTimeMs !== null) return 1;
    const phase =
      (this.existingFlashElapsedMs % BORDER_EXISTING_FLASH_MS) / BORDER_EXISTING_FLASH_MS;
    return 0.35 + 0.65 * Math.abs(Math.sin(phase * Math.PI * 2));
  }

  private redrawSinglePortRing(
    key: string,
    node: PortMarkerNode,
    pulsePhase: number,
    flowPhase: number,
  ): void {
    const flashLeft = this.connectedFlashes.get(key) ?? 0;
    this.ringDrawState.pulsePhase = pulsePhase;
    this.ringDrawState.flowPhase = flowPhase;
    this.ringDrawState.connectedFlashAlpha =
      flashLeft > 0 ? Math.min(1, flashLeft / BORDER_CONNECTED_FLASH_MS) : 0;
    this.ringDrawState.existingFlashAlpha = this.resolveExistingFlashAlpha(node.port);
    drawBorderPortRing(node.ringGraphics, node.port, this.ringDrawState);
    node.ringDirty = false;
  }

  private redrawPortRings(): void {
    const pulsePhase = this.resolvePulsePhase();
    const flowPhase = this.resolveFlowPhase();
    for (const [key, node] of this.portMarkers) {
      this.redrawSinglePortRing(key, node, pulsePhase, flowPhase);
    }
  }

  private needsTickRedraw(key: string, port: BorderPortDisplayItem): boolean {
    return (
      isAnimatedPortStatus(port.displayStatus) ||
      this.connectedFlashes.has(key) ||
      this.expiredFlashKeys.has(key) ||
      this.isExistingFlashTarget(port)
    );
  }

  private redrawAnimatedVisiblePortRings(): void {
    const pulsePhase = this.resolvePulsePhase();
    const flowPhase = this.resolveFlowPhase();
    for (const [key, node] of this.portMarkers) {
      if (!this.needsTickRedraw(key, node.port)) continue;
      if (!node.visible) {
        node.ringDirty = true;
        continue;
      }
      this.redrawSinglePortRing(key, node, pulsePhase, flowPhase);
    }
  }

  tick(deltaMs: number): void {
    if (this.destroyed || !this.animationsEnabled || this.frozenTimeMs !== null) return;
    const dt = Math.max(0, deltaMs);
    if (dt === 0) return;
    this.elapsedMs += dt;
    if (this.dragState?.preview.edgeBlockIcon === 'flash_existing') {
      this.existingFlashElapsedMs += dt;
    }
    this.expiredFlashKeys.clear();
    for (const [key, remaining] of this.connectedFlashes) {
      const next = remaining - dt;
      if (next <= 0) {
        this.connectedFlashes.delete(key);
        this.expiredFlashKeys.add(key);
      } else {
        this.connectedFlashes.set(key, next);
      }
    }
    if (this.portMarkers.size > 0) this.redrawAnimatedVisiblePortRings();
    this.expiredFlashKeys.clear();
  }

  private positionAnchoredNode(
    node: AnchoredNode | null,
    viewportW: number,
    viewportH: number,
    clampX = false,
    offsetY = 0,
  ): void {
    const camera = this.lastCamera;
    if (!node || !camera) return;
    const screen = camera.worldToScreen(node.worldPos.x, node.worldPos.y);
    const vis = isScreenVisible(screen, viewportW, viewportH);
    node.view.visible = vis;
    if (!vis) return;
    const x = clampX
      ? clampCenterX(screen.x, node.cachedWidth ?? node.view.width, viewportW)
      : Math.round(screen.x);
    node.view.position.set(x, Math.round(screen.y) + offsetY);
  }

  updateScreenLayout(camera: MapCamera): void {
    if (this.destroyed) return;
    this.lastCamera = camera;
    const { width, height } = camera.getViewport();

    for (const node of this.edgeBadges.values()) {
      this.positionAnchoredNode(node, width, height, true, 0);
    }
    for (const boat of this.riverBoats) {
      this.positionAnchoredNode(boat, width, height, false, 0);
    }
    let pulsePhase: number | undefined;
    let flowPhase: number | undefined;
    for (const [key, node] of this.portMarkers) {
      const wasVisible = node.visible;
      const screen = camera.worldToScreen(node.worldPos.x, node.worldPos.y);
      const vis = isScreenVisible(screen, width, height);
      node.visible = vis;
      node.screenPos = screen;
      node.view.visible = vis;
      if (!vis) continue;
      node.view.position.set(Math.round(screen.x), Math.round(screen.y));
      if (!wasVisible && node.ringDirty) {
        pulsePhase ??= this.resolvePulsePhase();
        flowPhase ??= this.resolveFlowPhase();
        this.redrawSinglePortRing(key, node, pulsePhase, flowPhase);
      }
    }
    this.positionAnchoredNode(this.dragHintBadge, width, height, true, DRAG_HINT_OFFSET_Y);
    this.positionAnchoredNode(this.connectBrokenLink, width, height, false, 0);
  }

  /** 手指 44px 圆内优先命中最近的边界接口（全城档与所有缩放档均响应）。 */
  hitTestPort(
    screenX: number,
    screenY: number,
    hitRadiusPx = BORDER_PORT_HIT_RADIUS_PX,
  ): BorderPortHitResult | null {
    if (this.destroyed) return null;
    let best: BorderPortHitResult | null = null;
    let bestDistSq = hitRadiusPx * hitRadiusPx;
    for (const node of this.portMarkers.values()) {
      if (!node.visible) continue;
      const dx = node.screenPos.x - screenX;
      const dy = node.screenPos.y - screenY;
      const distSq = dx * dx + dy * dy;
      if (distSq <= bestDistSq) {
        bestDistSq = distSq;
        best = {
          port: node.port,
          edgeSummary: node.edgeSummary,
          screenPos: node.screenPos,
        };
      }
    }
    return best;
  }

  getPortScreenPosition(pairId: string, kind: BorderPortKind): ScreenPoint | null {
    const node = this.portMarkers.get(`${pairId}:${kind}`);
    return node ? node.screenPos : null;
  }

  getStats(): BorderOverlayStats {
    return {
      edgeBadgeCount: this.edgeBadges.size,
      portMarkerCount: this.portMarkers.size,
      riverBoatCount: this.riverBoats.length,
      mainRoadTileCount: this.mainRoadTiles.length,
      railStubHighlightTileCount: this.connectState?.railStubHighlightTiles?.length ?? 0,
      hasDragOverlay: this.dragState !== null,
      activeConnectedFlashCount: this.connectedFlashes.size,
      animationsEnabled: this.animationsEnabled,
      pulsePhase: this.resolvePulsePhase(),
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.connectedFlashes.clear();
    this.edgeBadges.clear();
    this.portMarkers.clear();
    this.riverBoats.length = 0;
    this.clearDragHintBadge();
    this.clearConnectBrokenLink();
    this.worldLayer.destroy({ children: true });
    this.screenLayer.destroy({ children: true });
  }
}
