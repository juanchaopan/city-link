import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics } from 'pixi.js';
import type { NamingScreenState } from '../../game/start-flow';
import {
  createActionButton,
  createNavyBackdrop,
  createParchmentPanel,
  createTopBar,
} from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const DIE_PIPS: readonly [number, number][] = [
  [-6, -6],
  [6, -6],
  [0, 0],
  [-6, 6],
  [6, 6],
];

function createDiceButton(disabled: boolean, onPress: () => void): ButtonContainer {
  const dim = size.diceButton;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, dim, dim, radius.m)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );

  const cx = dim / 2;
  const cy = dim / 2;
  const die = new Graphics()
    .roundRect(cx - 13, cy - 13, 26, 26, 6)
    .fill(color.inputBg)
    .stroke({ color: color.navyDark, width: 1.5 });
  for (const [px, py] of DIE_PIPS) {
    die.circle(cx + px, cy + py, 2.5).fill(color.navy);
  }
  visual.addChild(die);
  if (disabled) visual.alpha = 0.65;

  const btn = new ButtonContainer(visual);
  btn.enabled = !disabled;
  btn.onPress.connect(() => {
    onPress();
  });
  return btn;
}

function createNameInputBox(
  state: NamingScreenState,
  width: number,
  onPress: () => void,
): ButtonContainer {
  const height = size.diceButton;
  const visual = new Container();
  const hasError = state.errorText !== null;

  const frame = new Graphics();
  if (hasError) {
    frame
      .roundRect(-3, -3, width + 6, height + 6, radius.m + 3)
      .fill({ color: color.danger, alpha: 0.25 });
  }
  frame
    .roundRect(0, 0, width, height, radius.m)
    .fill(color.inputBg)
    .stroke({ color: hasError ? color.danger : color.parchmentBorder, width: 2 });
  visual.addChild(frame);

  const hasValue = state.inputText.length > 0;
  const text = createText(
    hasValue ? state.inputText : '点击输入城市名',
    {
      fill: hasValue ? color.ink : color.brownMuted,
      fontSize: hasValue ? fontSize.input : fontSize.title,
      fontWeight: hasValue ? 'bold' : 'normal',
    },
    false,
  );
  text.position.set(14, Math.round((height - text.height) / 2));
  visual.addChild(text);

  if (!state.submitting) {
    const caretX = Math.min(width - 14, 14 + (hasValue ? Math.ceil(text.width) + 3 : 2));
    visual.addChild(
      new Graphics().rect(caretX, Math.round((height - 24) / 2), 2, 24).fill(color.cyan),
    );
  }

  const btn = new ButtonContainer(visual);
  btn.enabled = !state.submitting;
  btn.onPress.connect(() => {
    onPress();
  });
  return btn;
}

function populateNamingPanel(
  panel: ReturnType<typeof createParchmentPanel>,
  panelSize: { w: number; h: number },
  state: NamingScreenState,
  actions: Pick<StartFlowUiActions, 'onRequestNameInput' | 'onRollRandomName' | 'onSubmitName'>,
): void {
  const inputW = panel.contentWidth - size.diceButton - space.s;
  const inputBox = createNameInputBox(state, inputW, () => {
    actions.onRequestNameInput(state.inputText, state.maxLength);
  });
  inputBox.position.set(panel.contentPadding, panel.contentTop);
  panel.view.addChild(inputBox);

  const diceBtn = createDiceButton(state.submitting, actions.onRollRandomName);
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
    showBack: true,
    onBack: actions.onBackToPreview,
  });
  view.addChild(topBar.view);

  const panelW = Math.min(358, metrics.width - space.l * 2);
  const panelH = 212;
  const panel = createParchmentPanel({ title: '你的城市叫什么？', width: panelW, height: panelH });
  const panelY = topBar.bottomY + 18;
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
