/** 新手引导 HUD 卡片组件：底部羊皮纸向导条、跳过二次确认卡、A3b 目标小签与首次接线轻提示条。 */

import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { FirstConnectGuideStage } from '../../game/border-controller';
import type { OnboardingGoalChips, OnboardingMajorStep } from '../../game/onboarding-controller';
import { createActionButton } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  createArchitectAvatar,
  drawGoalCheckGlyph,
  drawGoalCoinGlyph,
  drawGoalHouseGlyph,
  type OnboardingTargetRect,
} from './onboarding-draw';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const BANNER_PAD_X = 12;
const BANNER_PAD_Y = 10;
const BANNER_AVATAR_W = 38;
const PROGRESS_SEG_COUNT = 5;
const PROGRESS_SEG_W = 24;
const PROGRESS_SEG_H = 6;
const PROGRESS_SEG_GAP = 6;

function stopDown(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

function drawBannerSegments(
  g: Graphics,
  startX: number,
  y: number,
  majorStep: OnboardingMajorStep,
): void {
  const stepNum = majorStep ?? 0;
  for (let i = 0; i < PROGRESS_SEG_COUNT; i += 1) {
    const segIdx = i + 1;
    const fill =
      segIdx < stepNum ? color.green : segIdx === stepNum ? color.tabActive : color.parchmentDark;
    g.roundRect(
      startX + i * (PROGRESS_SEG_W + PROGRESS_SEG_GAP),
      y,
      PROGRESS_SEG_W,
      PROGRESS_SEG_H,
      3,
    ).fill(fill);
  }
}

/** 创建底部羊皮纸向导条（左侧建筑师头像 + 醒目步骤文案 + 5 段式横向进度条，对齐 A3 标注 ②）。 */
export function createOnboardingGuideBanner(params: {
  readonly width: number;
  readonly text: string;
  readonly majorStep: OnboardingMajorStep;
}): { readonly view: Container; readonly height: number } {
  const view = new Container();
  view.label = 'onboarding-guide-banner';
  const textX = BANNER_PAD_X + BANNER_AVATAR_W + space.s;
  const textMaxW = Math.max(120, params.width - textX - BANNER_PAD_X);

  const label = createText(
    params.text,
    {
      fill: color.ink,
      fontSize: fontSize.body,
      fontWeight: 'bold',
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: textMaxW,
      lineHeight: 20,
    },
    false,
  );
  label.label = 'onboarding-banner-text';

  const textBlockH = Math.ceil(label.height) + 8 + PROGRESS_SEG_H;
  const height = Math.max(66, BANNER_PAD_Y * 2 + textBlockH);

  const frame = new Graphics();
  frame
    .roundRect(0, 3, params.width, height, radius.l)
    .fill({ color: color.scrim, alpha: 0.28 })
    .roundRect(0, 0, params.width, height, radius.l)
    .fill(color.parchment)
    .stroke({ color: color.gold, width: 2.5 })
    .roundRect(3, 3, params.width - 6, height - 6, radius.m)
    .stroke({ color: color.parchmentBorder, width: 1.2 });
  drawBannerSegments(frame, textX, BANNER_PAD_Y + Math.ceil(label.height) + 7, params.majorStep);
  view.addChild(frame);

  const avatar = createArchitectAvatar();
  avatar.position.set(BANNER_PAD_X, Math.round((height - 40) / 2));
  label.position.set(textX, BANNER_PAD_Y);
  view.addChild(avatar, label);

  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, params.width, height);
  stopDown(view);
  return { view, height };
}

function appendSkipConfirmButtons(
  card: Container,
  cardW: number,
  cardH: number,
  callbacks: { readonly onContinue: () => void; readonly onConfirmSkip: () => void },
): void {
  const btnW = Math.floor((cardW - space.m * 2 - space.s) / 2);
  const btnY = cardH - space.m - size.minTouch;
  const continueBtn = createActionButton({
    label: '接着学',
    variant: 'green',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.body,
    onPress: callbacks.onContinue,
  });
  continueBtn.label = 'onboarding-skip-continue-btn';
  continueBtn.position.set(space.m, btnY);

  const confirmBtn = createActionButton({
    label: '跳过',
    variant: 'cyan',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.body,
    onPress: callbacks.onConfirmSkip,
  });
  confirmBtn.label = 'onboarding-skip-confirm-btn';
  confirmBtn.position.set(space.m + btnW + space.s, btnY);
  card.addChild(continueBtn, confirmBtn);
}

/** 创建点击“跳过”后在胶囊/跳过按钮下方弹出的羊皮纸二次确认卡（对齐 A3 标注 ④）。 */
export function createSkipConfirmCard(params: {
  readonly metrics: UiLayoutMetrics;
  readonly anchorRect: OnboardingTargetRect;
  readonly onContinue: () => void;
  readonly onConfirmSkip: () => void;
}): Container {
  const card = new Container();
  card.label = 'onboarding-skip-confirm-card';
  const cardW = Math.min(224, params.metrics.width - space.l * 2);
  const cardH = 128;

  const frame = new Graphics()
    .roundRect(0, 3, cardW, cardH, radius.l)
    .fill({ color: color.scrim, alpha: 0.34 })
    .roundRect(0, 0, cardW, cardH, radius.l)
    .fill(color.parchment)
    .stroke({ color: color.gold, width: 2.5 })
    .roundRect(3, 3, cardW - 6, cardH - 6, radius.m)
    .stroke({ color: color.parchmentBorder, width: 1.2 });
  const title = createText(
    '跳过新手引导?',
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.position.set(space.m, space.m);
  const subtitle = createText(
    '设置里可以重看',
    { fill: color.brownMuted, fontSize: fontSize.caption },
    false,
  );
  subtitle.position.set(space.m, space.m + 24);
  card.addChild(frame, title, subtitle);
  appendSkipConfirmButtons(card, cardW, cardH, params);

  card.eventMode = 'static';
  card.hitArea = new Rectangle(0, 0, cardW, cardH);
  stopDown(card);
  const maxX = Math.max(space.s, params.metrics.width - cardW - space.s);
  const x = Math.max(
    space.s,
    Math.min(maxX, params.anchorRect.x + params.anchorRect.width - cardW),
  );
  const y = Math.min(
    params.metrics.height - params.metrics.bottom - cardH - space.m,
    params.anchorRect.y + params.anchorRect.height + space.s,
  );
  card.position.set(Math.round(x), Math.round(y));
  return card;
}

function appendChipSeparator(parent: Container, x: number, h: number): number {
  const sep = createText(
    '›',
    { fill: color.goldLight, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  sep.anchor.set(0.5, 0.5);
  sep.position.set(x + 6, h / 2 - 1);
  parent.addChild(sep);
  return x + 14;
}

function createIconGoalChip(
  label: string,
  drawIcon: (g: Graphics, cx: number, cy: number) => void,
  done: boolean,
): { readonly view: Container; readonly width: number } {
  const chip = new Container();
  chip.label = label;
  const g = new Graphics();
  drawIcon(g, 8, 11);
  drawGoalCheckGlyph(g, 25, 11, done);
  chip.addChild(g);
  return { view: chip, width: 34 };
}

function createLevel2GoalChip(done: boolean): { readonly view: Container; readonly width: number } {
  const chip = new Container();
  chip.label = 'onboarding-goal-chip-level2';
  const text = createText(
    'Lv2',
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  text.anchor.set(0, 0.5);
  text.position.set(0, 11);
  const g = new Graphics();
  const statusX = Math.ceil(text.width) + 10;
  drawGoalCheckGlyph(g, statusX, 11, done);
  chip.addChild(text, g);
  return { view: chip, width: statusX + 8 };
}

/** 创建 A3b 第 4–5 步左上徽章下方紧凑目标小签：`🏠 [✓/○] › 🪙 [✓/○] › Lv2 [✓/○]`。 */
export function createOnboardingGoalChipsBar(chips: OnboardingGoalChips): Container {
  const bar = new Container();
  bar.label = 'onboarding-goal-chips';
  const h = 30;
  const padX = 10;
  const inner = new Container();
  let cursorX = padX;

  const buildingChip = createIconGoalChip(
    'onboarding-goal-chip-building',
    drawGoalHouseGlyph,
    chips.buildingGrown,
  );
  buildingChip.view.position.set(cursorX, 4);
  inner.addChild(buildingChip.view);
  cursorX += buildingChip.width;

  cursorX = appendChipSeparator(inner, cursorX, h);

  const taxChip = createIconGoalChip(
    'onboarding-goal-chip-tax',
    drawGoalCoinGlyph,
    chips.firstTaxReceived,
  );
  taxChip.view.position.set(cursorX, 4);
  inner.addChild(taxChip.view);
  cursorX += taxChip.width;

  cursorX = appendChipSeparator(inner, cursorX, h);

  const lv2Chip = createLevel2GoalChip(chips.level2Reached);
  lv2Chip.view.position.set(cursorX, 4);
  inner.addChild(lv2Chip.view);
  cursorX += lv2Chip.width + padX;

  bar.addChild(
    new Graphics()
      .roundRect(0, 2, cursorX, h, h / 2)
      .fill({ color: color.scrim, alpha: 0.25 })
      .roundRect(0, 0, cursorX, h, h / 2)
      .fill({ color: color.navy, alpha: 0.94 })
      .stroke({ color: color.gold, width: 1.6 }),
    inner,
  );
  return bar;
}

function createCloseHintButton(onDismiss: () => void): ButtonContainer {
  const dim = 28;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .circle(dim / 2, dim / 2, dim / 2)
      .fill(color.parchmentDark)
      .stroke({ color: color.parchmentBorder, width: 1.4 }),
  );
  const cross = createText(
    '×',
    { fill: color.brown, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  cross.anchor.set(0.5, 0.5);
  cross.position.set(dim / 2, dim / 2 - 0.5);
  visual.addChild(cross);

  const btn = new ButtonContainer(visual);
  btn.label = 'onboarding-first-connect-close';
  const pad = Math.ceil((size.minTouch - dim) / 2);
  btn.hitArea = new Rectangle(-pad, -pad, size.minTouch, size.minTouch);
  stopDown(btn);
  btn.onPress.connect(() => {
    onDismiss();
  });
  return btn;
}

const FIRST_CONNECT_COPY: Readonly<Record<'g2_button' | 'g3_d4b_place', string>> = {
  g2_button: '第一次接线头：点“去接上”拿起对应工具连上邻居',
  g3_d4b_place: '放到高亮位置并点 ✓ 确认，就能和邻居连通',
};

/** 创建首次“去接上”两段羊皮纸轻提示条（带 `×` 关闭按钮，不阻断正常建造与点击）。 */
export function createFirstConnectHintBar(params: {
  readonly stage: Exclude<FirstConnectGuideStage, 'idle' | 'done'>;
  readonly maxWidth: number;
  readonly onDismiss: () => void;
}): { readonly view: Container; readonly width: number; readonly height: number } {
  const view = new Container();
  view.label = `onboarding-first-connect-${params.stage}`;
  const closeAreaW = 34;
  const textMaxW = Math.max(150, params.maxWidth - space.m * 2 - closeAreaW);
  const text = createText(
    FIRST_CONNECT_COPY[params.stage],
    {
      fill: color.ink,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: textMaxW,
      lineHeight: 19,
    },
    false,
  );
  text.label = 'onboarding-first-connect-text';

  const width = Math.min(params.maxWidth, Math.ceil(text.width) + space.m * 2 + closeAreaW);
  const height = Math.max(46, Math.ceil(text.height) + space.m * 2);

  view.addChild(
    new Graphics()
      .roundRect(0, 2, width, height, radius.m)
      .fill({ color: color.scrim, alpha: 0.25 })
      .roundRect(0, 0, width, height, radius.m)
      .fill(color.parchment)
      .stroke({ color: color.gold, width: 2.2 })
      .roundRect(3, 3, width - 6, height - 6, radius.s)
      .stroke({ color: color.parchmentBorder, width: 1 }),
  );

  text.position.set(space.m, Math.round((height - text.height) / 2));
  const closeBtn = createCloseHintButton(params.onDismiss);
  closeBtn.position.set(width - space.s - 28, Math.round((height - 28) / 2));
  view.addChild(text, closeBtn);
  return { view, width, height };
}
