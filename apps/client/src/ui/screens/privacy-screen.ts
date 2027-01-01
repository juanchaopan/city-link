import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics } from 'pixi.js';
import type { PrivacyDocumentKind, PrivacyScreenState } from '../../game/start-flow';
import { createActionButton, createParchmentPanel } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createLoadingBackdrop } from './loading-screen';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize, size, space } = tokens;

const PRIVACY_INTRO =
  '开始前请读一读《用户隐私保护指引》和《用户协议》。我们用你的微信身份标识（openid）保存城市存档、在不同手机上同步；广告组件会收集设备信息；你允许以后才发订阅消息。头像和昵称在游戏里挑，不读取微信头像和昵称。';

const DOCUMENT_COPY: Record<
  PrivacyDocumentKind,
  { readonly title: string; readonly body: string }
> = {
  privacy: {
    title: '用户隐私保护指引',
    body: '1. 身份与存档：仅使用微信身份标识（openid）关联你的城市存档与跨设备同步，不读取你的微信头像与昵称。\n2. 头像与昵称：游戏内提供系统动物头像与自选城市名，仅用于本游戏展示。\n3. 广告与通知：接入广告组件时按平台规范收集必要设备信息；订阅消息仅在你主动授权后发送。\n4. 匿名体验统计：会通过微信自定义事件上报匿名的上手时长行为统计（不含个人身份信息），用于优化新手体验。',
  },
  terms: {
    title: '用户协议',
    body: '1. 本游戏为城市规划与区域贸易模拟小游戏，全部规则与存档以服务端记录为准。\n2. 城市名与昵称需遵守社区内容安全规范，请勿包含违规内容。\n3. 请合理安排游戏时间，保护账号安全；如在其他设备登录，当前设备未同步的操作将被覆盖。',
  },
};

function createLinkButton(label: string, onPress: () => void): ButtonContainer {
  const visual = new Container();
  const text = createText(
    label,
    { fill: color.cyanLink, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const w = Math.ceil(text.width) + 4;
  const h = size.minTouch;
  const hit = new Graphics().rect(0, 0, w, h).fill({ color: color.parchment, alpha: 0.01 });
  visual.addChild(hit);

  const textY = Math.round((h - text.height) / 2);
  text.position.set(2, textY);
  visual.addChild(text);

  const underline = new Graphics()
    .moveTo(2, textY + text.height - 2)
    .lineTo(w - 2, textY + text.height - 2)
    .stroke({ color: color.cyanLink, width: 1.5 });
  visual.addChild(underline);

  const btn = new ButtonContainer(visual);
  btn.onPress.connect(() => {
    onPress();
  });
  return btn;
}

/** 打开合规正文弹窗（《用户隐私保护指引》或《用户协议》），供 L2 与 J3 账号页共用。 */
export function createDocumentModal(
  metrics: UiLayoutMetrics,
  kind: PrivacyDocumentKind,
  onClose: () => void,
): Container {
  const modalRoot = new Container();
  const scrim = new Graphics()
    .rect(0, 0, metrics.width, metrics.height)
    .fill({ color: color.scrim, alpha: 0.65 });
  scrim.eventMode = 'static';
  modalRoot.addChild(scrim);

  const doc = DOCUMENT_COPY[kind];
  const panelW = Math.min(346, metrics.width - 36);
  const bodyText = createText(
    doc.body,
    {
      fill: color.brown,
      fontSize: fontSize.caption,
      lineHeight: 22,
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: panelW - space.l * 2,
    },
    false,
  );
  const panelH = Math.ceil(bodyText.height) + 132;
  const panel = createParchmentPanel({ title: doc.title, width: panelW, height: panelH });
  panel.view.position.set(
    Math.round((metrics.width - panelW) / 2),
    Math.round((metrics.height - panelH) / 2),
  );

  bodyText.position.set(panel.contentPadding, panel.contentTop);
  panel.view.addChild(bodyText);

  const closeBtn = createActionButton({
    label: '我知道了',
    variant: 'green',
    width: panel.contentWidth,
    height: 46,
    onPress: onClose,
  });
  closeBtn.position.set(panel.contentPadding, panelH - space.l - 46);
  panel.view.addChild(closeBtn);

  modalRoot.addChild(panel.view);
  return modalRoot;
}

function addPrivacyActionButtons(
  panel: ReturnType<typeof createParchmentPanel>,
  panelH: number,
  state: PrivacyScreenState,
  actions: Pick<StartFlowUiActions, 'onAgreePrivacy' | 'onDeclinePrivacy'>,
): void {
  const btnW = Math.floor((panel.contentWidth - space.m) / 2);
  const btnY = panelH - space.l - 48;
  const declineBtn = createActionButton({
    label: '拒绝',
    variant: 'gray',
    width: btnW,
    height: 48,
    disabled: state.submitting,
    onPress: actions.onDeclinePrivacy,
  });
  declineBtn.position.set(panel.contentPadding, btnY);
  panel.view.addChild(declineBtn);

  const agreeBtn = createActionButton({
    label: state.submitting ? '处理中…' : '同意',
    variant: 'green',
    width: btnW,
    height: 48,
    loading: state.submitting,
    onPress: actions.onAgreePrivacy,
  });
  agreeBtn.position.set(panel.contentPadding + btnW + space.m, btnY);
  panel.view.addChild(agreeBtn);
}

function createMainPrivacyModal(
  metrics: UiLayoutMetrics,
  state: PrivacyScreenState,
  actions: Pick<StartFlowUiActions, 'onAgreePrivacy' | 'onDeclinePrivacy' | 'onOpenDocument'>,
): Container {
  const panelW = Math.min(346, metrics.width - 40);
  const innerW = panelW - space.l * 2;
  const body = createText(
    PRIVACY_INTRO,
    {
      fill: color.brown,
      fontSize: fontSize.body,
      lineHeight: 22,
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: innerW,
    },
    false,
  );

  const errorBlockH = state.errorText ? 24 : 0;
  const panelH = Math.ceil(body.height) + 172 + errorBlockH;
  const panel = createParchmentPanel({ title: '用户隐私保护指引', width: panelW, height: panelH });
  panel.view.position.set(
    Math.round((metrics.width - panelW) / 2),
    Math.round(metrics.height * 0.46 - panelH / 2),
  );

  body.position.set(panel.contentPadding, panel.contentTop);
  panel.view.addChild(body);

  const linkY = panel.contentTop + Math.ceil(body.height) + 4;
  const privacyLink = createLinkButton('《用户隐私保护指引》', () => {
    actions.onOpenDocument('privacy');
  });
  privacyLink.position.set(panel.contentPadding, linkY);
  panel.view.addChild(privacyLink);

  const termsLink = createLinkButton('《用户协议》', () => {
    actions.onOpenDocument('terms');
  });
  termsLink.position.set(panel.contentPadding + privacyLink.width + space.s, linkY);
  panel.view.addChild(termsLink);

  if (state.errorText) {
    const err = createText(
      state.errorText,
      { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    err.position.set(panel.contentPadding, linkY + size.minTouch + 2);
    panel.view.addChild(err);
  }

  addPrivacyActionButtons(panel, panelH, state, actions);
  return panel.view;
}

/** 创建 L2 隐私指引和用户协议弹窗页（含可点开的合规简版正文弹窗）。 */
export function createPrivacyScreen(
  metrics: UiLayoutMetrics,
  state: PrivacyScreenState,
  actions: Pick<
    StartFlowUiActions,
    'onAgreePrivacy' | 'onDeclinePrivacy' | 'onOpenDocument' | 'onCloseDocument'
  >,
): ScreenView {
  const { view } = createLoadingBackdrop(metrics, 100, '加载完成');
  const scrim = new Graphics()
    .rect(0, 0, metrics.width, metrics.height)
    .fill({ color: color.scrim, alpha: 0.6 });
  scrim.eventMode = 'static';
  view.addChild(scrim);

  view.addChild(createMainPrivacyModal(metrics, state, actions));

  if (state.activeDocument !== null) {
    view.addChild(createDocumentModal(metrics, state.activeDocument, actions.onCloseDocument));
  }

  return {
    view,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
