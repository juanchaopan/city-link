import { Container, Graphics } from 'pixi.js';
import type { InvitedByInfo, NamingScreenState } from '../../game/start-flow';
import {
  createActionButton,
  createNavyBackdrop,
  createParchmentPanel,
  createTopBar,
} from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createSystemAvatarBadge } from './my-city-icons';
import { createNameDiceButton, createNameInputField } from './name-input-card';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize, size, space } = tokens;

const INVITED_PILL_HEIGHT = 36;
const INVITED_AVATAR_RADIUS = 11;

/** 创建 S3 受邀态顶部绿底金边胶囊：`你在 <系统动物头像> <邀请人名> 旁边`。 */
function createInvitedByPill(invitedBy: InvitedByInfo, maxWidth: number): Container {
  const pill = new Container();
  pill.label = 'naming-invited-by-pill';

  const prefixText = createText(
    '你在',
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  const avatar = createSystemAvatarBadge(invitedBy.avatarId, INVITED_AVATAR_RADIUS);
  const suffixText = createText(
    `${invitedBy.displayName} 旁边`,
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );

  const padX = 14;
  const gap = 6;
  const innerW =
    Math.ceil(prefixText.width) +
    gap +
    INVITED_AVATAR_RADIUS * 2 +
    gap +
    Math.ceil(suffixText.width);
  const pillW = Math.min(maxWidth, innerW + padX * 2);

  pill.addChild(
    new Graphics()
      .roundRect(0, 2, pillW, INVITED_PILL_HEIGHT, INVITED_PILL_HEIGHT / 2)
      .fill({ color: color.scrim, alpha: 0.25 })
      .roundRect(0, 0, pillW, INVITED_PILL_HEIGHT, INVITED_PILL_HEIGHT / 2)
      .fill(color.green)
      .stroke({ color: color.gold, width: 2 }),
  );

  const centerY = INVITED_PILL_HEIGHT / 2;
  let cursorX = Math.max(padX, Math.round((pillW - innerW) / 2));
  prefixText.anchor.set(0, 0.5);
  prefixText.position.set(cursorX, centerY);
  cursorX += Math.ceil(prefixText.width) + gap;

  avatar.position.set(cursorX, Math.round(centerY - INVITED_AVATAR_RADIUS));
  cursorX += INVITED_AVATAR_RADIUS * 2 + gap;

  suffixText.anchor.set(0, 0.5);
  suffixText.position.set(cursorX, centerY);
  pill.addChild(prefixText, avatar, suffixText);
  return pill;
}

function populateNamingPanel(
  panel: ReturnType<typeof createParchmentPanel>,
  panelSize: { w: number; h: number },
  state: NamingScreenState,
  actions: Pick<StartFlowUiActions, 'onRequestNameInput' | 'onRollRandomName' | 'onSubmitName'>,
): void {
  const inputW = panel.contentWidth - size.diceButton - space.s;
  const inputBox = createNameInputField({
    width: inputW,
    text: state.inputText,
    placeholder: '点击输入城市名',
    hasError: state.errorText !== null,
    submitting: state.submitting,
    errorGlowAlpha: 0.25,
    onPress: () => {
      actions.onRequestNameInput(state.inputText, state.maxLength);
    },
  });
  inputBox.position.set(panel.contentPadding, panel.contentTop);
  panel.view.addChild(inputBox);

  const diceBtn = createNameDiceButton({
    disabled: state.submitting,
    onPress: actions.onRollRandomName,
  });
  diceBtn.position.set(panel.contentPadding + inputW + space.s, panel.contentTop);
  panel.view.addChild(diceBtn);

  const metaY = panel.contentTop + size.diceButton + 8;
  if (state.errorText) {
    const errText = createText(
      `▲ ${state.errorText}`,
      { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    errText.position.set(panel.contentPadding, metaY);
    panel.view.addChild(errText);
  }

  const counter = createText(
    `${String(state.graphemeCount)} / ${String(state.maxLength)}`,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  counter.anchor.set(1, 0);
  counter.position.set(panelSize.w - panel.contentPadding, metaY);
  panel.view.addChild(counter);

  const submitBtn = createActionButton({
    label: state.submitting ? '创建中…' : '开始建设',
    variant: state.canSubmit || state.submitting ? 'green' : 'gray',
    width: panel.contentWidth,
    height: 48,
    disabled: !state.canSubmit,
    loading: state.submitting,
    onPress: actions.onSubmitName,
  });
  submitBtn.position.set(panel.contentPadding, panelSize.h - space.l - 48);
  panel.view.addChild(submitBtn);
}

/** 创建 A2 给城市取名页（输入框、骰子随机名、字素计数、拒审描红与提交等待态）。 */
export function createNamingScreen(
  metrics: UiLayoutMetrics,
  state: NamingScreenState,
  actions: Pick<
    StartFlowUiActions,
    'onBackToPreview' | 'onRequestNameInput' | 'onRollRandomName' | 'onSubmitName'
  >,
): ScreenView {
  const view = new Container();
  view.addChild(createNavyBackdrop(metrics.width, metrics.height));

  const topBar = createTopBar({
    title: '给城市取名',
    metrics,
    showBack: state.canBackToPreview,
    onBack: actions.onBackToPreview,
  });
  view.addChild(topBar.view);

  const panelW = Math.min(358, metrics.width - space.l * 2);
  const panelH = 212;
  let panelY = topBar.bottomY + 18;
  if (state.invitedBy) {
    const invitedPill = createInvitedByPill(state.invitedBy, panelW);
    invitedPill.position.set(Math.round((metrics.width - panelW) / 2), panelY);
    view.addChild(invitedPill);
    panelY += INVITED_PILL_HEIGHT + space.m;
  }

  const panel = createParchmentPanel({ title: '你的城市叫什么？', width: panelW, height: panelH });
  panel.view.position.set(Math.round((metrics.width - panelW) / 2), panelY);
  populateNamingPanel(panel, { w: panelW, h: panelH }, state, actions);
  view.addChild(panel.view);

  const regionHint = createText(
    `${state.countryName} · ${state.regionName}`,
    { fill: color.textSecondary, fontSize: fontSize.caption },
    false,
  );
  regionHint.anchor.set(0.5, 0);
  regionHint.position.set(metrics.width / 2, panelY + panelH + space.l);
  view.addChild(regionHint);

  return {
    view,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
