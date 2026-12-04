import { Container, Graphics } from 'pixi.js';
import type { SessionConflictScreenState } from '../../game/start-flow';
import { createActionButton, createNavyBackdrop } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize } = tokens;

const TILE_COLORS = [0xe9c46a, 0x3fa75a, 0x4a90d9, 0xd2473a, 0xf2b62f, 0x7fd2e6];

function drawPhoneIcon(g: Graphics, x: number, y: number): void {
  g.roundRect(x, y, 42, 66, 8).fill(0x52477c).stroke({ color: 0x8678b5, width: 2 });
  g.roundRect(x + 5, y + 8, 32, 46, 4).fill(color.navyDark);

  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      const tileColor = TILE_COLORS[(row * 3 + col) % TILE_COLORS.length] ?? color.gold;
      g.roundRect(x + 9 + col * 9, y + 13 + row * 12, 6, 7, 1.5).fill(tileColor);
    }
  }
}

function createDeviceSwapIllustration(): Container {
  const wrap = new Container();
  const g = new Graphics();
  drawPhoneIcon(g, 0, 0);
  drawPhoneIcon(g, 118, 0);

  // 居中金色双向切换箭头
  g.moveTo(62, 24)
    .lineTo(98, 24)
    .lineTo(90, 17)
    .moveTo(98, 24)
    .lineTo(90, 31)
    .stroke({ color: color.goldLight, width: 3.5 });
  g.moveTo(98, 42)
    .lineTo(62, 42)
    .lineTo(70, 35)
    .moveTo(62, 42)
    .lineTo(70, 49)
    .stroke({ color: color.goldLight, width: 3.5 });

  wrap.addChild(g);
  return wrap;
}

function addConflictCopy(
  view: Container,
  metrics: UiLayoutMetrics,
  state: SessionConflictScreenState,
  iconY: number,
): void {
  const title = createText(
    '在另一台设备上打开了',
    { fill: color.goldLight, fontSize: fontSize.heading, fontWeight: 'bold' },
    false,
  );
  title.anchor.set(0.5, 0);
  title.position.set(metrics.width / 2, iconY + 86);
  view.addChild(title);

  const desc = createText(
    '这台设备上还没同步的操作已经丢了',
    {
      fill: color.textSecondary,
      fontSize: fontSize.body,
      wordWrap: true,
      wordWrapWidth: metrics.width - 48,
      align: 'center',
    },
    false,
  );
  desc.anchor.set(0.5, 0);
  desc.position.set(metrics.width / 2, iconY + 124);
  view.addChild(desc);

  if (state.errorText) {
    const err = createText(
      state.errorText,
      { fill: color.dangerLight, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    err.anchor.set(0.5, 0);
    err.position.set(metrics.width / 2, iconY + 158);
    view.addChild(err);
  }
}

/** 创建 N1 整屏多端会话冲突覆盖页，无关闭按钮，仅提供“在这台继续”。 */
export function createConflictScreen(
  metrics: UiLayoutMetrics,
  state: SessionConflictScreenState,
  actions: Pick<StartFlowUiActions, 'onTakeoverHere'>,
): ScreenView {
  const view = new Container();
  view.addChild(createNavyBackdrop(metrics.width, metrics.height));

  const iconY = Math.round(metrics.height * 0.27);
  const illustration = createDeviceSwapIllustration();
  illustration.position.set(Math.round((metrics.width - 160) / 2), iconY);
  view.addChild(illustration);

  addConflictCopy(view, metrics, state, iconY);

  const btnW = Math.min(310, metrics.width - 80);
  const continueBtn = createActionButton({
    label: state.takingOver ? '正在同步…' : '在这台继续',
    variant: 'green',
    width: btnW,
    height: 50,
    loading: state.takingOver,
    disabled: state.takingOver,
    onPress: actions.onTakeoverHere,
  });
  continueBtn.position.set(
    Math.round((metrics.width - btnW) / 2),
    metrics.height - metrics.bottom - 110,
  );
  view.addChild(continueBtn);

  return {
    view,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
