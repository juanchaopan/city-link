import type { ButtonContainer } from '@pixi/ui';
import { Container, Graphics } from 'pixi.js';
import { type ButtonVariant, createActionButton, createOfflineBadge } from './components';
import { createText } from './text';
import { tokens } from './tokens';

const { color, fontSize, radius, size, space } = tokens;

/** S4 整屏等待超过 1 秒后叠出居中转圈。 */
export const SPINNER_DELAY_MS = 1_000;
/** S4 请求超过 10 秒未响应视为超时失败。 */
export const REQUEST_TIMEOUT_MS = 10_000;
/** S4 异步按钮失败水平抖动回原样的时长（毫秒）。 */
export const BUTTON_SHAKE_DURATION_MS = 280;

const SPINNER_ANGULAR_SPEED = 0.0055;
const BUTTON_SHAKE_AMPLITUDE_PX = 6;
const BUTTON_SHAKE_CYCLES = 3;
const SKELETON_DEFAULT_ROWS = 3;

export type EmptyStateKind = 'no_friends' | 'no_history' | 'empty_mail' | 'empty_list';
export type AsyncViewPhase = 'skeleton' | 'spinner' | 'error';
export type AsyncButtonState = 'idle' | 'loading' | 'error';
export type AsyncButtonErrorReason = 'offline' | 'rejected';

export interface EmptyStateViewOptions {
  readonly kind: EmptyStateKind;
  readonly width: number;
  readonly height?: number;
  readonly message?: string;
  readonly onInviteFriend?: () => void;
}

export interface AsyncScreenStateOptions {
  readonly width: number;
  readonly height: number;
  readonly phase?: AsyncViewPhase;
  readonly spinnerAngleRad?: number;
  readonly rowCount?: number;
  readonly onRetry?: () => void;
}

export interface AsyncScreenStateHandle {
  readonly view: Container;
  getPhase(): AsyncViewPhase;
  setPhase(phase: AsyncViewPhase): void;
  updateElapsed(elapsedMs: number, failed: boolean): AsyncViewPhase;
  step(deltaMs: number): void;
  destroy(): void;
}

export interface AsyncActionButtonOptions {
  readonly label: string;
  readonly variant: ButtonVariant;
  readonly width: number;
  readonly height?: number;
  readonly initialState?: AsyncButtonState;
  readonly errorReason?: AsyncButtonErrorReason;
  readonly onPress?: () => void;
}

export interface AsyncActionButtonHandle {
  readonly view: Container;
  readonly button: ButtonContainer;
  getState(): AsyncButtonState;
  setState(next: AsyncButtonState, reason?: AsyncButtonErrorReason): void;
  step(deltaMs: number): void;
  destroy(): void;
}

/** S4 纯函数阶段判定：<1s 骨架、1s–10s 转圈、≥10s 或失败报错。 */
export function resolveAsyncViewPhase(elapsedMs: number, failed: boolean): AsyncViewPhase {
  if (failed || elapsedMs >= REQUEST_TIMEOUT_MS) {
    return 'error';
  }
  if (elapsedMs >= SPINNER_DELAY_MS) {
    return 'spinner';
  }
  return 'skeleton';
}

function drawLandscapeIllustration(): Container {
  const art = new Container();
  const w = 68;
  const h = 58;
  const g = new Graphics();
  g.roundRect(0, 0, w, h, radius.m).fill(color.skyTop);
  g.roundRect(0, h * 0.62, w, h * 0.38, radius.s).fill(color.cyanLight);
  g.poly([4, h * 0.65, 24, 18, 44, h * 0.65]).fill(color.mountainPurple);
  g.poly([28, h * 0.65, 50, 12, w - 4, h * 0.65]).fill(color.navySurface);
  g.poly([18, 28, 24, 18, 30, 28]).fill(color.textPrimary);
  g.poly([44, 24, 50, 12, 56, 24]).fill(color.textPrimary);
  g.roundRect(0, 0, w, h, radius.m).stroke({ color: color.emptyPanelBorder, width: 1.5 });
  art.addChild(g);
  return art;
}

function drawMailboxIllustration(): Container {
  const art = new Container();
  const g = new Graphics();
  // 木柱
  g.roundRect(30, 38, 10, 22, 3).fill(color.brownMuted);
  // 信箱主体
  g.roundRect(10, 12, 50, 28, 12)
    .fill(color.mailboxBlue)
    .stroke({ color: color.mailboxDark, width: 2 });
  g.roundRect(10, 14, 18, 26, 9).fill(color.mailboxDark);
  g.rect(14, 21, 10, 3).fill(color.skyMid);
  // 红色小旗
  g.roundRect(48, 4, 4, 20, 2).fill(color.danger);
  g.roundRect(48, 4, 12, 7, 2).fill(color.danger);
  art.addChild(g);
  return art;
}

function drawListPlaceholderIcon(): Container {
  const art = new Container();
  const g = new Graphics();
  g.roundRect(6, 4, 44, 50, radius.s)
    .fill(color.navySurface)
    .stroke({ color: color.emptyPanelBorder, width: 2 });
  g.roundRect(14, 16, 28, 5, 2.5).fill(color.skeletonBlockLight);
  g.roundRect(14, 28, 22, 5, 2.5).fill(color.skeletonBlock);
  g.roundRect(14, 40, 16, 5, 2.5).fill(color.skeletonBlock);
  art.addChild(g);
  return art;
}

function buildNoFriendsEmptyView(options: EmptyStateViewOptions): Container {
  const view = new Container();
  view.label = 'empty-state-no_friends';
  const h = Math.max(66, options.height ?? 68);

  view.addChild(
    new Graphics()
      .roundRect(0, 0, options.width, h, radius.m)
      .fill({ color: color.emptyPanelBg, alpha: 0.92 })
      .stroke({ color: color.emptyPanelBorder, width: 1.5 }),
  );

  const title = createText(
    '好友',
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.anchor.set(0, 0.5);
  title.position.set(space.l, h / 2);
  view.addChild(title);

  const btnW = Math.min(136, Math.max(112, options.width - 96));
  const inviteBtn = createActionButton({
    label: '+ 邀请好友',
    variant: 'green',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.body,
    onPress: options.onInviteFriend,
  });
  inviteBtn.label = 'empty-invite-friend-btn';
  inviteBtn.position.set(
    space.l + Math.ceil(title.width) + space.l,
    Math.round((h - size.minTouch) / 2),
  );
  view.addChild(inviteBtn);
  return view;
}

function buildCenteredIllustrationEmptyView(
  options: EmptyStateViewOptions,
  art: Container,
  caption: string,
): Container {
  const view = new Container();
  view.label = `empty-state-${options.kind}`;
  const h = Math.max(132, options.height ?? 144);

  view.addChild(
    new Graphics()
      .roundRect(0, 0, options.width, h, radius.m)
      .fill({ color: color.emptyPanelBg, alpha: 0.78 })
      .stroke({ color: color.emptyPanelBorder, width: 1.2 }),
  );

  art.position.set(Math.round((options.width - art.width) / 2), Math.round(h * 0.22));
  view.addChild(art);

  const label = createText(
    caption,
    { fill: color.textSecondary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0.5, 0);
  label.position.set(Math.round(options.width / 2), Math.round(h * 0.72));
  view.addChild(label);
  return view;
}

/** 创建 S1 通用空状态视图：支持无好友、无历史城市、空站内信与通用空列表。 */
export function createEmptyStateView(options: EmptyStateViewOptions): Container {
  switch (options.kind) {
    case 'no_friends':
      return buildNoFriendsEmptyView(options);
    case 'no_history':
      return buildCenteredIllustrationEmptyView(
        options,
        drawLandscapeIllustration(),
        options.message ?? '还没有结束过的城市',
      );
    case 'empty_mail':
      return buildCenteredIllustrationEmptyView(
        options,
        drawMailboxIllustration(),
        options.message ?? '信都处理完了',
      );
    case 'empty_list':
      return buildCenteredIllustrationEmptyView(
        options,
        drawListPlaceholderIcon(),
        options.message ?? '暂时没有内容',
      );
  }
}

function createSkeletonRows(width: number, rowCount: number): Container {
  const layer = new Container();
  layer.label = 'async-state-skeleton';
  const rowH = 66;
  const gap = space.m;

  for (let i = 0; i < rowCount; i += 1) {
    const y = i * (rowH + gap);
    const card = new Graphics();
    card.roundRect(0, y, width, rowH, radius.m).fill({ color: color.skeletonBase, alpha: 0.75 });
    card
      .roundRect(space.m, y + 12, 42, 42, radius.s)
      .fill({ color: color.skeletonBlock, alpha: 0.72 });
    const barX = space.m + 54;
    const longW = Math.max(80, Math.round((width - barX - space.l) * 0.72));
    const shortW = Math.max(56, Math.round(longW * 0.56));
    card
      .roundRect(barX, y + 16, longW, 12, 6)
      .fill({ color: color.skeletonBlockLight, alpha: 0.75 });
    card.roundRect(barX, y + 36, shortW, 10, 5).fill({ color: color.skeletonBlock, alpha: 0.65 });
    layer.addChild(card);
  }
  return layer;
}

function createGoldenSpinner(): Container {
  const spinner = new Container();
  spinner.label = 'async-state-spinner';
  const r = 18;
  const g = new Graphics();
  g.circle(0, 0, r).stroke({ color: color.navyDark, width: 4.5, alpha: 0.65 });
  g.moveTo(0, -r)
    .arc(0, 0, r, -Math.PI / 2, Math.PI * 0.65)
    .stroke({ color: color.gold, width: 4.5, cap: 'round' });
  spinner.addChild(g);
  return spinner;
}

function createErrorRetryLayer(width: number, height: number, onRetry?: () => void): Container {
  const layer = new Container();
  layer.label = 'async-state-error';
  const iconDim = 32;
  const btnW = 96;
  const btnH = size.minTouch;
  const totalW = iconDim + space.m + btnW;
  const startX = Math.round((width - totalW) / 2);
  const centerY = Math.round(height / 2);

  const badge = createOfflineBadge(iconDim);
  badge.position.set(startX, Math.round(centerY - iconDim / 2));
  layer.addChild(badge);

  const retryBtn = createActionButton({
    label: '重试',
    variant: 'green',
    width: btnW,
    height: btnH,
    onPress: onRetry,
  });
  retryBtn.label = 'async-retry-btn';
  retryBtn.position.set(startX + iconDim + space.m, Math.round(centerY - btnH / 2));
  layer.addChild(retryBtn);
  return layer;
}

/** 创建 S4 整屏等待与失败状态组件：骨架 → >1s 叠出金色弧形转圈 → ≥10s 或报错出断线+重试。 */
export function createAsyncScreenState(options: AsyncScreenStateOptions): AsyncScreenStateHandle {
  const { width, height, spinnerAngleRad, rowCount = SKELETON_DEFAULT_ROWS, onRetry } = options;
  const view = new Container();
  view.label = 'async-screen-state';

  const skeletonLayer = createSkeletonRows(width, rowCount);
  const spinner = createGoldenSpinner();
  spinner.position.set(Math.round(width / 2), Math.round(height / 2));
  if (spinnerAngleRad !== undefined) {
    spinner.rotation = spinnerAngleRad;
  }
  const errorLayer = createErrorRetryLayer(width, height, onRetry);

  view.addChild(skeletonLayer, spinner, errorLayer);

  let phase: AsyncViewPhase = options.phase ?? 'skeleton';
  const applyPhase = (next: AsyncViewPhase) => {
    phase = next;
    skeletonLayer.visible = next === 'skeleton' || next === 'spinner';
    spinner.visible = next === 'spinner';
    errorLayer.visible = next === 'error';
  };
  applyPhase(phase);

  return {
    view,
    getPhase: () => phase,
    setPhase: applyPhase,
    updateElapsed(elapsedMs, failed) {
      const next = resolveAsyncViewPhase(elapsedMs, failed);
      if (next !== phase) {
        applyPhase(next);
      }
      return next;
    },
    step(deltaMs) {
      if (phase === 'spinner' && spinnerAngleRad === undefined) {
        spinner.rotation += Math.max(0, deltaMs) * SPINNER_ANGULAR_SPEED;
      }
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}

function createRejectedBadge(diameter: number): Container {
  const badge = new Container();
  badge.label = 'async-btn-error-rejected';
  const r = diameter / 2;
  const g = new Graphics()
    .circle(r, r, r)
    .fill(color.danger)
    .stroke({ color: color.dangerLight, width: 1.5 });
  const pad = r * 0.52;
  g.moveTo(pad, pad)
    .lineTo(diameter - pad, diameter - pad)
    .moveTo(diameter - pad, pad)
    .lineTo(pad, diameter - pad)
    .stroke({ color: color.textPrimary, width: 2.2, cap: 'round' });
  badge.addChild(g);
  return badge;
}

function computeShakeOffsetX(elapsedMs: number): number {
  const progress = elapsedMs / BUTTON_SHAKE_DURATION_MS;
  if (progress >= 1) return 0;
  const damping = 1 - progress;
  return Math.round(
    Math.sin(progress * Math.PI * 2 * BUTTON_SHAKE_CYCLES) * BUTTON_SHAKE_AMPLITUDE_PX * damping,
  );
}

function clearChildrenAndDestroy(container: Container): void {
  for (const child of container.removeChildren()) {
    child.destroy({ children: true });
  }
}

function mountErrorReasonBadge(reasonHolder: Container, reason: AsyncButtonErrorReason): void {
  const badge = reason === 'rejected' ? createRejectedBadge(22) : createOfflineBadge(22);
  badge.label = `async-btn-error-${reason}`;
  reasonHolder.addChild(badge);
}

/** 创建 S4 异步动作按钮：支持 idle / loading（内置转圈防连点）/ error（280ms 水平抖动 + 原因图标）。 */
export function createAsyncActionButton(
  options: AsyncActionButtonOptions,
): AsyncActionButtonHandle {
  const height = Math.max(size.minTouch, options.height ?? size.minTouch);
  const view = new Container();
  view.label = 'async-action-button';

  const btnHolder = new Container();
  const reasonHolder = new Container();
  reasonHolder.position.set(options.width + space.s, Math.round((height - 22) / 2));
  view.addChild(btnHolder, reasonHolder);

  let state: AsyncButtonState = options.initialState ?? 'idle';
  let errorReason: AsyncButtonErrorReason = options.errorReason ?? 'offline';
  let shakeElapsedMs = BUTTON_SHAKE_DURATION_MS;
  let activeButton: ButtonContainer;

  const setState = (next: AsyncButtonState, reason?: AsyncButtonErrorReason) => {
    state = next;
    if (reason) errorReason = reason;
    shakeElapsedMs = next === 'error' ? 0 : BUTTON_SHAKE_DURATION_MS;
    btnHolder.x = 0;
    clearChildrenAndDestroy(btnHolder);
    clearChildrenAndDestroy(reasonHolder);

    activeButton = createActionButton({
      label: options.label,
      variant: options.variant,
      width: options.width,
      height,
      loading: state === 'loading',
      onPress: () => {
        if (state === 'loading') return;
        setState('loading');
        options.onPress?.();
      },
    });
    btnHolder.addChild(activeButton);
    if (state === 'error') {
      mountErrorReasonBadge(reasonHolder, errorReason);
    }
  };

  setState(state, errorReason);

  return {
    view,
    get button() {
      return activeButton;
    },
    getState: () => state,
    setState,
    step(deltaMs) {
      if (shakeElapsedMs >= BUTTON_SHAKE_DURATION_MS) return;
      shakeElapsedMs = Math.min(BUTTON_SHAKE_DURATION_MS, shakeElapsedMs + Math.max(0, deltaMs));
      btnHolder.x = computeShakeOffsetX(shakeElapsedMs);
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
