/**
 * 复用 A2 风格的羊皮纸改名输入卡片（供 S2 强制改名、J2 改城市名与 J3 改昵称共用）。
 *
 * 支持：
 * - 12 字素实时计数（`N / 12`）；
 * - 骰子随机起名按钮（可选）；
 * - 内容安全拒审红框与错误文案；
 * - 不可关闭模式（S2 专用：无关闭按钮，点遮罩无响应）与可取消模式（J2 / J3 弹窗）。
 */

import { MAX_CITY_NAME_LENGTH, RANDOM_CITY_NAMES, validateCityName } from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { createActionButton, createParchmentPanel } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { CustomTextInputRequest, UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const DIE_PIPS: readonly [number, number][] = [
  [-6, -6],
  [6, -6],
  [0, 0],
  [-6, 6],
  [6, 6],
];

export interface NameInputModalOptions {
  readonly metrics: UiLayoutMetrics;
  readonly labelPrefix: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly placeholder: string;
  readonly initialText?: string;
  readonly submitLabel: string;
  readonly showDice?: boolean;
  readonly dismissible: boolean;
  readonly initialErrorText?: string | null;
  readonly onRequestTextInput?: (request: CustomTextInputRequest) => void;
  readonly onDismissTextInput?: () => void;
  readonly onSubmit: (
    normalizedName: string,
  ) => Promise<{ readonly ok: boolean; readonly errorText?: string }>;
  readonly onCancel?: () => void;
}

export interface NameInputModalHandle {
  readonly view: Container;
  setInputText(text: string): void;
  getInputText(): string;
  setErrorText(errorText: string | null): void;
  triggerSubmit(): Promise<void>;
  destroy(): void;
}

interface ModalState {
  inputText: string;
  errorText: string | null;
  submitting: boolean;
  randomCursor: number;
  destroyed: boolean;
}

/** 将改名/改昵称接口错误码转换为面向玩家的中文提示。 */
export function formatNameSubmitError(rawError: unknown, fallback: string): string {
  if (rawError && typeof rawError === 'object' && 'code' in rawError) {
    const code = (rawError as { readonly code?: unknown }).code;
    if (code === 'NAME_REJECTED') return '名称未通过检查，换一个吧';
    if (code === 'BAD_REQUEST') return '名称无效或资金不足';
    if (code === 'CITY_ENDED') return '城市已结束';
  }
  return fallback;
}

/** 创建随机起名骰子按钮（A2 / S2 / J2 / J3 共用）。 */
export function createNameDiceButton(params: {
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly label?: string;
}): ButtonContainer {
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
  if (params.disabled) visual.alpha = 0.65;

  const btn = new ButtonContainer(visual);
  if (params.label) btn.label = params.label;
  btn.enabled = !params.disabled;
  btn.onPress.connect(() => {
    params.onPress();
  });
  return btn;
}

function buildNameInputFrame(params: {
  readonly width: number;
  readonly height: number;
  readonly hasError: boolean;
  readonly errorGlowAlpha: number;
}): Graphics {
  const frame = new Graphics();
  if (params.hasError) {
    frame
      .roundRect(-3, -3, params.width + 6, params.height + 6, radius.m + 3)
      .fill({ color: color.danger, alpha: params.errorGlowAlpha });
  }
  frame
    .roundRect(0, 0, params.width, params.height, radius.m)
    .fill(color.inputBg)
    .stroke({ color: params.hasError ? color.danger : color.parchmentBorder, width: 2 });
  return frame;
}

/** 创建羊皮纸名称输入框按钮（A2 / S2 / J2 / J3 共用）。 */
export function createNameInputField(params: {
  readonly width: number;
  readonly text: string;
  readonly placeholder: string;
  readonly hasError: boolean;
  readonly submitting: boolean;
  readonly onPress: () => void;
  readonly label?: string;
  readonly errorGlowAlpha?: number;
}): ButtonContainer {
  const height = size.diceButton;
  const visual = new Container();
  visual.addChild(
    buildNameInputFrame({
      width: params.width,
      height,
      hasError: params.hasError,
      errorGlowAlpha: params.errorGlowAlpha ?? 0.28,
    }),
  );

  const hasVal = params.text.length > 0;
  const txt = createText(
    hasVal ? params.text : params.placeholder,
    {
      fill: hasVal ? color.ink : color.brownMuted,
      fontSize: hasVal ? fontSize.input : fontSize.title,
      fontWeight: hasVal ? 'bold' : 'normal',
    },
    false,
  );
  txt.position.set(14, Math.round((height - txt.height) / 2));
  visual.addChild(txt);

  if (!params.submitting) {
    const caretX = Math.min(params.width - 14, 14 + (hasVal ? Math.ceil(txt.width) + 3 : 2));
    visual.addChild(
      new Graphics().rect(caretX, Math.round((height - 24) / 2), 2, 24).fill(color.cyan),
    );
  }

  const btn = new ButtonContainer(visual);
  if (params.label) btn.label = params.label;
  btn.enabled = !params.submitting;
  btn.onPress.connect(() => {
    params.onPress();
  });
  return btn;
}

function resolveInlineValidationError(
  state: ModalState,
  validation: ReturnType<typeof validateCityName>,
): string | null {
  if (state.errorText !== null) return state.errorText;
  if (validation.ok) return null;
  if (validation.reason === 'too_long') return `最多 ${String(MAX_CITY_NAME_LENGTH)} 个字`;
  if (validation.reason === 'control_char') return '名称包含不支持的字符';
  return null;
}

function populateModalButtons(params: {
  readonly panel: ReturnType<typeof createParchmentPanel>;
  readonly panelH: number;
  readonly options: NameInputModalOptions;
  readonly state: ModalState;
  readonly canSubmit: boolean;
  readonly onSubmitPress: () => void;
}): void {
  const { panel, panelH, options, state, canSubmit, onSubmitPress } = params;
  const btnY = panelH - space.l - 48;
  if (!options.dismissible) {
    const submitBtn = createActionButton({
      label: state.submitting ? '提交中…' : options.submitLabel,
      variant: canSubmit || state.submitting ? 'green' : 'gray',
      width: panel.contentWidth,
      height: 48,
      disabled: !canSubmit,
      loading: state.submitting,
      onPress: onSubmitPress,
    });
    submitBtn.label = `${options.labelPrefix}-submit-btn`;
    submitBtn.position.set(panel.contentPadding, btnY);
    panel.view.addChild(submitBtn);
    return;
  }

  const cancelW = 92;
  const submitW = panel.contentWidth - cancelW - space.s;
  const cancelBtn = createActionButton({
    label: '取消',
    variant: 'cyan',
    width: cancelW,
    height: 48,
    disabled: state.submitting,
    onPress: () => {
      options.onDismissTextInput?.();
      options.onCancel?.();
    },
  });
  cancelBtn.label = `${options.labelPrefix}-cancel-btn`;
  cancelBtn.position.set(panel.contentPadding, btnY);

  const submitBtn = createActionButton({
    label: state.submitting ? '提交中…' : options.submitLabel,
    variant: canSubmit || state.submitting ? 'green' : 'gray',
    width: submitW,
    height: 48,
    disabled: !canSubmit,
    loading: state.submitting,
    onPress: onSubmitPress,
  });
  submitBtn.label = `${options.labelPrefix}-submit-btn`;
  submitBtn.position.set(panel.contentPadding + cancelW + space.s, btnY);
  panel.view.addChild(cancelBtn, submitBtn);
}

function addModalInputRow(params: {
  readonly panel: ReturnType<typeof createParchmentPanel>;
  readonly panelW: number;
  readonly y: number;
  readonly options: NameInputModalOptions;
  readonly state: ModalState;
  readonly inlineErr: string | null;
  readonly graphemeLength: number;
  readonly onPressInput: () => void;
  readonly onPressDice: () => void;
}): void {
  const { panel, panelW, y, options, state, inlineErr, graphemeLength } = params;
  const showDice = options.showDice ?? true;
  const inputW = showDice ? panel.contentWidth - size.diceButton - space.s : panel.contentWidth;
  const inputBtn = createNameInputField({
    width: inputW,
    text: state.inputText,
    placeholder: options.placeholder,
    hasError: inlineErr !== null,
    submitting: state.submitting,
    label: `${options.labelPrefix}-input-btn`,
    onPress: params.onPressInput,
  });
  inputBtn.position.set(panel.contentPadding, y);
  panel.view.addChild(inputBtn);

  if (showDice) {
    const diceBtn = createNameDiceButton({
      disabled: state.submitting,
      label: `${options.labelPrefix}-dice-btn`,
      onPress: params.onPressDice,
    });
    diceBtn.position.set(panel.contentPadding + inputW + space.s, y);
    panel.view.addChild(diceBtn);
  }

  const metaY = y + size.diceButton + 8;
  if (inlineErr) {
    const errText = createText(
      `▲ ${inlineErr}`,
      { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    errText.label = `${options.labelPrefix}-error-text`;
    errText.position.set(panel.contentPadding, metaY);
    panel.view.addChild(errText);
  }

  const counter = createText(
    `${String(graphemeLength)} / ${String(MAX_CITY_NAME_LENGTH)}`,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  counter.label = `${options.labelPrefix}-counter`;
  counter.anchor.set(1, 0);
  counter.position.set(panelW - panel.contentPadding, metaY);
  panel.view.addChild(counter);
}

function mountModalSubtitle(
  panel: ReturnType<typeof createParchmentPanel>,
  subtitle: string | undefined,
): number {
  const y = panel.contentTop;
  if (!subtitle) return y;
  const sub = createText(
    subtitle,
    {
      fill: color.brown,
      fontSize: fontSize.body,
      wordWrap: true,
      wordWrapWidth: panel.contentWidth,
    },
    false,
  );
  sub.position.set(panel.contentPadding, y);
  panel.view.addChild(sub);
  return y + Math.ceil(sub.height) + space.m;
}

function buildModalPanel(
  options: NameInputModalOptions,
  state: ModalState,
  callbacks: {
    readonly onPressInput: () => void;
    readonly onPressDice: () => void;
    readonly onPressSubmit: () => void;
  },
): Container {
  const { metrics } = options;
  const validation = validateCityName(state.inputText);
  const inlineErr = resolveInlineValidationError(state, validation);
  const panelW = Math.min(348, metrics.width - space.l * 2);
  const panelH = (options.subtitle ? 242 : 214) + (inlineErr ? 14 : 0);

  const panel = createParchmentPanel({ title: options.title, width: panelW, height: panelH });
  panel.view.label = `${options.labelPrefix}-panel`;
  panel.view.position.set(
    Math.round((metrics.width - panelW) / 2),
    Math.round((metrics.height - panelH) / 2) - 10,
  );
  panel.view.eventMode = 'static';
  panel.view.hitArea = new Rectangle(0, 0, panelW, panelH);
  panel.view.on('pointerdown', (e) => {
    e.stopPropagation();
  });

  const y = mountModalSubtitle(panel, options.subtitle);
  addModalInputRow({
    panel,
    panelW,
    y,
    options,
    state,
    inlineErr,
    graphemeLength: validation.length,
    onPressInput: callbacks.onPressInput,
    onPressDice: callbacks.onPressDice,
  });
  populateModalButtons({
    panel,
    panelH,
    options,
    state,
    canSubmit: validation.ok && !state.submitting,
    onSubmitPress: callbacks.onPressSubmit,
  });
  return panel.view;
}

async function submitNameModalValue(
  options: NameInputModalOptions,
  state: ModalState,
  isDestroyed: () => boolean,
  render: () => void,
): Promise<void> {
  const validation = validateCityName(state.inputText);
  if (!validation.ok || state.submitting || isDestroyed()) return;
  state.submitting = true;
  state.errorText = null;
  options.onDismissTextInput?.();
  render();
  try {
    const res = await options.onSubmit(validation.normalized);
    if (isDestroyed()) return;
    state.submitting = false;
    if (!res.ok) state.errorText = res.errorText ?? '名称未通过检查，换一个吧';
    render();
  } catch {
    if (isDestroyed()) return;
    state.submitting = false;
    state.errorText = '改名失败，请稍后重试';
    render();
  }
}

function createModalBackdrop(options: NameInputModalOptions, state: ModalState): Graphics {
  const scrim = new Graphics()
    .rect(0, 0, options.metrics.width, options.metrics.height)
    .fill({ color: color.scrim, alpha: 0.62 });
  scrim.label = `${options.labelPrefix}-scrim`;
  scrim.eventMode = 'static';
  scrim.hitArea = new Rectangle(0, 0, options.metrics.width, options.metrics.height);
  scrim.on('pointerdown', (e) => {
    e.stopPropagation();
    if (options.dismissible && !state.submitting) {
      options.onDismissTextInput?.();
      options.onCancel?.();
    }
  });
  return scrim;
}

/** 创建可复用的羊皮纸改名输入弹窗（支持 S2 不可关闭与 J2/J3 可取消模式）。 */
export function createNameInputModal(options: NameInputModalOptions): NameInputModalHandle {
  const view = new Container();
  view.label = `${options.labelPrefix}-modal`;
  const state: ModalState = {
    inputText: options.initialText ?? '',
    errorText: options.initialErrorText ?? null,
    submitting: false,
    randomCursor: 0,
    destroyed: false,
  };
  const panelSlot = new Container();
  view.addChild(createModalBackdrop(options, state), panelSlot);

  const applyInput = (text: string) => {
    state.inputText = text;
    state.errorText = null;
    render();
  };
  const render = () => {
    if (state.destroyed) return;
    for (const child of panelSlot.removeChildren()) child.destroy({ children: true });
    panelSlot.addChild(
      buildModalPanel(options, state, {
        onPressInput: () => {
          options.onRequestTextInput?.({
            value: state.inputText,
            maxLength: MAX_CITY_NAME_LENGTH,
            placeholder: options.placeholder,
            onInput: applyInput,
            onConfirm: applyInput,
          });
        },
        onPressDice: () => {
          const next = RANDOM_CITY_NAMES[state.randomCursor % RANDOM_CITY_NAMES.length] ?? '青川市';
          state.randomCursor += 1;
          applyInput(next);
        },
        onPressSubmit: () => {
          void submitNameModalValue(options, state, () => state.destroyed, render);
        },
      }),
    );
  };

  render();
  return {
    view,
    setInputText: applyInput,
    getInputText: () => state.inputText,
    setErrorText(errorText) {
      state.errorText = errorText;
      render();
    },
    triggerSubmit: () => submitNameModalValue(options, state, () => state.destroyed, render),
    destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      options.onDismissTextInput?.();
      view.destroy({ children: true });
    },
  };
}
