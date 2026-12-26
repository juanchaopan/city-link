/** B3 / B3b 升级仪式整屏：新等级落下、核心解锁依次点亮、星级上限飞向徽章、有奖时信封飞向顶栏并红点 +1；支持 0..1 关键帧定格。 */

import type { LevelUnlockItem } from '@city-link/sim';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { resolveTopBarY } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawGiftBoxIcon, drawLevelUnlockGlyph, drawStarGlyph } from './economy-icons';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

/** B3 升级仪式总动画时长（毫秒）。 */
export const LEVEL_UP_RITUAL_DURATION_MS = 1_200;

const CARD_SIZE = 68;
const CARD_GAP = 14;
const CARD_LABEL_H = 20;
const SUNBURST_RAYS = 16;

export interface LevelUpRitualOptions {
  readonly metrics: UiLayoutMetrics;
  readonly level: number;
  readonly ritualUnlocks: readonly LevelUnlockItem[];
  readonly rewardGranted: boolean;
  readonly pendingMailCountBefore: number;
  readonly initialProgress?: number;
  readonly paused?: boolean;
  readonly onClose: () => void;
}

export interface LevelUpRitualHandle {
  readonly view: Container;
  setProgress(t: number): void;
  getProgress(): number;
  setPaused(paused: boolean): void;
  step(deltaMs: number): void;
  destroy(): void;
}

interface RitualCardSpec {
  readonly id: string;
  readonly label: string;
  readonly isReward?: boolean;
  readonly item?: LevelUnlockItem;
}

interface RitualCardLayoutItem {
  readonly spec: RitualCardSpec;
  readonly node: Container;
  readonly centerX: number;
  readonly centerY: number;
}

interface RitualSceneRefs {
  readonly metrics: UiLayoutMetrics;
  readonly rewardGranted: boolean;
  readonly pendingMailCountBefore: number;
  readonly bg: Graphics;
  readonly levelNum: ReturnType<typeof createText>;
  readonly levelNumTargetY: number;
  readonly placedCards: readonly RitualCardLayoutItem[];
  readonly trailLayer: Graphics;
  readonly starCard: RitualCardLayoutItem | null;
  readonly flyingStar: Graphics | null;
  readonly rewardCard: RitualCardLayoutItem | null;
  readonly flyingReward: Graphics | null;
  readonly badgeDest: { readonly x: number; readonly y: number };
  readonly mailDest: { readonly x: number; readonly y: number };
  readonly setMailCount: (count: number) => void;
  readonly noRewardNote: ReturnType<typeof createText> | null;
  readonly hintText: ReturnType<typeof createText>;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function easeOutCubic(t: number): number {
  const c = clamp01(t);
  return 1 - (1 - c) ** 3;
}

function drawSunburstBackground(width: number, height: number): Graphics {
  const g = new Graphics();
  g.rect(0, 0, width, height).fill(color.gold);
  const cx = width / 2;
  const cy = height * 0.36;
  const maxR = Math.hypot(width, height);
  const step = (Math.PI * 2) / SUNBURST_RAYS;
  for (let i = 0; i < SUNBURST_RAYS; i += 2) {
    const a0 = i * step;
    const a1 = a0 + step;
    g.poly([
      cx,
      cy,
      cx + Math.cos(a0) * maxR,
      cy + Math.sin(a0) * maxR,
      cx + Math.cos(a1) * maxR,
      cy + Math.sin(a1) * maxR,
    ]).fill({ color: color.goldBright, alpha: 0.45 });
  }
  return g;
}

function createBadgeTarget(level: number, x: number, y: number): Container {
  const target = new Container();
  target.label = 'ritual-badge-target';
  const r = 24;
  const g = new Graphics()
    .circle(r, r, r + 3)
    .fill({ color: color.goldBright, alpha: 0.5 })
    .circle(r, r, r)
    .fill(color.navyDark)
    .stroke({ color: color.goldBright, width: 3 })
    .circle(r, r, r - 5)
    .fill(color.navySurface);
  g.rect(r - 9, r - 1, 5, 10).fill(color.skyHorizon);
  g.rect(r - 2, r - 7, 5, 16).fill(color.skyTop);
  g.rect(r + 5, r - 3, 4, 12).fill(color.skyHorizon);
  target.addChild(g);

  const lvText = createText(
    String(level),
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const badge = new Graphics()
    .circle(r + 16, r + 16, 10)
    .fill(color.gold)
    .stroke({ color: color.brown, width: 1.4 });
  lvText.anchor.set(0.5, 0.5);
  lvText.position.set(r + 16, r + 16);
  target.addChild(badge, lvText);
  target.position.set(x, y);
  return target;
}

function createMailTarget(
  x: number,
  y: number,
): { readonly view: Container; setCount: (count: number) => void } {
  const target = new Container();
  target.label = 'ritual-mail-target';
  const dim = size.minTouch;
  const g = new Graphics()
    .roundRect(0, 0, dim, dim, radius.m)
    .fill(color.navySurface)
    .stroke({ color: color.goldBright, width: 2 })
    .roundRect(10, 14, 24, 16, 2.5)
    .fill(color.parchment);
  g.moveTo(10, 15).lineTo(22, 23).lineTo(34, 15).stroke({ color: color.navySurface, width: 1.8 });
  target.addChild(g);

  const badgeSlot = new Container();
  badgeSlot.label = 'ritual-mail-badge';
  target.addChild(badgeSlot);
  target.position.set(x, y);

  let lastCount = -1;
  const setCount = (count: number) => {
    if (count === lastCount) return;
    lastCount = count;
    for (const child of badgeSlot.removeChildren()) child.destroy({ children: true });
    if (count <= 0) return;
    const label = createText(
      count > 99 ? '99+' : String(count),
      { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
      false,
    );
    label.label = 'ritual-mail-badge-count';
    const h = 20;
    const w = Math.max(h, Math.ceil(label.width) + 8);
    badgeSlot.addChild(
      new Graphics()
        .roundRect(0, 0, w, h, h / 2)
        .fill(color.mailBadge)
        .stroke({ color: color.textPrimary, width: 1.2 }),
    );
    label.anchor.set(0.5, 0.5);
    label.position.set(w / 2, h / 2);
    badgeSlot.addChild(label);
    badgeSlot.position.set(dim - w + 4, -5);
  };

  return { view: target, setCount };
}

function createBannerRibbon(width: number, y: number): Container {
  const ribbon = new Container();
  ribbon.label = 'ritual-banner';
  const rw = 186;
  const rh = 38;
  const g = new Graphics()
    .poly([0, 0, rw, 0, rw - 10, rh / 2, rw, rh, 0, rh, 10, rh / 2])
    .fill(color.navySurface)
    .stroke({ color: color.goldBright, width: 2 });
  const title = createText(
    '城市升级',
    { fill: color.textPrimary, fontSize: fontSize.heading, fontWeight: 'bold' },
    false,
  );
  title.anchor.set(0.5, 0.5);
  title.position.set(rw / 2, rh / 2);
  ribbon.addChild(g, title);
  ribbon.position.set(Math.round((width - rw) / 2), y);
  return ribbon;
}

function createRitualCardNode(spec: RitualCardSpec): Container {
  const card = new Container();
  card.label = spec.isReward ? 'ritual-card-reward' : `ritual-card-${spec.id}`;
  const g = new Graphics()
    .roundRect(0, 3, CARD_SIZE, CARD_SIZE, radius.m)
    .fill({ color: color.brown, alpha: 0.45 })
    .roundRect(0, 0, CARD_SIZE, CARD_SIZE, radius.m)
    .fill(color.parchment)
    .stroke({ color: color.goldStroke, width: 2 });
  if (spec.isReward) drawGiftBoxIcon(g, CARD_SIZE / 2, CARD_SIZE / 2, 1.35);
  else if (spec.item) drawLevelUnlockGlyph(g, spec.item, CARD_SIZE / 2, CARD_SIZE / 2, false);
  card.addChild(g);

  const label = createText(
    spec.label,
    { fill: color.ink, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0.5, 0);
  label.position.set(CARD_SIZE / 2, CARD_SIZE + 4);
  card.addChild(label);
  return card;
}

function drawDottedArc(
  g: Graphics,
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  control: { readonly x: number; readonly y: number },
  progress: number,
): { readonly x: number; readonly y: number } {
  const steps = 16;
  const maxStep = Math.floor(steps * clamp01(progress));
  for (let i = 0; i <= maxStep; i += 1) {
    const s = i / steps;
    const inv = 1 - s;
    const px = inv * inv * from.x + 2 * inv * s * control.x + s * s * to.x;
    const py = inv * inv * from.y + 2 * inv * s * control.y + s * s * to.y;
    g.circle(px, py, 2.2).fill({ color: color.textPrimary, alpha: 0.72 });
  }
  const t = clamp01(progress);
  const inv = 1 - t;
  return {
    x: inv * inv * from.x + 2 * inv * t * control.x + t * t * to.x,
    y: inv * inv * from.y + 2 * inv * t * control.y + t * t * to.y,
  };
}

function layoutRitualCards(
  grid: Container,
  ritualUnlocks: readonly LevelUnlockItem[],
  rewardGranted: boolean,
  viewportWidth: number,
  gridTopY: number,
): { readonly items: readonly RitualCardLayoutItem[]; readonly bottomY: number } {
  const specs: RitualCardSpec[] = ritualUnlocks.map((item) => ({
    id: item.id,
    label: item.name,
    item,
  }));
  if (rewardGranted) specs.push({ id: 'level_reward', label: '升级奖励', isReward: true });

  const maxCols = 4;
  const rows = Math.max(1, Math.ceil(specs.length / maxCols));
  const placed: RitualCardLayoutItem[] = [];
  for (let r = 0; r < rows; r += 1) {
    const rowSpecs = specs.slice(r * maxCols, (r + 1) * maxCols);
    const rowW = rowSpecs.length * CARD_SIZE + Math.max(0, rowSpecs.length - 1) * CARD_GAP;
    const startX = Math.round((viewportWidth - rowW) / 2);
    const y = gridTopY + r * (CARD_SIZE + CARD_LABEL_H + CARD_GAP);
    rowSpecs.forEach((spec, idx) => {
      const node = createRitualCardNode(spec);
      const x = startX + idx * (CARD_SIZE + CARD_GAP);
      node.position.set(x, y);
      grid.addChild(node);
      placed.push({ spec, node, centerX: x + CARD_SIZE / 2, centerY: y + CARD_SIZE / 2 });
    });
  }
  return { items: placed, bottomY: gridTopY + rows * (CARD_SIZE + CARD_LABEL_H + CARD_GAP) };
}

function updateFlightIcon(params: {
  readonly trailLayer: Graphics;
  readonly card: RitualCardLayoutItem | null;
  readonly icon: Graphics | null;
  readonly dest: { readonly x: number; readonly y: number };
  readonly control: { readonly x: number; readonly y: number };
  readonly progress: number;
  readonly startT: number;
  readonly spanT: number;
}): void {
  const { trailLayer, card, icon, dest, control, progress, startT, spanT } = params;
  if (!card || !icon) return;
  const endT = startT + spanT;
  icon.visible = progress >= startT && progress < endT + 0.04;
  if (!icon.visible) return;
  const pos = drawDottedArc(
    trailLayer,
    { x: card.centerX, y: card.centerY },
    dest,
    control,
    clamp01((progress - startT) / spanT),
  );
  icon.position.set(pos.x, pos.y);
}

function applyRitualKeyframe(refs: RitualSceneRefs, progress: number): void {
  refs.bg.alpha = 0.25 + 0.75 * easeOutCubic(progress / 0.25);
  const dropEased = easeOutCubic(progress / 0.35);
  refs.levelNum.position.set(refs.metrics.width / 2, refs.levelNumTargetY - (1 - dropEased) * 90);
  refs.levelNum.alpha = 0.15 + 0.85 * dropEased;
  const numScale = 1.28 - 0.28 * dropEased;
  refs.levelNum.scale.set(numScale, numScale);

  refs.placedCards.forEach((card, idx) => {
    const cardT = easeOutCubic((progress - (0.2 + idx * 0.06)) / 0.25);
    card.node.alpha = cardT;
    const sc = 0.7 + 0.3 * cardT;
    card.node.scale.set(sc, sc);
  });

  refs.trailLayer.clear();
  updateFlightIcon({
    trailLayer: refs.trailLayer,
    card: refs.starCard,
    icon: refs.flyingStar,
    dest: refs.badgeDest,
    control: { x: space.xl, y: refs.metrics.height * 0.36 },
    progress,
    startT: 0.4,
    spanT: 0.42,
  });
  updateFlightIcon({
    trailLayer: refs.trailLayer,
    card: refs.rewardCard,
    icon: refs.flyingReward,
    dest: refs.mailDest,
    control: { x: refs.metrics.width * 0.78, y: refs.metrics.height * 0.34 },
    progress,
    startT: 0.58,
    spanT: 0.34,
  });

  const mailDelta = refs.rewardGranted && progress >= 0.8 ? 1 : 0;
  refs.setMailCount(refs.pendingMailCountBefore + mailDelta);
  if (refs.noRewardNote) refs.noRewardNote.alpha = easeOutCubic((progress - 0.45) / 0.3);
  refs.hintText.alpha = easeOutCubic((progress - 0.7) / 0.3);
}

function createRitualAuxElements(
  view: Container,
  params: {
    readonly metrics: UiLayoutMetrics;
    readonly rewardGranted: boolean;
    readonly placedCards: readonly RitualCardLayoutItem[];
    readonly bottomY: number;
  },
) {
  const { metrics, rewardGranted, placedCards, bottomY } = params;
  const starCard = placedCards.find((c) => c.spec.item?.kind === 'star_cap') ?? null;
  const flyingStar = starCard ? new Graphics() : null;
  if (flyingStar) {
    flyingStar.label = 'ritual-flying-star';
    drawStarGlyph(flyingStar, 0, 0, 14);
    view.addChild(flyingStar);
  }
  const rewardCard = rewardGranted ? (placedCards.find((c) => c.spec.isReward) ?? null) : null;
  const flyingReward = rewardCard ? new Graphics() : null;
  if (flyingReward) {
    flyingReward.label = 'ritual-flying-reward';
    drawGiftBoxIcon(flyingReward, 0, 0, 1.0);
    view.addChild(flyingReward);
  }
  const noRewardNote = rewardGranted
    ? null
    : createText(
        '升级奖励在第一座城市领过了',
        { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
        false,
      );
  if (noRewardNote) {
    noRewardNote.label = 'ritual-no-reward-note';
    noRewardNote.anchor.set(0.5, 0);
    noRewardNote.position.set(metrics.width / 2, Math.min(metrics.height - 110, bottomY + space.m));
    view.addChild(noRewardNote);
  }
  const hintText = createText(
    '点任意处继续',
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  hintText.label = 'ritual-continue-hint';
  hintText.anchor.set(0.5, 0.5);
  hintText.position.set(metrics.width / 2, metrics.height - metrics.bottom - 34);
  view.addChild(hintText);
  return { starCard, flyingStar, rewardCard, flyingReward, noRewardNote, hintText };
}

function buildRitualScene(view: Container, options: LevelUpRitualOptions): RitualSceneRefs {
  const { metrics, level, ritualUnlocks, rewardGranted, pendingMailCountBefore } = options;
  const bg = drawSunburstBackground(metrics.width, metrics.height);
  const topY = resolveTopBarY(metrics);
  const badgeTarget = createBadgeTarget(level, space.s + 2, topY);
  const row2Y = Math.max(
    topY + 2 + 44 + 6,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 4 : 0,
  );
  const mailY = Math.max(
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + space.s : row2Y,
    row2Y,
  );
  const mailTarget = createMailTarget(metrics.width - space.s - size.minTouch, mailY);

  const bannerY = Math.round(metrics.height * 0.24);
  const banner = createBannerRibbon(metrics.width, bannerY);
  const levelNumTargetY = bannerY + 96;
  const levelNum = createText(
    String(level),
    {
      fill: color.textPrimary,
      fontSize: 78,
      fontWeight: 'bold',
      stroke: { color: color.goldStroke, width: 6 },
    },
    false,
  );
  levelNum.label = 'ritual-level-number';
  levelNum.anchor.set(0.5, 0.5);
  levelNum.position.set(metrics.width / 2, levelNumTargetY);

  const grid = new Container();
  grid.label = 'ritual-unlock-grid';
  const { items: placedCards, bottomY } = layoutRitualCards(
    grid,
    ritualUnlocks,
    rewardGranted,
    metrics.width,
    Math.round(metrics.height * 0.52),
  );
  const trailLayer = new Graphics();
  trailLayer.label = 'ritual-flight-trails';
  view.addChild(bg, badgeTarget, mailTarget.view, banner, levelNum, grid, trailLayer);

  const aux = createRitualAuxElements(view, { metrics, rewardGranted, placedCards, bottomY });
  return {
    metrics,
    rewardGranted,
    pendingMailCountBefore,
    bg,
    levelNum,
    levelNumTargetY,
    placedCards,
    trailLayer,
    ...aux,
    badgeDest: { x: badgeTarget.x + 24, y: badgeTarget.y + 24 },
    mailDest: { x: mailTarget.view.x + 21, y: mailTarget.view.y + 21 },
    setMailCount: mailTarget.setCount,
  };
}

/** 创建 B3（有奖励）/ B3b（无奖励）升级仪式整屏，暴露 `setProgress(0..1)` 与 `setPaused` 供测试精准定格。 */
export function createLevelUpRitual(options: LevelUpRitualOptions): LevelUpRitualHandle {
  const view = new Container();
  view.label = options.rewardGranted ? 'level-up-ritual-b3' : 'level-up-ritual-b3b';
  const refs = buildRitualScene(view, options);

  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, options.metrics.width, options.metrics.height);
  view.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  view.on('pointerup', (event) => {
    event.stopPropagation();
    options.onClose();
  });

  let progress = clamp01(options.initialProgress ?? 0);
  let paused = Boolean(options.paused);
  applyRitualKeyframe(refs, progress);

  return {
    view,
    setProgress(t) {
      progress = clamp01(t);
      applyRitualKeyframe(refs, progress);
    },
    getProgress: () => progress,
    setPaused(nextPaused) {
      paused = nextPaused;
    },
    step(deltaMs) {
      if (paused || deltaMs <= 0 || progress >= 1) return;
      progress = clamp01(progress + deltaMs / LEVEL_UP_RITUAL_DURATION_MS);
      applyRitualKeyframe(refs, progress);
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
