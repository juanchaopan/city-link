/**
 * J2 设置整屏（对齐 J2.jpg）。
 *
 * - 声音三开关放一行（音乐 / 环境 / 按钮；震动与按钮音效共用）；
 * - 画质两档（流畅 / 标准）；
 * - 微信服务通知“再授权一次”（断网置灰）；
 * - 城市名“改名 · 免费”或“改名 · ¥5,000”（无在用城隐藏，断网置灰；点开复用 A2 风格改名卡）；
 * - 重看引导（→ J2-Demo）、帮助（→ J4）、账号（→ J3）；
 * - 结束这座城市（红色“结束”按钮，无在用城隐藏，断网置灰，点开进 K2）。
 */

import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ClientSettings, GraphicsQuality } from '../../game/client-settings';
import type { CityRenameFeeInfo } from '../../game/my-city-controller';
import {
  createActionButton,
  createNavyBackdrop,
  createOfflineBadge,
  createTopBar,
} from '../components';
import { formatCardMoney } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawEndedCityIcon } from './my-city-icons';
import { createNameInputModal, type NameInputModalHandle } from './name-input-card';
import type { CustomTextInputRequest, ScreenView, UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const ROW_HEIGHT = 54;
const ROW_GAP = 10;

export interface SettingsScreenState {
  readonly settings: ClientSettings;
  readonly isOnline: boolean;
  readonly hasActiveCity: boolean;
  readonly displayCityName?: string;
  readonly renameFeeInfo?: CityRenameFeeInfo | null;
}

export interface SettingsScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialState: SettingsScreenState;
  readonly onBack: () => void;
  readonly onToggleMusic: (enabled: boolean) => void;
  readonly onToggleAmbient: (enabled: boolean) => void;
  readonly onToggleSfx: (enabled: boolean) => void;
  readonly onChangeQuality: (quality: GraphicsQuality) => void;
  readonly onReauthSubscribe: () => Promise<void>;
  readonly onSubmitCityRename: (
    normalizedName: string,
  ) => Promise<{ readonly ok: boolean; readonly errorText?: string }>;
  readonly onOpenTutorialDemo: () => void;
  readonly onOpenHelp: () => void;
  readonly onOpenAccount: () => void;
  readonly onOpenEndCityConfirm: () => void;
  readonly onRequestTextInput?: (request: CustomTextInputRequest) => void;
  readonly onDismissTextInput?: () => void;
}

export interface SettingsScreenHandle extends ScreenView {
  update(next: SettingsScreenState): void;
  openRenameModal(): void;
}

function createParchmentRowShell(width: number, height = ROW_HEIGHT): Graphics {
  return new Graphics()
    .roundRect(0, 2, width, height, radius.l)
    .fill({ color: color.scrim, alpha: 0.2 })
    .roundRect(0, 0, width, height, radius.l)
    .fill(color.parchment)
    .stroke({ color: color.parchmentBorder, width: 2 });
}

function createToggleSwitch(
  label: string,
  textLabel: string,
  on: boolean,
  onToggle: (next: boolean) => void,
): ButtonContainer {
  const pillW = 46;
  const pillH = 26;
  const visual = new Container();
  const title = createText(
    textLabel,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.anchor.set(0, 0.5);
  title.position.set(0, size.minTouch / 2);
  visual.addChild(title);

  const pillX = Math.ceil(title.width) + 6;
  const pillY = Math.round((size.minTouch - pillH) / 2);
  const g = new Graphics()
    .roundRect(pillX, pillY, pillW, pillH, pillH / 2)
    .fill(on ? color.green : color.grayLight)
    .stroke({ color: on ? color.greenBorder : color.grayBorder, width: 1.6 });
  const knobX = on ? pillX + pillW - pillH / 2 : pillX + pillH / 2;
  g.circle(knobX, pillY + pillH / 2, pillH / 2 - 3)
    .fill(color.inputBg)
    .stroke({ color: on ? color.greenDark : color.gray, width: 1.2 });
  visual.addChild(g);

  const btn = new ButtonContainer(visual);
  btn.label = label;
  btn.hitArea = new Rectangle(0, 0, pillX + pillW, size.minTouch);
  btn.onPress.connect(() => {
    onToggle(!on);
  });
  return btn;
}

function buildSoundRow(
  width: number,
  settings: ClientSettings,
  options: Pick<SettingsScreenOptions, 'onToggleMusic' | 'onToggleAmbient' | 'onToggleSfx'>,
): Container {
  const row = new Container();
  row.label = 'settings-sound-row';
  row.addChild(createParchmentRowShell(width));

  const items: readonly {
    readonly id: string;
    readonly label: string;
    readonly on: boolean;
    readonly fn: (v: boolean) => void;
  }[] = [
    {
      id: 'settings-toggle-music',
      label: '音乐',
      on: settings.musicEnabled,
      fn: options.onToggleMusic,
    },
    {
      id: 'settings-toggle-ambient',
      label: '环境',
      on: settings.ambientEnabled,
      fn: options.onToggleAmbient,
    },
    { id: 'settings-toggle-sfx', label: '按钮', on: settings.sfxEnabled, fn: options.onToggleSfx },
  ];
  const slotW = Math.floor((width - space.m * 2) / 3);
  items.forEach((item, idx) => {
    const sw = createToggleSwitch(item.id, item.label, item.on, item.fn);
    sw.position.set(space.m + idx * slotW, Math.round((ROW_HEIGHT - size.minTouch) / 2));
    row.addChild(sw);
  });
  return row;
}

function createQualitySegmentButton(params: {
  readonly label: string;
  readonly text: string;
  readonly active: boolean;
  readonly width: number;
  readonly height: number;
  readonly onPress: () => void;
}): ButtonContainer {
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, params.width, params.height, radius.s)
      .fill(params.active ? color.gold : color.inputBg)
      .stroke({ color: params.active ? color.goldStroke : color.parchmentBorder, width: 1.5 }),
  );
  const txt = createText(
    params.text,
    {
      fill: params.active ? color.brown : color.brownMuted,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
    },
    false,
  );
  txt.anchor.set(0.5, 0.5);
  txt.position.set(params.width / 2, params.height / 2);
  visual.addChild(txt);

  const btn = new ButtonContainer(visual);
  btn.label = params.label;
  btn.hitArea = new Rectangle(0, -4, params.width, Math.max(size.minTouch, params.height));
  btn.onPress.connect(params.onPress);
  return btn;
}

function buildQualityRow(
  width: number,
  quality: GraphicsQuality,
  onChangeQuality: (q: GraphicsQuality) => void,
): Container {
  const row = new Container();
  row.label = 'settings-quality-row';
  row.addChild(createParchmentRowShell(width));

  const title = createText(
    '画质',
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.anchor.set(0, 0.5);
  title.position.set(space.l, ROW_HEIGHT / 2);
  row.addChild(title);

  const segW = 68;
  const segH = 34;
  const segY = Math.round((ROW_HEIGHT - segH) / 2);
  const rightX = width - space.m - segW * 2 - 4;

  const smoothBtn = createQualitySegmentButton({
    label: 'settings-quality-smooth',
    text: '流畅',
    active: quality === 'smooth',
    width: segW,
    height: segH,
    onPress: () => {
      onChangeQuality('smooth');
    },
  });
  smoothBtn.position.set(rightX, segY);

  const standardBtn = createQualitySegmentButton({
    label: 'settings-quality-standard',
    text: '标准',
    active: quality === 'standard',
    width: segW,
    height: segH,
    onPress: () => {
      onChangeQuality('standard');
    },
  });
  standardBtn.position.set(rightX + segW + 4, segY);
  row.addChild(smoothBtn, standardBtn);
  return row;
}

interface ActionRowParams {
  readonly width: number;
  readonly rowLabel: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly buttonLabel: string;
  readonly buttonId: string;
  readonly variant: 'cyan' | 'danger';
  readonly buttonWidth: number;
  readonly disabled: boolean;
  readonly offlineBadge: boolean;
  readonly leftIcon?: 'ended_city';
  readonly onPress: () => void;
}

function addActionRowText(row: Container, params: ActionRowParams): void {
  let textX = space.l;
  if (params.leftIcon === 'ended_city') {
    const g = new Graphics();
    drawEndedCityIcon(g, space.l + 9, ROW_HEIGHT / 2, 9);
    row.addChild(g);
    textX += 24;
  }
  const title = createText(
    params.title,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.anchor.set(0, 0.5);
  title.position.set(textX, ROW_HEIGHT / 2);
  row.addChild(title);
  if (!params.subtitle) return;
  const sub = createText(
    params.subtitle,
    { fill: color.brownMuted, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  sub.anchor.set(0, 0.5);
  sub.position.set(textX + Math.ceil(title.width) + 8, ROW_HEIGHT / 2);
  row.addChild(sub);
}

function buildActionRow(params: ActionRowParams): Container {
  const row = new Container();
  row.label = params.rowLabel;
  row.addChild(createParchmentRowShell(params.width));
  addActionRowText(row, params);

  const btnX = params.width - space.m - params.buttonWidth;
  const btnY = Math.round((ROW_HEIGHT - size.minTouch) / 2);
  const btn = createActionButton({
    label: params.buttonLabel,
    variant: params.variant,
    width: params.buttonWidth,
    height: size.minTouch,
    fontSize: fontSize.caption,
    disabled: params.disabled,
    onPress: params.onPress,
  });
  btn.label = params.buttonId;
  btn.position.set(btnX, btnY);
  row.addChild(btn);
  if (params.offlineBadge) {
    const badge = createOfflineBadge(16);
    badge.position.set(btnX + params.buttonWidth - 12, btnY - 4);
    row.addChild(badge);
  }
  return row;
}

function buildNavRow(
  width: number,
  rowLabel: string,
  title: string,
  onPress: () => void,
): ButtonContainer {
  const visual = new Container();
  visual.addChild(createParchmentRowShell(width));
  const label = createText(
    title,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0, 0.5);
  label.position.set(space.l, ROW_HEIGHT / 2);

  const chevron = createText(
    '›',
    { fill: color.brownMuted, fontSize: fontSize.heading, fontWeight: 'bold' },
    false,
  );
  chevron.anchor.set(1, 0.5);
  chevron.position.set(width - space.l, ROW_HEIGHT / 2 - 1);
  visual.addChild(label, chevron);

  const btn = new ButtonContainer(visual);
  btn.label = rowLabel;
  btn.hitArea = new Rectangle(0, 0, width, ROW_HEIGHT);
  btn.onPress.connect(onPress);
  return btn;
}

function formatRenameButtonLabel(feeInfo: CityRenameFeeInfo | null | undefined): string {
  if (!feeInfo || feeInfo.isFree) return '改名 · 免费';
  return `改名 · ${formatCardMoney(feeInfo.fee)}`;
}

function formatRenameModalSubmitLabel(feeInfo: CityRenameFeeInfo | null | undefined): string {
  if (!feeInfo || feeInfo.isFree) return '免费改名';
  return `支付 ${formatCardMoney(feeInfo.fee)} 改名`;
}

function buildActiveCityRows(
  rowW: number,
  state: SettingsScreenState,
  onOpenRename: () => void,
  onOpenEndCityConfirm: () => void,
): { readonly renameRow: Container; readonly endCityRow: Container } {
  const renameRow = buildActionRow({
    width: rowW,
    rowLabel: 'settings-rename-row',
    title: '城市名',
    subtitle: state.displayCityName ?? '',
    buttonLabel: formatRenameButtonLabel(state.renameFeeInfo),
    buttonId: 'settings-rename-btn',
    variant: 'cyan',
    buttonWidth: 112,
    disabled: !state.isOnline,
    offlineBadge: !state.isOnline,
    onPress: onOpenRename,
  });
  const endCityRow = buildActionRow({
    width: rowW,
    rowLabel: 'settings-end-city-row',
    title: '结束这座城市',
    buttonLabel: '结束',
    buttonId: 'settings-end-city-btn',
    variant: 'danger',
    buttonWidth: 74,
    disabled: !state.isOnline,
    offlineBadge: !state.isOnline,
    leftIcon: 'ended_city',
    onPress: onOpenEndCityConfirm,
  });
  return { renameRow, endCityRow };
}

function collectSettingsRows(
  rowW: number,
  state: SettingsScreenState,
  options: SettingsScreenOptions,
  onOpenRename: () => void,
): Container[] {
  const activeRows = state.hasActiveCity
    ? buildActiveCityRows(rowW, state, onOpenRename, options.onOpenEndCityConfirm)
    : null;
  const items: Container[] = [
    buildSoundRow(rowW, state.settings, options),
    buildQualityRow(rowW, state.settings.graphicsQuality, options.onChangeQuality),
    buildActionRow({
      width: rowW,
      rowLabel: 'settings-subscribe-row',
      title: '微信服务通知',
      buttonLabel: '再授权一次',
      buttonId: 'settings-subscribe-btn',
      variant: 'cyan',
      buttonWidth: 108,
      disabled: !state.isOnline,
      offlineBadge: !state.isOnline,
      onPress: () => {
        void options.onReauthSubscribe();
      },
    }),
  ];
  if (activeRows) items.push(activeRows.renameRow);
  items.push(
    buildNavRow(rowW, 'settings-tutorial-row', '重看引导', options.onOpenTutorialDemo),
    buildNavRow(rowW, 'settings-help-row', '帮助', options.onOpenHelp),
    buildNavRow(rowW, 'settings-account-row', '账号', options.onOpenAccount),
  );
  if (activeRows) items.push(activeRows.endCityRow);
  return items;
}

function mountSettingsRenameModal(params: {
  readonly options: SettingsScreenOptions;
  readonly state: SettingsScreenState;
  readonly modalLayer: Container;
  readonly isDestroyed: () => boolean;
  readonly onClose: () => void;
}): NameInputModalHandle {
  const { options, state, modalLayer, isDestroyed, onClose } = params;
  const modal = createNameInputModal({
    metrics: options.metrics,
    labelPrefix: 'settings-rename',
    title: '修改城市名',
    placeholder: '输入新城市名',
    initialText: state.displayCityName ?? '',
    submitLabel: formatRenameModalSubmitLabel(state.renameFeeInfo),
    showDice: true,
    dismissible: true,
    onRequestTextInput: options.onRequestTextInput,
    onDismissTextInput: options.onDismissTextInput,
    onCancel: onClose,
    onSubmit: async (normalized) => {
      const res = await options.onSubmitCityRename(normalized);
      if (res.ok && !isDestroyed()) onClose();
      return res;
    },
  });
  modalLayer.addChild(modal.view);
  return modal;
}

/** 创建 J2 设置整屏（含内置城市改名输入卡）。 */
export function createSettingsScreen(options: SettingsScreenOptions): SettingsScreenHandle {
  const { metrics } = options;
  const view = new Container();
  view.label = 'settings-screen';

  const bg = createNavyBackdrop(metrics.width, metrics.height);
  bg.eventMode = 'static';
  bg.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  bg.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  const topBar = createTopBar({ title: '设置', metrics, showBack: true, onBack: options.onBack });
  const rowsLayer = new Container();
  rowsLayer.position.set(space.m, topBar.bottomY + space.m);
  const modalLayer = new Container();
  modalLayer.label = 'settings-modal-layer';
  view.addChild(bg, topBar.view, rowsLayer, modalLayer);

  let currentState = options.initialState;
  let renameModal: NameInputModalHandle | null = null;
  let destroyed = false;

  const closeRenameModal = () => {
    if (!renameModal) return;
    renameModal.destroy();
    renameModal = null;
    modalLayer.removeChildren();
  };
  const openRenameModal = () => {
    if (!currentState.hasActiveCity || !currentState.isOnline || destroyed) return;
    closeRenameModal();
    renameModal = mountSettingsRenameModal({
      options,
      state: currentState,
      modalLayer,
      isDestroyed: () => destroyed,
      onClose: closeRenameModal,
    });
  };
  const renderRows = (state: SettingsScreenState) => {
    currentState = state;
    if (destroyed) return;
    for (const ch of rowsLayer.removeChildren()) ch.destroy({ children: true });
    const rowW = Math.max(240, metrics.width - space.m * 2);
    const rows = collectSettingsRows(rowW, state, options, openRenameModal);
    rows.forEach((row, idx) => {
      row.position.set(0, idx * (ROW_HEIGHT + ROW_GAP));
      rowsLayer.addChild(row);
    });
  };

  renderRows(options.initialState);
  return {
    view,
    update: renderRows,
    openRenameModal,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      closeRenameModal();
      view.destroy({ children: true });
    },
  };
}
