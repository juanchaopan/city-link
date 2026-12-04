import { Container, Graphics } from 'pixi.js';
import type { LoadingScreenState } from '../../game/start-flow';
import {
  createActionButton,
  createOfflineBadge,
  createProgressBar,
  resolveTopBarY,
} from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize, radius, space } = tokens;

const ILLUSTRATION_BUILDINGS: readonly [number, number, number, number, number][] = [
  [-62, -18, 22, 26, 0x4a90d9],
  [-30, -34, 24, 34, 0x62a8e5],
  [8, -42, 20, 42, 0x5299d6],
  [44, -22, 24, 28, 0xe8b923],
  [-74, 10, 22, 18, 0xd87a56],
  [-36, 4, 26, 22, 0x5cb85c],
  [12, -2, 26, 30, 0x4a90d9],
  [54, 10, 22, 20, 0xe08a4c],
  [-16, 32, 24, 20, 0x5cb85c],
  [26, 34, 20, 18, 0xd87a56],
];

const ILLUSTRATION_TREES: readonly [number, number][] = [
  [-92, -12],
  [-82, -26],
  [-52, -48],
  [66, -34],
  [84, -10],
  [76, 34],
  [-68, 42],
];

function drawSkyBackdrop(width: number, height: number): Graphics {
  const splitY = Math.round(height * 0.45);
  const g = new Graphics();
  g.rect(0, 0, width, Math.round(splitY * 0.55)).fill(color.skyTop);
  g.rect(0, Math.round(splitY * 0.55), width, splitY - Math.round(splitY * 0.55)).fill(
    color.skyMid,
  );
  g.rect(0, splitY, width, Math.round(height * 0.16)).fill(color.skyHorizon);
  g.rect(0, splitY + Math.round(height * 0.16), width, height).fill(color.navy);
  return g;
}

function drawIsoCityArtwork(cardW: number, cardH: number): Container {
  const art = new Container();
  const cx = cardW / 2;
  const cy = cardH * 0.54;
  const rx = cardW * 0.44;
  const ry = cardH * 0.38;

  const base = new Graphics();
  base.rect(0, 0, cardW, cardH).fill(0x9bd6ec);
  base
    .poly([cx, cy - ry, cx + rx, cy, cx, cy + ry, cx - rx, cy])
    .fill(0x92c878)
    .stroke({ color: 0x6ea65a, width: 2 });
  base
    .moveTo(cx - rx * 0.65, cy + ry * 0.35)
    .lineTo(cx + rx * 0.55, cy - ry * 0.45)
    .stroke({ color: 0x4fa8e0, width: 14 });
  base
    .moveTo(cx - rx * 0.55, cy - ry * 0.1)
    .lineTo(cx + rx * 0.52, cy + ry * 0.4)
    .stroke({ color: 0x7b8890, width: 6 });
  base
    .moveTo(cx - rx * 0.35, cy + ry * 0.45)
    .lineTo(cx + rx * 0.38, cy - ry * 0.25)
    .stroke({ color: 0x7b8890, width: 5 });
  art.addChild(base);

  const props = new Graphics();
  const scale = Math.min(1, cardW / 320);
  for (const [bx, by, bw, bh, fill] of ILLUSTRATION_BUILDINGS) {
    const x = cx + bx * scale;
    const y = cy + by * scale;
    const w = bw * scale;
    const h = bh * scale;
    props
      .roundRect(x - w / 2, y - h, w, h, 3)
      .fill(fill)
      .stroke({ color: color.navyDark, width: 1.2 });
    props.rect(x - w / 2 + 2, y - h + 2, w - 4, 4).fill({ color: color.textPrimary, alpha: 0.35 });
  }
  for (const [tx, ty] of ILLUSTRATION_TREES) {
    props.circle(cx + tx * scale, cy + ty * scale, 7 * scale).fill(0x3a7d44);
  }
  art.addChild(props);

  const mask = new Graphics().roundRect(0, 0, cardW, cardH, radius.card).fill(color.textPrimary);
  art.addChild(mask);
  art.mask = mask;
  return art;
}

function createIllustrationCard(cardW: number, cardH: number): Container {
  const card = new Container();
  card.addChild(
    new Graphics()
      .roundRect(-3, -3, cardW + 6, cardH + 6, radius.card + 3)
      .fill(color.brown)
      .roundRect(0, 0, cardW, cardH, radius.card)
      .fill(color.mapBackdrop),
  );
  card.addChild(drawIsoCityArtwork(cardW, cardH));
  card.addChild(
    new Graphics()
      .roundRect(0, 0, cardW, cardH, radius.card)
      .stroke({ color: color.gold, width: 4 }),
  );
  return card;
}

/** 创建 L1/L2 共用的加载底图：天空渐变、主副标题、城市插画框与底部进度条。 */
export function createLoadingBackdrop(
  metrics: UiLayoutMetrics,
  progressPct: number,
  statusLine: string,
): { view: Container; belowBarY: number } {
  const view = new Container();
  view.addChild(drawSkyBackdrop(metrics.width, metrics.height));

  const titleY = Math.max(resolveTopBarY(metrics) + 46, Math.round(metrics.height * 0.12));
  const title = createText(
    '城市首席规划师',
    {
      fill: color.goldBright,
      fontSize: fontSize.display,
      fontWeight: 'bold',
      stroke: { color: color.goldDark, width: 4 },
      dropShadow: { color: color.goldDark, distance: 3, blur: 0, angle: Math.PI / 2 },
    },
    false,
  );
  title.anchor.set(0.5, 0);
  title.position.set(metrics.width / 2, titleY);
  view.addChild(title);

  const subtitle = createText(
    '在地区里建一座城，和邻居连成贸易网',
    { fill: color.navy, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  subtitle.anchor.set(0.5, 0);
  subtitle.position.set(metrics.width / 2, titleY + 46);
  view.addChild(subtitle);

  const cardW = Math.min(340, metrics.width - 60);
  const cardH = Math.min(268, Math.max(180, Math.round(metrics.height * 0.31)));
  const cardX = Math.round((metrics.width - cardW) / 2);
  const cardY = titleY + 94;
  const card = createIllustrationCard(cardW, cardH);
  card.position.set(cardX, cardY);
  view.addChild(card);

  const barW = Math.min(310, metrics.width - 80);
  const barY = cardY + cardH + 34;
  const bar = createProgressBar(barW, 18, progressPct / 100);
  bar.position.set(Math.round((metrics.width - barW) / 2), barY);
  view.addChild(bar);

  const line = createText(
    statusLine,
    { fill: color.goldLight, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  line.anchor.set(0.5, 0);
  line.position.set(metrics.width / 2, barY + 26);
  view.addChild(line);

  const foot = createText(
    '健康游戏忠告 · 适龄提示（待核实）',
    { fill: color.textMuted, fontSize: fontSize.xs },
    false,
  );
  foot.anchor.set(0.5, 1);
  foot.position.set(metrics.width / 2, metrics.height - metrics.bottom - 12);
  view.addChild(foot);

  return { view, belowBarY: barY + 60 };
}

function formatLoadingLine(state: LoadingScreenState): string {
  if (state.reason === 'restoring') {
    return state.message.includes('%')
      ? state.message
      : `${state.message}… ${String(state.progress)}%`;
  }
  if (state.reason === 'connecting') {
    return state.message;
  }
  return state.reason === 'privacy_declined' ? '等待同意隐私指引' : '暂时无法进入游戏';
}

function resolveNoticeButton(
  state: LoadingScreenState,
  actions: Pick<StartFlowUiActions, 'onRetry' | 'onReopenPrivacy'>,
): { label: string; variant: 'cyan' | 'green'; onPress: () => void } | null {
  if (state.canReopenPrivacy) {
    return {
      label: state.actionLabel ?? '再看一次',
      variant: 'cyan',
      onPress: actions.onReopenPrivacy,
    };
  }
  if (state.canRetry) {
    return {
      label: state.actionLabel ?? '重试',
      variant: 'green',
      onPress: actions.onRetry,
    };
  }
  return null;
}

function createLoadingNoticeCard(
  state: LoadingScreenState,
  cardW: number,
  actions: Pick<StartFlowUiActions, 'onRetry' | 'onReopenPrivacy'>,
): Container {
  const card = new Container();
  const btnConfig = resolveNoticeButton(state, actions);
  const btnW = 92;
  const pad = space.m;
  const iconSize = state.reason === 'offline_no_save' ? 24 : 0;
  const textLeft = iconSize > 0 ? pad + iconSize + space.s : pad;
  const rightReserve = btnConfig ? btnW + space.m * 2 : pad;
  const textMaxW = Math.max(100, cardW - textLeft - rightReserve);

  const msg = createText(
    state.message,
    {
      fill: color.textPrimary,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: textMaxW,
    },
    false,
  );
  const cardH = Math.max(66, Math.ceil(msg.height) + space.l * 2);

  card.addChild(
    new Graphics()
      .roundRect(0, 0, cardW, cardH, radius.m)
      .fill({ color: color.navyDark, alpha: 0.94 })
      .stroke({ color: color.gold, width: 1.5 }),
  );

  if (iconSize > 0) {
    const icon = createOfflineBadge(iconSize);
    icon.position.set(pad, Math.round((cardH - iconSize) / 2));
    card.addChild(icon);
  }

  msg.position.set(textLeft, Math.round((cardH - msg.height) / 2));
  card.addChild(msg);

  if (btnConfig) {
    const btn = createActionButton({
      label: btnConfig.label,
      variant: btnConfig.variant,
      width: btnW,
      height: 44,
      fontSize: fontSize.caption,
      onPress: btnConfig.onPress,
    });
    btn.position.set(cardW - pad - btnW, Math.round((cardH - 44) / 2));
    card.addChild(btn);
  }

  return card;
}

/** 创建 L1 加载页（含进度条、断网无存档提示、世界准备中提示与隐私拒绝回退态）。 */
export function createLoadingScreen(
  metrics: UiLayoutMetrics,
  state: LoadingScreenState,
  actions: Pick<StartFlowUiActions, 'onRetry' | 'onReopenPrivacy'>,
): ScreenView {
  const showNotice = state.reason !== 'connecting' && state.reason !== 'restoring';
  const { view, belowBarY } = createLoadingBackdrop(
    metrics,
    state.progress,
    formatLoadingLine(state),
  );

  if (showNotice) {
    const cardW = Math.min(340, metrics.width - 48);
    const notice = createLoadingNoticeCard(state, cardW, actions);
    const maxY = metrics.height - metrics.bottom - 36 - notice.height;
    notice.position.set(Math.round((metrics.width - cardW) / 2), Math.min(belowBarY, maxY));
    view.addChild(notice);
  }

  return {
    view,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
