/**
 * B5 微信订阅消息授权提示弹窗展示组件（网页开发版 / 效果页预览与单测复用）。
 *
 * 微信真机端走 `platform.requestSubscribeMessage` 弹出原生系统窗口；本组件严格对照
 * `.docs/design/ui-screens/B5.jpg` 渲染底部授权卡片、双模板勾选项与允许/取消回调。
 */

import type { NotifyTemplate } from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const WECHAT_GREEN = 0x07c160;
const WECHAT_CANCEL_BG = 0xf2f2f2;
const WECHAT_TEXT_DARK = 0x191919;
const WECHAT_TEXT_MUTED = 0x666666;
const WECHAT_DIVIDER = 0xe6e6e6;
const SHEET_CORNER_RADIUS = 16;

const TEMPLATE_LABELS: Readonly<Record<NotifyTemplate, string>> = {
  border_deadline: '邻居的线头等你接上',
  bankrupt_deadline: '破产保护快到期',
};

export interface SubscribePromptOptions {
  readonly metrics: UiLayoutMetrics;
  readonly templates?: readonly NotifyTemplate[];
  readonly initialSelected?: readonly NotifyTemplate[];
  readonly alwaysKeepInitial?: boolean;
  readonly onAllow: (acceptedTemplates: readonly NotifyTemplate[], alwaysKeep: boolean) => void;
  readonly onCancel: () => void;
}

export interface SubscribePromptHandle {
  readonly view: Container;
  getSelectedTemplates(): NotifyTemplate[];
  isAlwaysKeepChecked(): boolean;
  destroy(): void;
}

function drawCheckCircle(g: Graphics, cx: number, cy: number, checked: boolean): void {
  g.clear();
  if (checked) {
    g.circle(cx, cy, 11).fill(WECHAT_GREEN);
    g.moveTo(cx - 5, cy)
      .lineTo(cx - 1.5, cy + 4)
      .lineTo(cx + 5.5, cy - 4)
      .stroke({ color: color.textPrimary, width: 2.2, cap: 'round', join: 'round' });
  } else {
    g.circle(cx, cy, 10).stroke({ color: color.grayBorder, width: 1.8 });
  }
}

function createTemplateToggleRow(params: {
  readonly template: NotifyTemplate;
  readonly width: number;
  readonly checked: boolean;
  readonly onToggle: () => void;
}): { readonly view: ButtonContainer; readonly updateChecked: (next: boolean) => void } {
  const rowH = 48;
  const visual = new Container();
  const label = createText(
    TEMPLATE_LABELS[params.template],
    { fill: WECHAT_TEXT_DARK, fontSize: fontSize.button, fontWeight: 'normal' },
    false,
  );
  label.position.set(0, Math.round((rowH - label.height) / 2));

  const check = new Graphics();
  drawCheckCircle(check, params.width - 14, rowH / 2, params.checked);
  const divider = new Graphics()
    .moveTo(0, rowH - 1)
    .lineTo(params.width, rowH - 1)
    .stroke({ color: WECHAT_DIVIDER, width: 1 });
  visual.addChild(label, check, divider);

  const btn = new ButtonContainer(visual);
  btn.label = `subscribe-template-${params.template}`;
  btn.hitArea = new Rectangle(0, 0, params.width, rowH);
  stopPointerDown(btn);
  btn.onPress.connect(params.onToggle);
  return {
    view: btn,
    updateChecked(next) {
      drawCheckCircle(check, params.width - 14, rowH / 2, next);
    },
  };
}

function createAlwaysKeepRow(params: {
  readonly width: number;
  readonly checked: boolean;
  readonly onToggle: () => void;
}): { readonly view: ButtonContainer; readonly updateChecked: (next: boolean) => void } {
  const rowH = 38;
  const visual = new Container();
  const box = new Graphics();
  const redraw = (checked: boolean) => {
    box.clear();
    if (checked) {
      box.circle(10, rowH / 2, 8).fill(WECHAT_GREEN);
      box
        .moveTo(6.5, rowH / 2)
        .lineTo(9, rowH / 2 + 2.8)
        .lineTo(13.8, rowH / 2 - 2.8)
        .stroke({ color: color.textPrimary, width: 1.8, cap: 'round', join: 'round' });
    } else {
      box.circle(10, rowH / 2, 8).stroke({ color: color.grayBorder, width: 1.5 });
    }
  };
  redraw(params.checked);

  const label = createText(
    '总是保持以上选择，不再询问',
    { fill: WECHAT_TEXT_MUTED, fontSize: fontSize.caption },
    false,
  );
  label.position.set(26, Math.round((rowH - label.height) / 2));
  visual.addChild(box, label);

  const btn = new ButtonContainer(visual);
  btn.label = 'subscribe-always-keep';
  btn.hitArea = new Rectangle(0, 0, params.width, Math.max(rowH, size.minTouch));
  stopPointerDown(btn);
  btn.onPress.connect(params.onToggle);
  return { view: btn, updateChecked: redraw };
}

function createWeChatSheetButton(params: {
  readonly name: string;
  readonly label: string;
  readonly primary: boolean;
  readonly width: number;
  readonly onPress: () => void;
}): ButtonContainer {
  const h = size.minTouch;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, params.width, h, radius.s)
      .fill(params.primary ? WECHAT_GREEN : WECHAT_CANCEL_BG),
  );
  const text = createText(
    params.label,
    {
      fill: params.primary ? color.textPrimary : WECHAT_TEXT_DARK,
      fontSize: fontSize.title,
      fontWeight: 'bold',
    },
    false,
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(params.width / 2, h / 2);
  visual.addChild(text);

  const btn = new ButtonContainer(visual);
  btn.label = params.name;
  btn.hitArea = new Rectangle(0, 0, params.width, h);
  stopPointerDown(btn);
  btn.onPress.connect(params.onPress);
  return btn;
}

function createHeaderSection(padX: number): Container {
  const header = new Container();
  header.position.set(padX, 20);
  const appIcon = new Graphics()
    .roundRect(0, 2, 22, 22, 5)
    .fill(color.green)
    .roundRect(4, 10, 4, 10, 1)
    .fill(color.goldLight)
    .roundRect(10, 6, 4, 14, 1)
    .fill(color.textPrimary)
    .roundRect(15, 11, 3, 9, 1)
    .fill(color.goldLight);
  const appLine = createText(
    '城市首席规划师 申请',
    { fill: WECHAT_TEXT_DARK, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  appLine.position.set(30, 4);
  const title = createText(
    '向你发送下列消息',
    { fill: WECHAT_TEXT_DARK, fontSize: fontSize.heading, fontWeight: 'bold' },
    false,
  );
  title.position.set(0, 34);
  header.addChild(appIcon, appLine, title);
  return header;
}

function mountSubscribeActionButtons(params: {
  readonly sheet: Container;
  readonly padX: number;
  readonly innerW: number;
  readonly y: number;
  readonly onCancel: () => void;
  readonly onAllow: () => void;
}): void {
  const btnW = Math.floor((params.innerW - space.m) / 2);
  const cancelBtn = createWeChatSheetButton({
    name: 'subscribe-cancel-button',
    label: '取消',
    primary: false,
    width: btnW,
    onPress: params.onCancel,
  });
  cancelBtn.position.set(params.padX, params.y);
  const allowBtn = createWeChatSheetButton({
    name: 'subscribe-allow-button',
    label: '允许',
    primary: true,
    width: btnW,
    onPress: params.onAllow,
  });
  allowBtn.position.set(params.padX + btnW + space.m, params.y);
  params.sheet.addChild(cancelBtn, allowBtn);
}

function mountSubscribeSheetContent(params: {
  readonly sheet: Container;
  readonly templates: readonly NotifyTemplate[];
  readonly selected: Set<NotifyTemplate>;
  readonly padX: number;
  readonly innerW: number;
  readonly getAlwaysKeep: () => boolean;
  readonly toggleAlwaysKeep: () => void;
  readonly options: SubscribePromptOptions;
}): void {
  const { sheet, templates, selected, padX, innerW, options } = params;
  let cursorY = 92;
  for (const tpl of templates) {
    const row = createTemplateToggleRow({
      template: tpl,
      width: innerW,
      checked: selected.has(tpl),
      onToggle: () => {
        if (selected.has(tpl)) selected.delete(tpl);
        else selected.add(tpl);
        row.updateChecked(selected.has(tpl));
      },
    });
    row.view.position.set(padX, cursorY);
    sheet.addChild(row.view);
    cursorY += 48;
  }

  const keepRow = createAlwaysKeepRow({
    width: innerW,
    checked: params.getAlwaysKeep(),
    onToggle: () => {
      params.toggleAlwaysKeep();
      keepRow.updateChecked(params.getAlwaysKeep());
    },
  });
  keepRow.view.position.set(padX, cursorY + 4);
  sheet.addChild(keepRow.view);
  mountSubscribeActionButtons({
    sheet,
    padX,
    innerW,
    y: cursorY + 48,
    onCancel: options.onCancel,
    onAllow: () => {
      options.onAllow(
        templates.filter((tpl) => selected.has(tpl)),
        params.getAlwaysKeep(),
      );
    },
  });
}

/** 创建 B5 微信订阅授权底部弹层卡片（支持模板勾选、不再询问切换与允许/取消回调）。 */
export function createSubscribePromptOverlay(
  options: SubscribePromptOptions,
): SubscribePromptHandle {
  const { metrics } = options;
  const templates: readonly NotifyTemplate[] = options.templates ?? [
    'border_deadline',
    'bankrupt_deadline',
  ];
  const selected = new Set<NotifyTemplate>(options.initialSelected ?? templates);
  let alwaysKeep = Boolean(options.alwaysKeepInitial);

  const view = new Container();
  view.label = 'subscribe-prompt-overlay';

  const scrim = new Graphics()
    .rect(0, 0, metrics.width, metrics.height)
    .fill({ color: color.scrim, alpha: 0.56 });
  scrim.label = 'subscribe-prompt-scrim';
  scrim.eventMode = 'static';
  scrim.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  stopPointerDown(scrim);
  scrim.on('pointerup', () => {
    options.onCancel();
  });
  view.addChild(scrim);

  const padX = space.xl;
  const innerW = Math.max(220, metrics.width - padX * 2);
  const sheetH = 92 + templates.length * 48 + 46 + size.minTouch + 24 + metrics.bottom;
  const sheet = new Container();
  sheet.label = 'subscribe-prompt-sheet';
  sheet.position.set(0, Math.max(0, metrics.height - sheetH));
  sheet.eventMode = 'static';
  sheet.hitArea = new Rectangle(0, 0, metrics.width, sheetH);
  stopPointerDown(sheet);
  sheet.addChild(
    new Graphics()
      .roundRect(0, 0, metrics.width, sheetH + SHEET_CORNER_RADIUS, SHEET_CORNER_RADIUS)
      .fill(color.textPrimary),
    createHeaderSection(padX),
  );
  mountSubscribeSheetContent({
    sheet,
    templates,
    selected,
    padX,
    innerW,
    getAlwaysKeep: () => alwaysKeep,
    toggleAlwaysKeep: () => {
      alwaysKeep = !alwaysKeep;
    },
    options,
  });
  view.addChild(sheet);

  return {
    view,
    getSelectedTemplates: () => templates.filter((tpl) => selected.has(tpl)),
    isAlwaysKeepChecked: () => alwaysKeep,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
