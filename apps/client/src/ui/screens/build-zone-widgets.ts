import type { DensityTier } from '@city-link/protocol';
import { type BrushZoneType, getZoneBrushUnlockLevel } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawLockIcon } from './build-icons';
import { drawZoneTypeIcon, ZONE_COLOR_MAP } from './zone-icons';

const { color, fontSize, radius, size } = tokens;

const DENSITY_BTN_DIAMETER = 42;
const DENSITY_BTN_GAP = 10;

const DEMAND_CARD_W = 112;
const DEMAND_CARD_H = 112;
const DEMAND_TRACK_W = 14;
const DEMAND_TRACK_H = 66;
const DEMAND_BAR_GAP = 10;
const DEMAND_TOP_PAD = 12;

const DEMAND_ORDER: readonly BrushZoneType[] = [
  'residential',
  'commercial',
  'industrial',
  'agricultural',
];

const DENSITY_OPTIONS: readonly { readonly id: DensityTier; readonly label: string }[] = [
  { id: 'low', label: '低' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '高' },
];

export interface DemandBarsCardHandle {
  readonly view: Container;
  readonly width: number;
  readonly height: number;
  update(demandBars: readonly [number, number, number, number]): void;
}

function stopDown(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

function createDensityCircleButton(params: {
  readonly tier: DensityTier;
  readonly label: string;
  readonly selected: boolean;
  readonly locked: boolean;
  readonly onSelect: (tier: DensityTier) => void;
}): ButtonContainer {
  const d = DENSITY_BTN_DIAMETER;
  const r = d / 2;
  const visual = new Container();
  const g = new Graphics();

  if (params.locked) {
    g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.24 });
    g.circle(r, r, r)
      .fill({ color: color.cardLockedBg, alpha: 0.88 })
      .stroke({ color: color.cardLockedBorder, width: 2 });
    drawLockIcon(g, r - 8, r, 0.72);
  } else if (params.selected) {
    g.circle(r, r, r + 3).fill({ color: color.goldBright, alpha: 0.32 });
    g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.28 });
    g.circle(r, r, r).fill(color.gold).stroke({ color: color.goldBright, width: 2.4 });
    g.ellipse(r, r - 8, r * 0.56, r * 0.24).fill({ color: color.goldBright, alpha: 0.45 });
  } else {
    g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.22 });
    g.circle(r, r, r).fill(color.parchment).stroke({ color: color.parchmentBorder, width: 2 });
  }
  visual.addChild(g);

  const txt = createText(
    params.label,
    {
      fill: params.locked ? color.grayText : color.brown,
      fontSize: fontSize.title,
      fontWeight: 'bold',
    },
    false,
  );
  txt.anchor.set(0.5, 0.5);
  txt.position.set(params.locked ? r + 6 : r, r);
  visual.addChild(txt);

  const btn = new ButtonContainer(visual);
  btn.label = `build-zone-density-${params.tier}`;
  const pad = Math.max(0, Math.ceil((size.minTouch - d) / 2));
  btn.hitArea = new Rectangle(-pad, -pad, size.minTouch, size.minTouch);
  stopDown(btn);
  btn.onPress.connect(() => {
    params.onSelect(params.tier);
  });
  return btn;
}

/** 创建 D5 划区模式第三行密度上限选择排（低/中/高；中 Lv3 锁、高 Lv6 锁；农业不显示）。 */
export function createZoneDensityCapRow(params: {
  readonly zone: Exclude<BrushZoneType, 'agricultural'>;
  readonly selected: DensityTier;
  readonly level: number;
  readonly onSelect: (tier: DensityTier) => void;
}): { readonly view: Container; readonly height: number } {
  const row = new Container();
  row.label = 'build-zone-density-row';

  DENSITY_OPTIONS.forEach((opt, idx) => {
    const unlockLevel = getZoneBrushUnlockLevel(params.zone, opt.id);
    const locked = params.level < unlockLevel;
    const btn = createDensityCircleButton({
      tier: opt.id,
      label: opt.label,
      selected: !locked && params.selected === opt.id,
      locked,
      onSelect: params.onSelect,
    });
    btn.position.set(idx * (DENSITY_BTN_DIAMETER + DENSITY_BTN_GAP), 0);
    row.addChild(btn);
  });

  return { view: row, height: DENSITY_BTN_DIAMETER };
}

function redrawDemandBarFills(
  fills: Graphics,
  demandBars: readonly [number, number, number, number],
  startX: number,
): void {
  fills.clear();
  for (let i = 0; i < 4; i += 1) {
    const zone = DEMAND_ORDER[i] ?? 'residential';
    const bps = Math.max(0, Math.min(10_000, demandBars[i] ?? 0));
    const trackX = startX + i * (DEMAND_TRACK_W + DEMAND_BAR_GAP);
    const innerH = DEMAND_TRACK_H - 4;
    const fillH = bps > 0 ? Math.max(4, Math.round((innerH * bps) / 10_000)) : 0;
    if (fillH <= 0) continue;
    const fillY = DEMAND_TOP_PAD + 2 + (innerH - fillH);
    const barColor = ZONE_COLOR_MAP[zone];
    fills.roundRect(trackX + 2, fillY, DEMAND_TRACK_W - 4, fillH, 4).fill(barColor);
  }
}

/** 创建 D5 划区模式右侧四根实时需求条卡片（住宅绿/商业蓝/工业黄/农业棕，只用条长表示需求）。 */
export function createDemandBarsCard(
  initialBars: readonly [number, number, number, number],
): DemandBarsCardHandle {
  const view = new Container();
  view.label = 'build-zone-demand-card';
  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, DEMAND_CARD_W, DEMAND_CARD_H);
  stopDown(view);

  const totalTracksW = DEMAND_TRACK_W * 4 + DEMAND_BAR_GAP * 3;
  const startX = Math.round((DEMAND_CARD_W - totalTracksW) / 2);

  const bg = new Graphics()
    .roundRect(0, 2, DEMAND_CARD_W, DEMAND_CARD_H, radius.l)
    .fill({ color: color.scrim, alpha: 0.3 })
    .roundRect(0, 0, DEMAND_CARD_W, DEMAND_CARD_H, radius.l)
    .fill({ color: color.navyDark, alpha: 0.94 })
    .stroke({ color: color.gold, width: 2 });

  for (let i = 0; i < 4; i += 1) {
    const zone = DEMAND_ORDER[i] ?? 'residential';
    const trackX = startX + i * (DEMAND_TRACK_W + DEMAND_BAR_GAP);
    bg.roundRect(trackX, DEMAND_TOP_PAD, DEMAND_TRACK_W, DEMAND_TRACK_H, DEMAND_TRACK_W / 2)
      .fill(color.navySurface)
      .stroke({ color: color.navyBorder, width: 1.2 });
    drawZoneTypeIcon(
      bg,
      zone,
      trackX + DEMAND_TRACK_W / 2,
      DEMAND_TOP_PAD + DEMAND_TRACK_H + 16,
      0.88,
    );
  }

  const fills = new Graphics();
  fills.label = 'build-zone-demand-fills';
  redrawDemandBarFills(fills, initialBars, startX);
  view.addChild(bg, fills);

  return {
    view,
    width: DEMAND_CARD_W,
    height: DEMAND_CARD_H,
    update(demandBars) {
      redrawDemandBarFills(fills, demandBars, startX);
    },
  };
}
