/**
 * I1 / I1b 地区地图 4×4 等距网格、外围邻区轮廓、河网/高速/铁路双向连线、
 * 城市小天际线、空位“＋”与邀请留位灰色人形占位的矢量绘制模块。
 */

import type {
  CrossRegionInviteSlot,
  RegionMapLink,
  RegionMapSlot,
  WorldRegionMapResult,
} from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { formatInviteRemainingTime } from '../../game/social-map-types';
import { resolveCityDisplayName } from '../../game/start-flow-types';
import { drawBorderSproutIcon } from '../../render/border-overlay-draw';
import { createOfflineBadge } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createSystemAvatarBadge } from './my-city-icons';
import { CLIMATE_META } from './social-map-shared';

const { color, fontSize, size } = tokens;

/** 4×4 等距单格菱形宽高（逻辑像素）。 */
export const REGION_TILE_W = 84;
export const REGION_TILE_H = 44;

const CITY_HIT_SIZE = Math.max(size.minTouch, 48);
const PLUS_RADIUS = 16;
const HOLD_RADIUS = 14;
const HOLD_CENTER_OFFSET_Y = -5;
const HOLD_PILL_FONT_SIZE = fontSize.xs - 2;
const HOLD_PILL_HEIGHT = 15;
const HOLD_PILL_PAD_X = 8;
const HOLD_PILL_GAP = 1;
const HOLD_LIMIT_TAG_HEIGHT = 20;
const HOLD_LIMIT_TAG_OFFSET_X = -6;
const HOLD_LIMIT_TAG_GAP = 3;

export interface IsoPoint {
  readonly x: number;
  readonly y: number;
}

/** 将 4×4 网格浮点坐标转换为以地区中心为原点的等距坐标。 */
export function slotToIso(gx: number, gy: number): IsoPoint {
  const cx = gx - 1.5;
  const cy = gy - 1.5;
  return {
    x: (cx - cy) * (REGION_TILE_W / 2),
    y: (cx + cy) * (REGION_TILE_H / 2),
  };
}

function findCrossAnchorSlot(
  anchorSlotId: string | undefined,
  slots: readonly RegionMapSlot[],
): RegionMapSlot | undefined {
  if (anchorSlotId) {
    const exact = slots.find((s) => s.slotId === anchorSlotId);
    if (exact) return exact;
  }
  return slots.find((s) => s.isSelf) ?? slots[0];
}

/** 计算跨区口岸空位位于 4×4 棋盘外侧的浮点网格坐标。 */
export function resolveCrossRegionGridCoord(
  cross: CrossRegionInviteSlot,
  slots: readonly RegionMapSlot[],
): { readonly gx: number; readonly gy: number } {
  const anchor = findCrossAnchorSlot(cross.anchorSlotId, slots);
  const ax = anchor?.x ?? 1;
  const ay = anchor?.y ?? 1;
  const dirCoords: Record<
    CrossRegionInviteSlot['direction'],
    { readonly gx: number; readonly gy: number }
  > = {
    north: { gx: ax, gy: -1 },
    south: { gx: ax, gy: 4 },
    west: { gx: -1, gy: ay },
    east: { gx: 4, gy: ay },
  };
  return dirCoords[cross.direction];
}

function diamondCorners(center: IsoPoint, hw: number, hh: number): number[] {
  return [
    center.x,
    center.y - hh,
    center.x + hw,
    center.y,
    center.x,
    center.y + hh,
    center.x - hw,
    center.y,
  ];
}

function drawDashedLine(
  g: Graphics,
  from: IsoPoint,
  to: IsoPoint,
  style: {
    readonly dash: number;
    readonly gap: number;
    readonly color: number;
    readonly width: number;
  },
): void {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len;
  const uy = dy / len;
  const stride = style.dash + style.gap;
  for (let d = 0; d < len; d += stride) {
    const end = Math.min(len, d + style.dash);
    g.moveTo(from.x + ux * d, from.y + uy * d).lineTo(from.x + ux * end, from.y + uy * end);
  }
  g.stroke({ color: style.color, width: style.width, cap: 'round' });
}

/** 绘制 4×4 地区外围的淡色相邻陆地/海域底片（不写邻区名）及本地区虚线边界。 */
function drawOuterBackdropAndBoundary(g: Graphics, regionMap: WorldRegionMapResult): void {
  const hasCoastal = regionMap.slots.some((s) => s.coastal);
  // 外围一圈 6×6 淡色相邻格轮廓
  for (let gy = -1; gy <= 4; gy += 1) {
    for (let gx = -1; gx <= 4; gx += 1) {
      if (gx >= 0 && gx < 4 && gy >= 0 && gy < 4) continue;
      const center = slotToIso(gx, gy);
      const isSeaSide = hasCoastal && (gy === 4 || gx === 4);
      const fillColor = isSeaSide ? 0x3b768f : 0x456b63;
      g.poly(diamondCorners(center, REGION_TILE_W / 2, REGION_TILE_H / 2))
        .fill({ color: fillColor, alpha: 0.45 })
        .stroke({ color: 0x608a80, width: 0.8, alpha: 0.35 });
    }
  }
}

function resolveSlotFillColor(
  slot: RegionMapSlot,
  climate: WorldRegionMapResult['region']['climate'],
): number {
  const meta = CLIMATE_META[climate];
  if (slot.hasForest) return meta.tileForest;
  if (slot.hasMountain) return 0xb2b09e;
  if (slot.coastal) return 0xc5d6a4;
  return (slot.x + slot.y) % 2 === 0 ? meta.tileBase : meta.tileLight;
}

function drawSlotTerrainDetails(g: Graphics, slot: RegionMapSlot, center: IsoPoint): void {
  if (slot.hasMountain) {
    g.poly([center.x - 16, center.y + 4, center.x - 8, center.y - 9, center.x, center.y + 4]).fill({
      color: 0x8f8a78,
      alpha: 0.72,
    });
    g.poly([
      center.x - 11,
      center.y - 3,
      center.x - 8,
      center.y - 9,
      center.x - 5,
      center.y - 3,
    ]).fill({
      color: 0xf4f4f0,
      alpha: 0.75,
    });
  }
  if (slot.hasForest) {
    const trees: readonly [number, number][] = [
      [-15, 2],
      [14, -1],
      [10, 7],
    ];
    for (const [ox, oy] of trees) {
      g.circle(center.x + ox, center.y + oy, 4.2).fill({ color: 0x4a7d3c, alpha: 0.75 });
    }
  }
  if (slot.coastal) {
    g.poly([
      center.x + REGION_TILE_W * 0.14,
      center.y + REGION_TILE_H * 0.22,
      center.x + REGION_TILE_W * 0.5,
      center.y,
      center.x,
      center.y + REGION_TILE_H * 0.5,
    ]).fill({ color: 0x5eb2de, alpha: 0.65 });
  }
}

/** 绘制 16 格等距地形色块与本地区虚线外边界。 */
function drawRegionTiles(g: Graphics, regionMap: WorldRegionMapResult): void {
  drawOuterBackdropAndBoundary(g, regionMap);

  for (const slot of regionMap.slots) {
    const center = slotToIso(slot.x, slot.y);
    const fill = resolveSlotFillColor(slot, regionMap.region.climate);
    g.poly(diamondCorners(center, REGION_TILE_W / 2, REGION_TILE_H / 2))
      .fill(fill)
      .stroke({ color: 0xffffff, width: 1, alpha: 0.35 });
    drawSlotTerrainDetails(g, slot, center);
  }

  // 本地区 4×4 虚线外框
  const top = slotToIso(-0.5, -0.5);
  const right = slotToIso(3.5, -0.5);
  const bottom = slotToIso(3.5, 3.5);
  const left = slotToIso(-0.5, 3.5);
  const dashStyle = { dash: 6, gap: 5, color: 0xf4f7ec, width: 2 };
  drawDashedLine(g, top, right, dashStyle);
  drawDashedLine(g, right, bottom, dashStyle);
  drawDashedLine(g, bottom, left, dashStyle);
  drawDashedLine(g, left, top, dashStyle);
}

function drawEdgeRiverSegments(g: Graphics, slots: readonly RegionMapSlot[]): void {
  const edgeMid = (cx: number, cy: number, dir: 'N' | 'E' | 'S' | 'W'): IsoPoint => {
    const hw = REGION_TILE_W / 4;
    const hh = REGION_TILE_H / 4;
    if (dir === 'N') return { x: cx + hw, y: cy - hh };
    if (dir === 'S') return { x: cx - hw, y: cy + hh };
    if (dir === 'E') return { x: cx + hw, y: cy + hh };
    return { x: cx - hw, y: cy - hh };
  };
  for (const slot of slots) {
    if (slot.riverEdges.length === 0) continue;
    const c = slotToIso(slot.x, slot.y);
    for (const dir of slot.riverEdges) {
      const m = edgeMid(c.x, c.y, dir);
      g.moveTo(c.x, c.y).lineTo(m.x, m.y).stroke({ color: 0x3fa4e0, width: 5.5, cap: 'round' });
    }
  }
}

/** 严格按 `regionMap.links` 绘制双向连通线（蓝色河网、灰色高速、棕色铁路）。 */
function drawRegionLinks(
  g: Graphics,
  slotsById: ReadonlyMap<string, RegionMapSlot>,
  links: readonly RegionMapLink[],
  allSlots: readonly RegionMapSlot[],
): void {
  drawEdgeRiverSegments(g, allSlots);
  for (const link of links) {
    const fromSlot = slotsById.get(link.fromSlotId);
    const toSlot = slotsById.get(link.toSlotId);
    if (!fromSlot || !toSlot) continue;
    const a = slotToIso(fromSlot.x, fromSlot.y);
    const b = slotToIso(toSlot.x, toSlot.y);
    if (link.kind === 'river') {
      g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: 0x3fa4e0, width: 6, cap: 'round' });
    } else if (link.kind === 'highway') {
      g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: 0x626b73, width: 5, cap: 'round' });
      g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: 0xd8dee3, width: 1.2, cap: 'round' });
    } else {
      // rail: 棕色铁轨与浅色枕木虚线
      g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: 0x7c5032, width: 4.5, cap: 'butt' });
      drawDashedLine(g, a, b, { dash: 3, gap: 4, color: 0xf4ead8, width: 1.8 });
    }
  }
}

/** 按等级画高低不等的小天际线建筑群（Lv1–Lv10 高度和塔楼数随等级增长）。 */
function drawMiniCitySkyline(
  g: Graphics,
  cx: number,
  cy: number,
  level: number,
  isSelf: boolean,
): void {
  const clamped = Math.max(1, Math.min(10, level));
  const baseH = 7 + clamped * 2.2;
  const fillMain = isSelf ? 0x326f8f : 0xcbc2ae;
  const fillSide = isSelf ? 0x22516b : 0x9e9582;
  const roof = isSelf ? color.goldLight : 0xe8e2d5;

  const towers: readonly [number, number, number][] =
    clamped >= 6
      ? [
          [-13, 6, baseH * 0.65],
          [-6, 7, baseH * 1.05],
          [2, 7, baseH * 0.9],
          [10, 6, baseH * 0.58],
        ]
      : clamped >= 3
        ? [
            [-10, 6, baseH * 0.7],
            [-3, 7, baseH],
            [5, 6, baseH * 0.62],
          ]
        : [
            [-6, 6, baseH * 0.8],
            [1, 6, baseH * 0.6],
          ];

  for (const [ox, w, h] of towers) {
    const x = cx + ox;
    const y = cy - 2 - h;
    g.roundRect(x, y, w, h, 1.2).fill(fillMain).stroke({ color: fillSide, width: 1 });
    g.rect(x + 1, y + 1, Math.max(2, w - 2), 2).fill(roof);
  }
}

function createCityNameTag(name: string, isSelf: boolean): Container {
  const tag = new Container();
  const label = createText(
    name,
    {
      fill: isSelf ? color.navyDark : color.ink,
      fontSize: fontSize.xs,
      fontWeight: 'bold',
    },
    false,
  );
  const w = Math.ceil(label.width) + 10;
  const h = 18;
  tag.addChild(
    new Graphics()
      .roundRect(-w / 2, 0, w, h, 4)
      .fill({ color: isSelf ? color.goldBright : 0xfbf8f0, alpha: 0.94 })
      .stroke({ color: isSelf ? color.goldStroke : color.parchmentBorder, width: 1.2 }),
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(0, h / 2);
  tag.addChild(label);
  return tag;
}

/** 在地形层按等距前后顺序绘制本城金框与各城市小天际线建筑群。 */
function drawRegionCitySkylines(g: Graphics, slots: readonly RegionMapSlot[]): void {
  for (const slot of slots) {
    if (!slot.city || !slot.isSelf) continue;
    const center = slotToIso(slot.x, slot.y);
    g.poly(diamondCorners(center, REGION_TILE_W / 2 - 2, REGION_TILE_H / 2 - 1)).stroke({
      color: color.goldBright,
      width: 3,
    });
  }
  const citySlots = slots
    .filter((slot) => slot.city !== undefined)
    .sort((a, b) => a.x + a.y - (b.x + b.y));
  for (const slot of citySlots) {
    if (!slot.city) continue;
    const center = slotToIso(slot.x, slot.y);
    drawMiniCitySkyline(g, center.x, center.y + 2, slot.city.level, slot.isSelf);
  }
}

function createCitySlotBadge(params: {
  readonly slot: RegionMapSlot;
  readonly center: IsoPoint;
  readonly nowMs: number;
  readonly onTapCity: (slotId: string) => void;
}): Container {
  const { slot, center, nowMs, onTapCity } = params;
  const city = slot.city;
  if (!city) return new Container();

  const visual = new Container();

  if (city.friendStatus === 'accepted' && !slot.isSelf) {
    const avatar = createSystemAvatarBadge(city.avatarId, 11);
    avatar.label = `region-city-friend-avatar-${slot.slotId}`;
    avatar.position.set(10, -24);
    visual.addChild(avatar);
  }

  if (city.protectedUntil > nowMs) {
    const sprout = new Graphics();
    sprout.label = `region-city-sprout-${slot.slotId}`;
    sprout.circle(-16, -14, 8).fill(color.sproutBg).stroke({ color: color.sproutText, width: 1 });
    drawBorderSproutIcon(sprout, -16, -14, 0.8);
    visual.addChild(sprout);
  }

  const displayName = resolveCityDisplayName(city, city.avatarId);
  const nameTag = createCityNameTag(displayName, slot.isSelf);
  nameTag.position.set(0, 4);
  visual.addChild(nameTag);

  if (slot.isSelf) {
    visual.label = `region-slot-self-${slot.slotId}`;
    visual.position.set(center.x, center.y);
    return visual;
  }

  const btn = new ButtonContainer(visual);
  btn.label = `region-slot-city-${slot.slotId}`;
  btn.position.set(center.x, center.y);
  btn.hitArea = new Rectangle(-CITY_HIT_SIZE / 2, -CITY_HIT_SIZE / 2, CITY_HIT_SIZE, CITY_HIT_SIZE);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(() => {
    onTapCity(slot.slotId);
  });
  return btn;
}

function createPlusSlotButton(params: {
  readonly slotId: string;
  readonly center: IsoPoint;
  readonly isCrossRegion: boolean;
  readonly atHoldLimit: boolean;
  readonly isOffline: boolean;
  readonly loading: boolean;
  readonly onTapInvite: (slotId: string) => void;
}): ButtonContainer {
  const { slotId, center, isCrossRegion, atHoldLimit, isOffline, loading, onTapInvite } = params;
  const muted = atHoldLimit || isOffline;
  const visual = new Container();
  const r = PLUS_RADIUS;
  const g = new Graphics();
  g.circle(0, 2, r).fill({ color: color.scrim, alpha: 0.24 });
  g.circle(0, 0, r)
    .fill(muted ? color.grayLight : color.inputBg)
    .stroke({ color: muted ? color.grayBorder : color.goldStroke, width: 2 });
  if (isCrossRegion) {
    g.circle(0, 0, r + 3).stroke({ color: color.goldLight, width: 1.2, alpha: 0.8 });
  }
  const plusColor = muted ? color.grayText : color.brown;
  g.moveTo(-6, 0).lineTo(6, 0).moveTo(0, -6).lineTo(0, 6).stroke({
    color: plusColor,
    width: 2.6,
    cap: 'round',
  });
  visual.addChild(g);

  if (isOffline) {
    const off = createOfflineBadge(14);
    off.label = `region-invite-offline-${slotId}`;
    off.position.set(r - 10, -r - 3);
    visual.addChild(off);
  }
  if (loading) {
    visual.alpha = 0.72;
  }

  const btn = new ButtonContainer(visual);
  btn.label = isCrossRegion ? `region-cross-invite-${slotId}` : `region-slot-invite-${slotId}`;
  btn.position.set(center.x, center.y);
  btn.enabled = !isOffline && !loading;
  btn.hitArea = new Rectangle(-size.minTouch / 2, -size.minTouch / 2, size.minTouch, size.minTouch);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(() => {
    onTapInvite(slotId);
  });
  return btn;
}

function createHoldSlotMarker(params: {
  readonly slotId: string;
  readonly center: IsoPoint;
  readonly isCrossRegion: boolean;
  readonly isSelfHold: boolean;
  readonly expiresAt: number;
  readonly nowMs: number;
  readonly onTapHold: (slotId: string, isCrossRegion: boolean) => void;
}): Container {
  const { slotId, center, isCrossRegion, isSelfHold, expiresAt, nowMs, onTapHold } = params;
  const visual = new Container();
  const r = HOLD_RADIUS;
  const cy = HOLD_CENTER_OFFSET_Y;
  const g = new Graphics();
  g.circle(0, cy + 2, r).fill({ color: color.scrim, alpha: 0.24 });
  g.circle(0, cy, r)
    .fill(color.grayLight)
    .stroke({ color: isSelfHold ? color.gold : color.grayBorder, width: 2 });
  // 灰色人形占位轮廓（对方未进游戏，不画动物头像）
  g.circle(0, cy - 3.5, 4).fill(color.gray);
  g.roundRect(-6.5, cy + 1.5, 13, 7.5, 4).fill(color.gray);
  visual.addChild(g);

  const remText = createText(
    formatInviteRemainingTime(expiresAt, nowMs),
    { fill: color.textPrimary, fontSize: HOLD_PILL_FONT_SIZE, fontWeight: 'bold' },
    false,
  );
  const pillW = Math.ceil(remText.width) + HOLD_PILL_PAD_X;
  const pillH = HOLD_PILL_HEIGHT;
  const pill = new Container();
  pill.label = `region-hold-remaining-${slotId}`;
  pill.addChild(
    new Graphics()
      .roundRect(-pillW / 2, 0, pillW, pillH, pillH / 2)
      .fill(color.navyDark)
      .stroke({ color: color.gold, width: 1.2 }),
  );
  remText.anchor.set(0.5, 0.5);
  remText.position.set(0, pillH / 2);
  pill.addChild(remText);
  pill.position.set(0, cy + r + HOLD_PILL_GAP);
  visual.addChild(pill);

  if (!isSelfHold) {
    visual.label = `region-slot-hold-${slotId}`;
    visual.position.set(center.x, center.y);
    return visual;
  }

  const btn = new ButtonContainer(visual);
  btn.label = `region-slot-hold-${slotId}`;
  btn.position.set(center.x, center.y);
  btn.hitArea = new Rectangle(-size.minTouch / 2, -size.minTouch / 2, size.minTouch, size.minTouch);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(() => {
    onTapHold(slotId, isCrossRegion);
  });
  return btn;
}

export interface RegionMapWorldBuildOptions {
  readonly regionMap: WorldRegionMapResult;
  readonly nowMs: number;
  readonly isOffline: boolean;
  readonly invitingSlotId: string | null;
  readonly holdLimitHintVisible: boolean;
  readonly lastLimitSlotId: string | null;
  readonly onTapCity: (slotId: string) => void;
  readonly onTapInvite: (slotId: string) => void;
  readonly onTapHold: (slotId: string, isCrossRegion: boolean) => void;
}

function createHoldLimitTag(activeCount: number, maxCount: number): Container {
  const tag = new Container();
  tag.label = 'region-hold-limit-tag';
  const label = createText(
    `${String(activeCount)}/${String(maxCount)}`,
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const w = Math.ceil(label.width) + 14;
  const h = HOLD_LIMIT_TAG_HEIGHT;
  tag.addChild(
    new Graphics()
      .roundRect(-w / 2, 0, w, h, h / 2)
      .fill(color.navyDark)
      .stroke({ color: color.gold, width: 1.5 }),
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(0, h / 2);
  tag.addChild(label);
  return tag;
}

function appendSlotMarkers(
  badgeLayer: Container,
  opts: RegionMapWorldBuildOptions,
  positions: Map<string, IsoPoint>,
): void {
  const { regionMap, nowMs, isOffline, invitingSlotId, onTapCity, onTapInvite, onTapHold } = opts;
  const atLimit = regionMap.activeHoldCount >= regionMap.maxHoldCount;

  for (const slot of regionMap.slots) {
    const center = slotToIso(slot.x, slot.y);
    positions.set(slot.slotId, center);
    if (slot.city) {
      badgeLayer.addChild(createCitySlotBadge({ slot, center, nowMs, onTapCity }));
    } else if (slot.inviteHold) {
      badgeLayer.addChild(
        createHoldSlotMarker({
          slotId: slot.slotId,
          center,
          isCrossRegion: false,
          isSelfHold: slot.inviteHold.isSelf,
          expiresAt: slot.inviteHold.expiresAt,
          nowMs,
          onTapHold,
        }),
      );
    } else if (slot.canInvite) {
      badgeLayer.addChild(
        createPlusSlotButton({
          slotId: slot.slotId,
          center,
          isCrossRegion: false,
          atHoldLimit: atLimit,
          isOffline,
          loading: invitingSlotId === slot.slotId,
          onTapInvite,
        }),
      );
    }
  }
}

function appendCrossRegionMarkers(
  badgeLayer: Container,
  opts: RegionMapWorldBuildOptions,
  positions: Map<string, IsoPoint>,
): void {
  const { regionMap, nowMs, isOffline, invitingSlotId, onTapInvite, onTapHold } = opts;
  const atLimit = regionMap.activeHoldCount >= regionMap.maxHoldCount;
  for (const cross of regionMap.crossRegionInviteSlots) {
    const { gx, gy } = resolveCrossRegionGridCoord(cross, regionMap.slots);
    const center = slotToIso(gx, gy);
    positions.set(cross.slotId, center);
    if (cross.inviteHold) {
      badgeLayer.addChild(
        createHoldSlotMarker({
          slotId: cross.slotId,
          center,
          isCrossRegion: true,
          isSelfHold: cross.inviteHold.isSelf,
          expiresAt: cross.inviteHold.expiresAt,
          nowMs,
          onTapHold,
        }),
      );
    } else if (cross.canInvite) {
      badgeLayer.addChild(
        createPlusSlotButton({
          slotId: cross.slotId,
          center,
          isCrossRegion: true,
          atHoldLimit: atLimit,
          isOffline,
          loading: invitingSlotId === cross.slotId,
          onTapInvite,
        }),
      );
    }
  }
}

/** 构造整个 4×4 等距地区地图世界层，并返回各槽位的世界坐标映射供浮层气泡定位。 */
export function buildRegionMapWorld(opts: RegionMapWorldBuildOptions): {
  readonly world: Container;
  readonly slotPositions: ReadonlyMap<string, IsoPoint>;
} {
  const world = new Container();
  world.label = 'region-map-world';
  const positions = new Map<string, IsoPoint>();
  const { regionMap } = opts;
  const slotsById = new Map(regionMap.slots.map((s) => [s.slotId, s] as const));

  // 底层：底图地皮、双向连线、本城金框与所有城市建筑天际线
  const terrainLayer = new Container();
  terrainLayer.label = 'region-map-terrain-layer';
  const baseG = new Graphics();
  drawRegionTiles(baseG, regionMap);
  drawRegionLinks(baseG, slotsById, regionMap.links, regionMap.slots);
  const skylineG = new Graphics();
  skylineG.label = 'region-map-skylines';
  drawRegionCitySkylines(skylineG, regionMap.slots);
  terrainLayer.addChild(baseG, skylineG);

  // 顶层：城市名牌、好友角标、保护期嫩芽、空位“＋”、留位占位及 3/3 提示胶囊
  const badgeLayer = new Container();
  badgeLayer.label = 'region-map-badge-layer';
  appendSlotMarkers(badgeLayer, opts, positions);
  appendCrossRegionMarkers(badgeLayer, opts, positions);

  if (opts.holdLimitHintVisible) {
    const fallbackPlus = regionMap.slots.find((s) => s.canInvite && !s.inviteHold && !s.city);
    const anchorPos = (opts.lastLimitSlotId ? positions.get(opts.lastLimitSlotId) : undefined) ??
      (fallbackPlus ? positions.get(fallbackPlus.slotId) : { x: 0, y: 0 }) ?? { x: 0, y: 0 };
    const limitTag = createHoldLimitTag(regionMap.activeHoldCount, regionMap.maxHoldCount);
    limitTag.position.set(
      anchorPos.x + HOLD_LIMIT_TAG_OFFSET_X,
      anchorPos.y - PLUS_RADIUS - HOLD_LIMIT_TAG_HEIGHT - HOLD_LIMIT_TAG_GAP,
    );
    badgeLayer.addChild(limitTag);
  }

  world.addChild(terrainLayer, badgeLayer);
  return { world, slotPositions: positions };
}
