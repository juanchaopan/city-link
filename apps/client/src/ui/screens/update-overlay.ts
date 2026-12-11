import { Container, Graphics } from 'pixi.js';
import type { StartFlowState, UpdateOverlayMode } from '../../game/start-flow';
import {
  createActionButton,
  createNavyBackdrop,
  createParchmentPanel,
  createRefreshIcon,
} from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize, size, space } = tokens;

const OPTIONAL_SCRIM_ALPHA = 0.62;
const OPTIONAL_PANEL_MAX_WIDTH = 332;
const OPTIONAL_PANEL_MARGIN_X = 42;
const OPTIONAL_PANEL_HEIGHT = 232;
const OPTIONAL_PANEL_CENTER_Y_RATIO = 0.44;
const OPTIONAL_ICON_SIZE = 54;
const OPTIONAL_ICON_TOP_OFFSET = 8;
const OPTIONAL_BODY_GAP = 14;
const OPTIONAL_BUTTON_HEIGHT = 48;

const REQUIRED_ICON_SIZE = 64;
const REQUIRED_ICON_Y_RATIO = 0.31;
const REQUIRED_TITLE_GAP = 22;
const REQUIRED_SUBTITLE_GAP = 14;
const REQUIRED_BUTTON_GAP = 42;
const REQUIRED_BUTTON_MAX_WIDTH = 300;
const REQUIRED_BUTTON_MARGIN_X = 72;
const REQUIRED_BUTTON_HEIGHT = 50;
const REQUIRED_BUTTON_BOTTOM_RESERVE = 96;

export type ActiveUpdateOverlayMode = Exclude<UpdateOverlayMode, 'none'>;

/** 归一化当前是否需要顶层挂载 N2 版本更新覆盖层（L2 隐私页期间暂缓兼容更新小卡，强制更新仍立即显示）。 */
export function resolveUpdateOverlayMode(state: StartFlowState): UpdateOverlayMode {
  const mode = state.updateOverlay ?? 'none';
  if (mode === 'optional' && state.screen === 'privacy') {
    return 'none';
  }
  return mode;
}

export type UpdateOverlayActions = Pick<StartFlowUiActions, 'onDismissUpdate' | 'onRestartUpdate'>;

export interface UpdateOverlaySpec {
  readonly mode: ActiveUpdateOverlayMode;
  readonly title: string;
  readonly body: string;
  readonly dismissLabel: string | null;
  readonly restartLabel: string;
  readonly dismissible: boolean;
}

/** 返回 N2 两种模式的文案与按钮规格，便于界面渲染与测试复用同一真相源。 */
export function getUpdateOverlaySpec(mode: ActiveUpdateOverlayMode): UpdateOverlaySpec {
  if (mode === 'optional') {
    return {
      mode,
      title: '新版本准备好了',
      body: '重启一下就能用',
      dismissLabel: '稍后',
      restartLabel: '重启',
      dismissible: true,
    };
  }
  return {
    mode,
    title: '这个版本太旧了',
    body: '重启后自动更新',
    dismissLabel: null,
    restartLabel: '重启',
    dismissible: false,
  };
}

function buildOptionalUpdateCard(
  metrics: UiLayoutMetrics,
  spec: UpdateOverlaySpec,
  actions: UpdateOverlayActions,
): Container {
  const view = new Container();
  view.label = 'update-overlay-optional';

  const scrim = new Graphics()
    .rect(0, 0, metrics.width, metrics.height)
    .fill({ color: color.scrim, alpha: OPTIONAL_SCRIM_ALPHA });
  scrim.eventMode = 'static';
  view.addChild(scrim);

  const panelW = Math.min(OPTIONAL_PANEL_MAX_WIDTH, metrics.width - OPTIONAL_PANEL_MARGIN_X);
  const panelH = OPTIONAL_PANEL_HEIGHT;
  const panel = createParchmentPanel({ title: spec.title, width: panelW, height: panelH });
  panel.view.position.set(
    Math.round((metrics.width - panelW) / 2),
    Math.round(metrics.height * OPTIONAL_PANEL_CENTER_Y_RATIO - panelH / 2),
  );

  const icon = createRefreshIcon(OPTIONAL_ICON_SIZE);
  const iconY = panel.contentTop + OPTIONAL_ICON_TOP_OFFSET;
  icon.position.set(Math.round((panelW - OPTIONAL_ICON_SIZE) / 2), iconY);
  panel.view.addChild(icon);

  const bodyLabel = createText(
    spec.body,
    { fill: color.brown, fontSize: fontSize.button, fontWeight: 'bold' },
    false,
  );
  bodyLabel.anchor.set(0.5, 0);
  bodyLabel.position.set(panelW / 2, iconY + OPTIONAL_ICON_SIZE + OPTIONAL_BODY_GAP);
  panel.view.addChild(bodyLabel);

  const btnHeight = Math.max(size.minTouch, OPTIONAL_BUTTON_HEIGHT);
  const btnW = Math.floor((panel.contentWidth - space.m) / 2);
  const btnY = panelH - space.l - btnHeight;

  const dismissBtn = createActionButton({
    label: spec.dismissLabel ?? '稍后',
    variant: 'cyan',
    width: btnW,
    height: btnHeight,
    onPress: actions.onDismissUpdate,
  });
  dismissBtn.label = 'update-btn-dismiss';
  dismissBtn.position.set(panel.contentPadding, btnY);
  panel.view.addChild(dismissBtn);

  const restartBtn = createActionButton({
    label: spec.restartLabel,
    variant: 'green',
    width: btnW,
    height: btnHeight,
    onPress: actions.onRestartUpdate,
  });
  restartBtn.label = 'update-btn-restart';
  restartBtn.position.set(panel.contentPadding + btnW + space.m, btnY);
  panel.view.addChild(restartBtn);

  view.addChild(panel.view);
  return view;
}

function buildRequiredUpdateScreen(
  metrics: UiLayoutMetrics,
  spec: UpdateOverlaySpec,
  actions: UpdateOverlayActions,
): Container {
  const view = new Container();
  view.label = 'update-overlay-required';

  const backdrop = createNavyBackdrop(metrics.width, metrics.height);
  backdrop.eventMode = 'static';
  view.addChild(backdrop);

  const iconY = Math.round(metrics.height * REQUIRED_ICON_Y_RATIO);
  const icon = createRefreshIcon(REQUIRED_ICON_SIZE);
  icon.position.set(Math.round((metrics.width - REQUIRED_ICON_SIZE) / 2), iconY);
  view.addChild(icon);

  const titleY = iconY + REQUIRED_ICON_SIZE + REQUIRED_TITLE_GAP;
  const titleLabel = createText(
    spec.title,
    { fill: color.textPrimary, fontSize: fontSize.heading, fontWeight: 'bold' },
    false,
  );
  titleLabel.anchor.set(0.5, 0);
  titleLabel.position.set(metrics.width / 2, titleY);
  view.addChild(titleLabel);

  const subtitleY = titleY + fontSize.heading + REQUIRED_SUBTITLE_GAP;
  const subtitleLabel = createText(
    spec.body,
    { fill: color.textSecondary, fontSize: fontSize.body },
    false,
  );
  subtitleLabel.anchor.set(0.5, 0);
  subtitleLabel.position.set(metrics.width / 2, subtitleY);
  view.addChild(subtitleLabel);

  const btnW = Math.min(REQUIRED_BUTTON_MAX_WIDTH, metrics.width - REQUIRED_BUTTON_MARGIN_X);
  const btnHeight = Math.max(size.minTouch, REQUIRED_BUTTON_HEIGHT);
  const btnY = Math.min(
    subtitleY + fontSize.body + REQUIRED_BUTTON_GAP,
    metrics.height - metrics.bottom - REQUIRED_BUTTON_BOTTOM_RESERVE,
  );

  const restartBtn = createActionButton({
    label: spec.restartLabel,
    variant: 'green',
    width: btnW,
    height: btnHeight,
    onPress: actions.onRestartUpdate,
  });
  restartBtn.label = 'update-btn-restart';
  restartBtn.position.set(Math.round((metrics.width - btnW) / 2), btnY);
  view.addChild(restartBtn);

  return view;
}

/** 创建 N2 版本更新覆盖层：兼容新版本展示羊皮纸小卡，协议/配置不兼容展示不可关闭深青整屏。 */
export function createUpdateOverlay(
  metrics: UiLayoutMetrics,
  mode: ActiveUpdateOverlayMode,
  actions: UpdateOverlayActions,
): ScreenView {
  const spec = getUpdateOverlaySpec(mode);
  const view =
    mode === 'optional'
      ? buildOptionalUpdateCard(metrics, spec, actions)
      : buildRequiredUpdateScreen(metrics, spec, actions);

  return {
    view,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
