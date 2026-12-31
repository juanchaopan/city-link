/**
 * J3 账号整屏（对齐 J3.jpg）。
 *
 * - 顶部：当前头像 + 昵称 + 青色“改”按钮（弹输入卡过内容安全，断网置灰）；
 * - 中部：“选一个头像” 6×2 网格 12 种系统动物头像（选中金圈发光，断网置灰）；
 * - 底部：“其他”列表：隐私指引（打开全文）、用户协议（打开全文）、红色“注销账号”；
 * - 点注销弹出二次确认卡：无撤回期说明 + 红色 1 秒长按“按住注销” + 青色“取消”。
 */

import { SYSTEM_AVATARS } from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { PrivacyDocumentKind } from '../../game/start-flow';
import {
  createActionButton,
  createNavyBackdrop,
  createOfflineBadge,
  createParchmentPanel,
  createTopBar,
} from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createHoldButton, type HoldButtonHandle } from './hold-button';
import { createSectionDivider, createSystemAvatarBadge } from './my-city-icons';
import { createNameInputModal, type NameInputModalHandle } from './name-input-card';
import { createDocumentModal } from './privacy-screen';
import type { CustomTextInputRequest, ScreenView, UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const DELETE_ACCOUNT_COPY =
  '城市、历史城市、好友和站内信都会永久删除，不能找回。不设撤回期，确认后立即注销。';

export interface AccountScreenState {
  readonly displayNickname: string;
  readonly avatarId: number;
  readonly isOnline: boolean;
}

export interface AccountScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialState: AccountScreenState;
  readonly onBack: () => void;
  readonly onSubmitNickname: (
    normalizedNickname: string,
  ) => Promise<{ readonly ok: boolean; readonly errorText?: string }>;
  readonly onSelectAvatar: (avatarId: number) => Promise<void>;
  readonly onConfirmDeleteAccount: () => Promise<void>;
  readonly onRequestTextInput?: (request: CustomTextInputRequest) => void;
  readonly onDismissTextInput?: () => void;
}

export interface AccountScreenHandle extends ScreenView {
  update(next: AccountScreenState): void;
  openDeleteConfirm(): void;
  openDocument(kind: PrivacyDocumentKind): void;
}

function buildNicknameRow(
  width: number,
  state: AccountScreenState,
  onPressEdit: () => void,
): Container {
  const height = 62;
  const row = new Container();
  row.label = 'account-nickname-row';
  row.addChild(
    new Graphics()
      .roundRect(0, 0, width, height, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2 }),
  );

  const avatar = createSystemAvatarBadge(state.avatarId, 21, false);
  avatar.position.set(space.m, Math.round((height - 42) / 2));
  row.addChild(avatar);

  const label = createText(
    '昵称',
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0, 0.5);
  label.position.set(space.m + 52, height / 2);

  const value = createText(
    state.displayNickname,
    { fill: color.brownMuted, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  value.label = 'account-nickname-text';
  value.anchor.set(0, 0.5);
  value.position.set(space.m + 52 + Math.ceil(label.width) + 10, height / 2);
  row.addChild(label, value);

  const btnW = 68;
  const btnX = width - space.m - btnW;
  const btnY = Math.round((height - size.minTouch) / 2);
  const editBtn = createActionButton({
    label: '改',
    variant: 'cyan',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.body,
    disabled: !state.isOnline,
    onPress: onPressEdit,
  });
  editBtn.label = 'account-edit-nickname-btn';
  editBtn.position.set(btnX, btnY);
  row.addChild(editBtn);

  if (!state.isOnline) {
    const off = createOfflineBadge(16);
    off.position.set(btnX + btnW - 12, btnY - 4);
    row.addChild(off);
  }
  return row;
}

function buildAvatarGrid(
  width: number,
  state: AccountScreenState,
  onSelect: (avatarId: number) => void,
): { readonly view: Container; readonly height: number } {
  const section = new Container();
  section.label = 'account-avatar-grid';
  const divider = createSectionDivider('选一个头像', width);
  section.addChild(divider);

  const cols = 6;
  const gap = 8;
  const cellDim = Math.min(50, Math.floor((width - gap * (cols - 1)) / cols));
  const avatarR = Math.floor(cellDim / 2) - 2;
  const totalRowW = cols * cellDim + (cols - 1) * gap;
  const startX = Math.round((width - totalRowW) / 2);
  const startY = 30;

  SYSTEM_AVATARS.forEach((avatar, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const visual = new Container();
    const badge = createSystemAvatarBadge(avatar.id, avatarR, avatar.id === state.avatarId);
    badge.position.set(
      Math.round((cellDim - avatarR * 2) / 2),
      Math.round((cellDim - avatarR * 2) / 2),
    );
    visual.addChild(badge);
    if (!state.isOnline) visual.alpha = 0.7;

    const btn = new ButtonContainer(visual);
    btn.label = `account-avatar-${String(avatar.id)}`;
    btn.enabled = state.isOnline;
    btn.hitArea = new Rectangle(
      0,
      0,
      Math.max(size.minTouch, cellDim),
      Math.max(size.minTouch, cellDim),
    );
    btn.position.set(startX + col * (cellDim + gap), startY + row * (cellDim + gap + 4));
    btn.onPress.connect(() => {
      onSelect(avatar.id);
    });
    section.addChild(btn);
  });

  return { view: section, height: startY + 2 * (cellDim + gap + 4) };
}

function createOtherNavRow(params: {
  readonly width: number;
  readonly label: string;
  readonly text: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}): ButtonContainer {
  const height = 52;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, params.width, height, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2 }),
  );
  const txt = createText(
    params.text,
    {
      fill: params.danger ? color.danger : color.ink,
      fontSize: fontSize.title,
      fontWeight: 'bold',
    },
    false,
  );
  txt.anchor.set(0, 0.5);
  txt.position.set(space.l, height / 2);

  const chevron = createText(
    '›',
    {
      fill: params.danger ? color.danger : color.brownMuted,
      fontSize: fontSize.heading,
      fontWeight: 'bold',
    },
    false,
  );
  chevron.anchor.set(1, 0.5);
  chevron.position.set(params.width - space.l, height / 2 - 1);
  visual.addChild(txt, chevron);

  if (params.disabled) {
    visual.alpha = 0.72;
    const off = createOfflineBadge(16);
    off.position.set(params.width - 42, Math.round((height - 16) / 2));
    visual.addChild(off);
  }

  const btn = new ButtonContainer(visual);
  btn.label = params.label;
  btn.enabled = !params.disabled;
  btn.hitArea = new Rectangle(0, 0, params.width, height);
  btn.onPress.connect(params.onPress);
  return btn;
}

function buildDeleteConfirmActions(
  panel: ReturnType<typeof createParchmentPanel>,
  panelH: number,
  callbacks: {
    readonly onCancel: () => void;
    readonly onConfirm: () => Promise<void>;
    readonly isModalAlive: () => boolean;
  },
): HoldButtonHandle {
  const btnY = panelH - space.l - size.minTouch;
  const cancelW = 88;
  const holdW = panel.contentWidth - cancelW - space.s;

  let deleting = false;
  const cancelBtn = createActionButton({
    label: '取消',
    variant: 'cyan',
    width: cancelW,
    height: size.minTouch,
    onPress: () => {
      if (deleting || !callbacks.isModalAlive()) return;
      callbacks.onCancel();
    },
  });
  cancelBtn.label = 'account-delete-cancel-btn';
  cancelBtn.position.set(panel.contentPadding + holdW + space.s, btnY);

  const holdBtn = createHoldButton({
    name: 'account-delete-confirm-hold',
    text: '按住注销',
    width: holdW,
    onConfirmed: () => {
      if (deleting || !callbacks.isModalAlive()) return;
      deleting = true;
      cancelBtn.enabled = false;
      cancelBtn.alpha = 0.6;
      holdBtn.setText('注销中…');
      void callbacks.onConfirm().catch(() => {
        deleting = false;
        if (!callbacks.isModalAlive()) return;
        cancelBtn.enabled = true;
        cancelBtn.alpha = 1;
        holdBtn.resetHold();
        holdBtn.setText('按住注销');
      });
    },
  });
  holdBtn.view.position.set(panel.contentPadding, btnY);

  panel.view.addChild(holdBtn.view, cancelBtn);
  return holdBtn;
}

function createDeleteConfirmModal(
  metrics: UiLayoutMetrics,
  callbacks: {
    readonly onCancel: () => void;
    readonly onConfirm: () => Promise<void>;
    readonly isModalAlive: () => boolean;
  },
): { readonly view: Container; readonly holdBtn: HoldButtonHandle } {
  const root = new Container();
  root.label = 'account-delete-confirm-modal';
  const scrim = new Graphics()
    .rect(0, 0, metrics.width, metrics.height)
    .fill({ color: color.scrim, alpha: 0.68 });
  scrim.eventMode = 'static';
  scrim.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  scrim.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  root.addChild(scrim);

  const panelW = Math.min(346, metrics.width - space.l * 2);
  const body = createText(
    DELETE_ACCOUNT_COPY,
    {
      fill: color.ink,
      fontSize: fontSize.body,
      lineHeight: 22,
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: panelW - space.l * 2,
    },
    false,
  );
  const panelH = Math.ceil(body.height) + 148;
  const panel = createParchmentPanel({ title: '注销账号？', width: panelW, height: panelH });
  panel.view.position.set(
    Math.round((metrics.width - panelW) / 2),
    Math.round((metrics.height - panelH) / 2),
  );
  body.position.set(panel.contentPadding, panel.contentTop);
  panel.view.addChild(body);

  const holdBtn = buildDeleteConfirmActions(panel, panelH, callbacks);
  root.addChild(panel.view);
  return { view: root, holdBtn };
}

interface AccountBodyRenderDeps {
  readonly metrics: UiLayoutMetrics;
  readonly bodyLayer: Container;
  readonly state: AccountScreenState;
  readonly onPressEditNickname: () => void;
  readonly onSelectAvatar: (avatarId: number) => void;
  readonly onOpenDocument: (kind: PrivacyDocumentKind) => void;
  readonly onOpenDeleteConfirm: () => void;
}

function renderAccountBody(deps: AccountBodyRenderDeps): void {
  const { metrics, bodyLayer, state } = deps;
  for (const ch of bodyLayer.removeChildren()) ch.destroy({ children: true });
  const innerW = Math.max(240, metrics.width - space.m * 2);

  bodyLayer.addChild(buildNicknameRow(innerW, state, deps.onPressEditNickname));
  const grid = buildAvatarGrid(innerW, state, deps.onSelectAvatar);
  grid.view.position.set(0, 74);
  bodyLayer.addChild(grid.view);

  let y = 74 + grid.height + space.s;
  const otherDiv = createSectionDivider('其他', innerW);
  otherDiv.position.set(0, y);
  bodyLayer.addChild(otherDiv);
  y += 28;

  const privacyRow = createOtherNavRow({
    width: innerW,
    label: 'account-privacy-row',
    text: '隐私指引',
    onPress: () => {
      deps.onOpenDocument('privacy');
    },
  });
  privacyRow.position.set(0, y);
  const termsRow = createOtherNavRow({
    width: innerW,
    label: 'account-terms-row',
    text: '用户协议',
    onPress: () => {
      deps.onOpenDocument('terms');
    },
  });
  termsRow.position.set(0, y + 60);
  const deleteRow = createOtherNavRow({
    width: innerW,
    label: 'account-delete-row',
    text: '注销账号',
    danger: true,
    disabled: !state.isOnline,
    onPress: deps.onOpenDeleteConfirm,
  });
  deleteRow.position.set(0, y + 120);
  bodyLayer.addChild(privacyRow, termsRow, deleteRow);
}

interface AccountModalManager {
  openNickname(state: AccountScreenState): void;
  openDocument(kind: PrivacyDocumentKind): void;
  openDeleteConfirm(state: AccountScreenState): void;
  step(deltaMs: number): void;
  cancelHold(): void;
  clear(): void;
}

function mountNicknameModal(
  options: AccountScreenOptions,
  state: AccountScreenState,
  isDestroyed: () => boolean,
  onClear: () => void,
): NameInputModalHandle {
  return createNameInputModal({
    metrics: options.metrics,
    labelPrefix: 'account-nickname',
    title: '修改昵称',
    placeholder: '输入新昵称',
    initialText: state.displayNickname,
    submitLabel: '保存昵称',
    showDice: false,
    dismissible: true,
    onRequestTextInput: options.onRequestTextInput,
    onDismissTextInput: options.onDismissTextInput,
    onCancel: onClear,
    onSubmit: async (normalized) => {
      const res = await options.onSubmitNickname(normalized);
      if (res.ok && !isDestroyed()) onClear();
      return res;
    },
  });
}

function createAccountModalManager(
  options: AccountScreenOptions,
  modalLayer: Container,
  isDestroyed: () => boolean,
): AccountModalManager {
  let nicknameModal: NameInputModalHandle | null = null;
  let deleteHold: HoldButtonHandle | null = null;
  let modalToken = 0;
  const clear = () => {
    modalToken += 1;
    nicknameModal?.destroy();
    nicknameModal = null;
    deleteHold = null;
    for (const ch of modalLayer.removeChildren()) ch.destroy({ children: true });
  };
  return {
    openNickname(state) {
      if (!state.isOnline || isDestroyed()) return;
      clear();
      nicknameModal = mountNicknameModal(options, state, isDestroyed, clear);
      modalLayer.addChild(nicknameModal.view);
    },
    openDocument(kind) {
      if (isDestroyed()) return;
      clear();
      modalLayer.addChild(createDocumentModal(options.metrics, kind, clear));
    },
    openDeleteConfirm(state) {
      if (!state.isOnline || isDestroyed()) return;
      clear();
      const token = ++modalToken;
      const modal = createDeleteConfirmModal(options.metrics, {
        onCancel: clear,
        onConfirm: options.onConfirmDeleteAccount,
        isModalAlive: () => !isDestroyed() && modalToken === token,
      });
      deleteHold = modal.holdBtn;
      modalLayer.addChild(modal.view);
    },
    step: (deltaMs) => {
      deleteHold?.step(deltaMs);
    },
    cancelHold: () => {
      deleteHold?.cancelHold();
    },
    clear,
  };
}

function buildAccountShell(options: AccountScreenOptions) {
  const { metrics } = options;
  const view = new Container();
  view.label = 'account-screen';
  const bg = createNavyBackdrop(metrics.width, metrics.height);
  bg.eventMode = 'static';
  bg.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  bg.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  const topBar = createTopBar({ title: '账号', metrics, showBack: true, onBack: options.onBack });
  const bodyLayer = new Container();
  bodyLayer.position.set(space.m, topBar.bottomY + space.m);
  const modalLayer = new Container();
  modalLayer.label = 'account-modal-layer';
  view.addChild(bg, topBar.view, bodyLayer, modalLayer);
  return { view, bodyLayer, modalLayer };
}

/** 创建 J3 账号整屏。 */
export function createAccountScreen(options: AccountScreenOptions): AccountScreenHandle {
  const { view, bodyLayer, modalLayer } = buildAccountShell(options);
  let state = options.initialState;
  let destroyed = false;
  const modals = createAccountModalManager(options, modalLayer, () => destroyed);

  const render = (next: AccountScreenState) => {
    state = next;
    if (destroyed) return;
    renderAccountBody({
      metrics: options.metrics,
      bodyLayer,
      state,
      onPressEditNickname: () => {
        modals.openNickname(state);
      },
      onSelectAvatar: (avatarId) => {
        void options.onSelectAvatar(avatarId);
      },
      onOpenDocument: (kind) => {
        modals.openDocument(kind);
      },
      onOpenDeleteConfirm: () => {
        modals.openDeleteConfirm(state);
      },
    });
  };

  render(options.initialState);
  return {
    view,
    update: render,
    openDeleteConfirm: () => {
      modals.openDeleteConfirm(state);
    },
    openDocument: (kind) => {
      modals.openDocument(kind);
    },
    tickFrame: (deltaMs) => {
      modals.step(deltaMs);
    },
    handlePointerCancel: () => {
      modals.cancelHold();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      modals.clear();
      view.destroy({ children: true });
    },
  };
}
