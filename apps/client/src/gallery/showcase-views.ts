import { Container, Graphics } from 'pixi.js';
import { createNavyBackdrop } from '../ui/components';
import { createFullScreenOverlay } from '../ui/overlay';
import type { UiLayoutMetrics } from '../ui/screens/types';
import {
  createAsyncActionButton,
  createAsyncScreenState,
  createEmptyStateView,
} from '../ui/state-views';
import { createText } from '../ui/text';
import { tokens } from '../ui/tokens';

const { color, fontSize, radius, space } = tokens;

const S1_HEADER_HEIGHT = 30;
const S4_TAB_HEIGHT = 40;
const S4_SKELETON_HEIGHT = 222;
const S4_FIXED_SPINNER_ANGLE_RAD = 0.35;

function createTitledSectionCard(
  title: string,
  width: number,
  body: Container,
  bodyHeight: number,
  bodyPadding: number,
): { readonly view: Container; readonly totalHeight: number } {
  const view = new Container();
  const totalHeight = S1_HEADER_HEIGHT + bodyPadding * 2 + bodyHeight;

  const frame = new Graphics();
  frame
    .roundRect(0, 0, width, totalHeight, radius.m)
    .fill({ color: color.emptyPanelBg, alpha: 0.72 })
    .stroke({ color: color.emptyPanelBorder, width: 1.5 });
  frame
    .roundRect(1, 1, width - 2, S1_HEADER_HEIGHT, radius.m)
    .fill(color.navyDark)
    .rect(1, S1_HEADER_HEIGHT - radius.s, width - 2, radius.s)
    .fill(color.navyDark);
  view.addChild(frame);

  const label = createText(
    title,
    { fill: color.goldLight, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0, 0.5);
  label.position.set(space.m, S1_HEADER_HEIGHT / 2);
  view.addChild(label);

  body.position.set(bodyPadding, S1_HEADER_HEIGHT + bodyPadding);
  view.addChild(body);
  return { view, totalHeight };
}

/** 构造 S1 空状态合集展示页，覆盖无好友、无历史城市、空站内信与通用空列表。 */
export function buildS1EmptyStatesShowcase(metrics: UiLayoutMetrics): Container {
  const page = new Container();
  page.label = 'gallery-screen-S1';
  page.addChild(createNavyBackdrop(metrics.width, metrics.height));

  const padX = space.l;
  const innerW = metrics.width - padX * 2;
  let cursorY = Math.max(metrics.top, metrics.capsuleBottom, space.l) + space.s;

  const friendsBody = createEmptyStateView({
    kind: 'no_friends',
    width: innerW - space.m * 2,
    height: 68,
  });
  const friendsCard = createTitledSectionCard(
    '地区地图：没有好友',
    innerW,
    friendsBody,
    68,
    space.m,
  );
  friendsCard.view.position.set(padX, cursorY);
  page.addChild(friendsCard.view);
  cursorY += friendsCard.totalHeight + space.l;

  const colGap = space.m;
  const colW = Math.floor((innerW - colGap) / 2);
  const colPad = 6;
  const colInnerW = colW - colPad * 2;
  const colBodyH = 152;
  const historyCard = createTitledSectionCard(
    'J1：没有历史城市',
    colW,
    createEmptyStateView({ kind: 'no_history', width: colInnerW, height: colBodyH }),
    colBodyH,
    colPad,
  );
  historyCard.view.position.set(padX, cursorY);

  const mailCard = createTitledSectionCard(
    '站内信：空',
    colW,
    createEmptyStateView({ kind: 'empty_mail', width: colInnerW, height: colBodyH }),
    colBodyH,
    colPad,
  );
  mailCard.view.position.set(padX + colW + colGap, cursorY);
  page.addChild(historyCard.view, mailCard.view);
  cursorY += historyCard.totalHeight + space.l;

  const listCard = createTitledSectionCard(
    '通用列表：暂无内容',
    innerW,
    createEmptyStateView({ kind: 'empty_list', width: innerW - space.m * 2, height: 152 }),
    152,
    space.m,
  );
  listCard.view.position.set(padX, cursorY);
  page.addChild(listCard.view);

  return page;
}

function drawDashedRect(
  g: Graphics,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  strokeColor: number,
): void {
  const dash = 7;
  const gap = 5;
  const stride = dash + gap;
  for (let x = rect.x + 8; x < rect.x + rect.w - 8; x += stride) {
    const endX = Math.min(rect.x + rect.w - 8, x + dash);
    g.moveTo(x, rect.y).lineTo(endX, rect.y);
    g.moveTo(x, rect.y + rect.h).lineTo(endX, rect.y + rect.h);
  }
  for (let y = rect.y + 8; y < rect.y + rect.h - 8; y += stride) {
    const endY = Math.min(rect.y + rect.h - 8, y + dash);
    g.moveTo(rect.x, y).lineTo(rect.x, endY);
    g.moveTo(rect.x + rect.w, y).lineTo(rect.x + rect.w, endY);
  }
  g.stroke({ color: strokeColor, width: 1.5, alpha: 0.8 });
}

function createS4TabRow(width: number): Container {
  const row = new Container();
  const tabW = Math.floor((width - space.s) / 2);
  const tabs: readonly { readonly label: string; readonly active: boolean }[] = [
    { label: '待处理', active: true },
    { label: '通知', active: false },
  ];

  tabs.forEach((tab, idx) => {
    const item = new Container();
    item.position.set(idx * (tabW + space.s), 0);
    item.addChild(
      new Graphics()
        .roundRect(0, 0, tabW, S4_TAB_HEIGHT, radius.s)
        .fill(tab.active ? color.tabActive : color.tabInactive)
        .stroke({ color: tab.active ? color.goldBright : color.navyBorder, width: 1.5 }),
    );
    const label = createText(
      tab.label,
      {
        fill: tab.active ? color.ink : color.textSecondary,
        fontSize: fontSize.button,
        fontWeight: 'bold',
      },
      false,
    );
    label.anchor.set(0.5, 0.5);
    label.position.set(tabW / 2, S4_TAB_HEIGHT / 2);
    item.addChild(label);
    row.addChild(item);
  });
  return row;
}

function createS4RowLabel(text: string, y: number): ReturnType<typeof createText> {
  const label = createText(
    text,
    { fill: color.textSecondary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0, 0.5);
  label.position.set(space.l, y);
  return label;
}

function createS4PanelFrame(width: number, boxH: number): Container {
  const frame = new Container();
  const boxBg = new Graphics();
  boxBg.roundRect(0, 0, width, boxH, radius.m).fill({ color: color.navyDark, alpha: 0.55 });
  drawDashedRect(boxBg, { x: 0, y: 0, w: width, h: boxH }, color.gold);
  frame.addChild(boxBg);

  const tagText = createText(
    '失败和按钮',
    { fill: color.goldLight, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const tagW = Math.ceil(tagText.width) + 20;
  const tagH = 22;
  frame.addChild(
    new Graphics()
      .roundRect(space.m, -tagH / 2, tagW, tagH, tagH / 2)
      .fill(color.navyDark)
      .stroke({ color: color.gold, width: 1.5 }),
  );
  tagText.anchor.set(0.5, 0.5);
  tagText.position.set(space.m + tagW / 2, 0);
  frame.addChild(tagText);
  return frame;
}

function createS4FailurePanel(width: number): Container {
  const panel = createS4PanelFrame(width, 216);
  const controlX = 94;

  panel.addChild(createS4RowLabel('整屏失败', 46));
  const errorState = createAsyncScreenState({
    width: 148,
    height: 48,
    phase: 'error',
    rowCount: 0,
  });
  errorState.view.position.set(controlX - 4, 22);
  panel.addChild(errorState.view);

  panel.addChild(createS4RowLabel('点下', 108));
  const loadingBtn = createAsyncActionButton({
    label: '领取',
    variant: 'green',
    width: 108,
    height: 44,
    initialState: 'loading',
  });
  loadingBtn.view.position.set(controlX, 86);
  panel.addChild(loadingBtn.view);

  panel.addChild(createS4RowLabel('失败', 168));
  const errorBtn = createAsyncActionButton({
    label: '领取',
    variant: 'green',
    width: 108,
    height: 44,
    initialState: 'error',
    errorReason: 'offline',
  });
  errorBtn.view.position.set(controlX, 146);
  panel.addChild(errorBtn.view);

  const hint = createText(
    '抖一下回原样',
    { fill: color.textSecondary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  hint.anchor.set(0, 0.5);
  hint.position.set(controlX + 108 + space.s + 22 + space.s, 168);
  panel.addChild(hint);

  return panel;
}

/** 构造 S4 等待与失败统一组件展示页：整屏骨架与居中静态转圈 + 整屏失败 + 异步按钮两态。 */
export function buildS4AsyncStatesShowcase(metrics: UiLayoutMetrics): Container {
  const content = new Container();
  const padX = space.m;
  const innerW = metrics.width - padX * 2;

  const tabs = createS4TabRow(innerW);
  tabs.position.set(padX, 0);
  content.addChild(tabs);

  const asyncScreen = createAsyncScreenState({
    width: innerW,
    height: S4_SKELETON_HEIGHT,
    phase: 'spinner',
    spinnerAngleRad: S4_FIXED_SPINNER_ANGLE_RAD,
    rowCount: 3,
  });
  asyncScreen.view.position.set(padX, S4_TAB_HEIGHT + space.m);
  content.addChild(asyncScreen.view);

  const failurePanel = createS4FailurePanel(innerW);
  failurePanel.position.set(padX, S4_TAB_HEIGHT + space.m + S4_SKELETON_HEIGHT + space.xl + 8);
  content.addChild(failurePanel);

  const overlay = createFullScreenOverlay({
    title: '站内信',
    metrics,
    content,
    onBack: () => undefined,
    instant: true,
  });
  overlay.view.label = 'gallery-screen-S4';
  return overlay.view;
}
